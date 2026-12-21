import type { Address } from 'viem';
import type { Activity, newReader } from './chain.ts';
import { indexedBorrowers, indexedHistory } from './indexer.ts';

type Reader = ReturnType<typeof newReader>;
type Window = { from: bigint; to: bigint; observedAt: bigint; startTime: bigint };
const sum = (values: bigint[]) => values.reduce((total, amount) => total + amount, 0n);

function distributionUsdc(values: bigint[]) {
  const upper = [100n, 1_000n, 10_000n, 100_000n].map((value) => value * 10n ** 6n);
  const counts = [0, 0, 0, 0, 0];
  for (const amount of values) {
    const bucket = upper.findIndex((limit) => amount < limit);
    counts[bucket < 0 ? upper.length : bucket]++;
  }
  return Object.fromEntries(['<100', '100–999.999999', '1000–9999.999999', '10000–99999.999999', '≥100000']
    .map((label, i) => [label, counts[i]]));
}

function byOwner<ActivityValue>(items: ActivityValue[], ownerOf: (item: ActivityValue) => Address) {
  const result = new Map<Address, ActivityValue[]>();
  for (const item of items) {
    const owner = ownerOf(item);
    const owned = result.get(owner) ?? [];
    if (owned.length === 0) result.set(owner, owned);
    owned.push(item);
  }
  return result;
}

function repayGroups(repayments: Activity[]) {
  const groups = new Map<string, { owner: Address; block: bigint; amount: bigint }>();
  for (const { owner, block, amount } of repayments) {
    const key = owner + ':' + block;
    const existing = groups.get(key);
    if (existing) existing.amount += amount;
    else groups.set(key, { owner, block, amount });
  }
  return [...groups.values()];
}

export async function scan(reader: Reader, window: Window, opts: { limit: number; classifications: number; source?: 'index' | 'rpc' }) {
  const market = await reader.marketStatus(window.to);
  const routes = await reader.dexRoutes(window.to);
  const source = opts.source ?? 'index';
  const indexed = source === 'index' ? await indexedHistory(window.startTime, window.observedAt) : null;
  const rpc = source === 'rpc' ? await reader.history(window.from, window.to) : null;
  const holders = source === 'index' ? await indexedBorrowers() : null;
  const records = indexed?.records ?? rpc?.records ?? [];
  const borrowers = new Set<Address>(holders?.owners ?? []);
  const repayments = [];
  const withdrawals = [];
  for (const item of records) {
    if (item.kind === 'Withdraw') withdrawals.push(item);
    else {
      borrowers.add(item.owner);
      if (item.kind === 'Repay') repayments.push(item);
    }
  }
  const repaymentByOwner = byOwner(repayments, (item) => item.owner);
  const withdrawalByOwner = byOwner(withdrawals, (item) => item.owner);
  const owners = [...borrowers];
  const { positions, failures } = await reader.positions(owners, window.to, market.collateralLiquidity);
  const observed = positions.filter(({ debt }) => debt > 0n);
  const eligible = observed.filter(({ transferableAfterFullRepayUpperBound }) =>
    market.enabled && transferableAfterFullRepayUpperBound > 0n);
  eligible.sort((a, b) => a.debt === b.debt ? a.owner.localeCompare(b.owner) : a.debt > b.debt ? -1 : 1);

  const indexedHashes = indexed ? [...new Set(indexed.records.filter((event) => event.kind === 'Repay').map((event) => event.hash))] : [];
  const receiptSample = indexedHashes.slice(0, opts.classifications);
  const confirmed = indexed ? await reader.confirmedRepayments(receiptSample, window.from, window.to) : null;
  const groups = repayGroups(confirmed?.records ?? rpc?.records.filter((r) => r.kind === 'Repay') ?? []);
  const sample = [...groups].reverse().slice(0, opts.classifications);
  const classified = await reader.classifyRepayments(sample);
  const pricingSizes = [10_000n, 100_000n, 1_000_000n, 10_000_000n, 100_000_000n];
  const liquidity = [];
  for (const quantity of pricingSizes) {
    liquidity.push({ cirbtc: quantity, exit: await reader.bestExit(quantity, routes, window.to) });
  }

  const { records: _records, ...indexCoverage } = indexed ?? { records: [] };
  const { records: _logs, ...rpcCoverage } = rpc ?? { records: [] };
  return {
    mode: 'SCAN', unitConvention: 'bigint strings: USDC micro-units, cirBTC satoshi, health factor WAD',
    window, historySource: source === 'index' ? 'AaveKit indexed Main Spoke activities' : 'Arc Main Spoke raw RPC logs',
    indexCoverage, rpcCoverage,
    candidateUniverse: holders ? 'Indexed open USDC borrower addresses plus history. Balances and health read from Arc RPC.'
      : 'Borrow/Repay logs in successfully read ranges only.',
    holderIndex: holders ? { pages: holders.pages, complete: holders.complete, error: holders.error } : null,
    market, venue: 'Direct cirBTC/USDC Uniswap v3 pools; quoted on-chain at the scan block',
    positions: {
      candidates: owners.length, successfullyRead: positions.length, failedReads: failures,
      outstanding: observed.length, eligibleUpperBounds: eligible.length,
      debtSizeDistribution: distributionUsdc(observed.map((p) => p.debt)),
      returned: eligible.slice(0, opts.limit).map((p) => ({
        ...p, borrowerWillingness: 'unknown', repayments: repaymentByOwner.get(p.owner) ?? [],
        withdrawals: withdrawalByOwner.get(p.owner) ?? [],
      })),
    },
    history: {
      repayments: repayments.length, repaymentVolumeUsdc: sum(repayments.map((r) => r.amount)),
      repaymentSizeDistribution: distributionUsdc(repayments.map((r) => r.amount)),
      withdrawals: withdrawals.length, withdrawalVolumeCirBtc: sum(withdrawals.map((w) => w.amount)),
      checkedGroups: sample.length, classifiedGroups: classified.classified,
      indexedRepaymentTransactions: indexed ? indexedHashes.length : null,
      receiptChecks: confirmed ? { attempted: receiptSample.length, matched: confirmed.verified } : null,
      observedCirBtcBackedRepaymentVolumeUsdc: classified.observedCirBtcBackedVolume,
      observedCirBtcBackedClosuresAtEndOfBlock: classified.closures,
      historicalEligibility: 'Pre-block cirBTC enabled and supplied plus USDC debt, and end-of-block zero debt for a closure. This is a block-level proxy, not proof of an RFQ.',
      completeGroupClassification: groups.length === classified.classified &&
        (indexed ? indexed.complete && confirmed?.verified === indexedHashes.length : rpc?.failures.length === 0),
    },
    liquidity, executableQuotes: 0, realizedProfitUsdc: '0',
  };
}
