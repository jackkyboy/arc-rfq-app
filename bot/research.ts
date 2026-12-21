import { encodeFunctionData, decodeFunctionResult } from 'viem';
import { MARKET, min, tokenAbi } from './chain.ts';
import type { newReader } from './chain.ts';
import type { parseSetup } from './engine.ts';
import { indexedBorrowers, indexedHistory } from './indexer.ts';
import { bpsCost, candidateSizes, gasInUsdc } from './pricing.ts';
import { batchAnchors, batchExits, discoverRoutes, splitExits } from './research-market.ts';
import type { MarketQuote } from './research-market.ts';

type Reader = ReturnType<typeof newReader>;
type Setup = ReturnType<typeof parseSetup>;
type Window = { from: bigint; to: bigint; observedAt: bigint; startTime: bigint };
type Costs = { gas: bigint; funding: bigint; hedge: bigint; fixedRisk: bigint; movement: bigint };
const requirements = [1n, 5n, 10n, 15n, 20n, 25n];
const splitLevels = [500n, 2500n];
const sum = (values: bigint[]) => values.reduce((a, b) => a + b, 0n);
const larger = (a: bigint, b: bigint) => a > b ? a : b;

export function priceInterval(floor: bigint, proceeds: bigint, costs: Costs, floorProfit: bigint, bps: bigint) {
  const available = proceeds - sum(Object.values(costs));
  const absolute = available - larger(floorProfit, 1n);
  const relative = available >= 0n ? available * 10_000n / (10_000n + bps) : available;
  const ceiling = min(absolute, relative);
  return { borrowerMin: floor, buyerMax: ceiling, width: ceiling - floor,
    expectedNetAtBorrowerMin: available - floor, requiredProfit: larger(bpsCost(floor, bps), larger(floorProfit, 1n)),
    feasible: ceiling >= floor };
}

function best<T>(items: T[], score: (item: T) => bigint): T | null {
  return items.reduce<T | null>((winner, item) => winner === null || score(item) > score(winner) ? item : winner, null);
}

export async function researchEconomics(reader: Reader, setup: Setup, window: Window, historical: boolean) {
  const [market, discovery, index, holders, head] = await Promise.all([
    reader.marketStatus(window.to), discoverRoutes(reader, window.to),
    indexedHistory(window.startTime, window.observedAt), indexedBorrowers(), reader.client.getBlock({ blockNumber: window.to }),
  ]);
  const indexedOwners = new Set([...holders.owners, ...index.records.filter((row) => row.kind !== 'Withdraw').map((row) => row.owner)]);
  const { positions, failures } = await reader.positions([...indexedOwners], window.to, market.collateralLiquidity);
  const eligible = positions.filter((position) => position.transferableAfterFullRepayUpperBound > 0n);
  const gasPrice = historical ? head.baseFeePerGas : await reader.client.getGasPrice();
  if (gasPrice === null || gasPrice === undefined || gasPrice <= 0n) throw new Error('Arc gas price unavailable at evaluation block');
  const { transactionCosts: tx, operatingCosts: operating } = setup;
  const anchors = await batchAnchors(reader, eligible.map(({ debt }) => debt), discovery.v3Pools, window.to);
  const candidates = eligible.map((position) => {
    const cap = position.transferableAfterFullRepayUpperBound;
    const anchor = anchors.get(position.debt);
    const sizes = [...new Set(anchor ? [...candidateSizes(anchor, cap), cap]
      : [cap / 4n, cap / 2n, cap].filter((size) => size > 0n))];
    return { position, anchor: anchor ?? null, sizes };
  });
  const balance = (wallet: (typeof eligible)[number]['owner']) => reader.rpcCall(MARKET.usdc,
    encodeFunctionData({ abi: tokenAbi, functionName: 'balanceOf', args: [wallet] }), window.to);
  const balances = await reader.readBatch([balance(setup.buyer), ...eligible.map(({ owner }) => balance(owner))], 3);
  const decodeBalance = (index: number) => {
    const result = balances[index].result;
    return typeof result === 'string' && result !== '0x'
      ? decodeFunctionResult({ abi: tokenAbi, functionName: 'balanceOf', data: result as `0x${string}` }) : null;
  };
  const buyerBalance = decodeBalance(0);
  const sizes = candidates.flatMap((candidate) => candidate.sizes);
  const splitSizes = candidates.flatMap(({ sizes }) => sizes.length ? [sizes[Math.min(2, sizes.length - 1)]] : []);
  const [direct, legs] = await Promise.all([
    batchExits(reader, sizes, discovery.routes, window.to),
    batchExits(reader, splitSizes.flatMap((size) => splitLevels.flatMap((bps) => {
      const first = size * bps / 10_000n;
      return [first, size - first];
    })), discovery.routes.filter((route) => route.pools.length === 1), window.to),
  ]);
  const stale = !historical && BigInt(Math.floor(Date.now() / 1000)) >= head.timestamp + setup.ttl;
  const gas = (units: bigint) => gasInUsdc(units, gasPrice);
  const ownerRfqCosts = gas(tx.ownerCloseGas + tx.ownerRfqSetupGas);
  const quotableKinds = new Map<string, number>();
  const report = candidates.map(({ position, anchor, sizes }, index) => {
    const ownerBalance = decodeBalance(index + 1);
    let splitProbes = 0;
    const rows = sizes.flatMap((cirbtc, sizeIndex) => {
      const splits = sizeIndex === Math.min(2, sizes.length - 1)
        ? splitLevels.flatMap((bps) => splitExits(legs.results, cirbtc, bps)) : [];
      splitProbes += splits.length;
      const exits = [...(direct.results.get(cirbtc) ?? []), ...splits];
      exits.forEach((route) => quotableKinds.set(route.kind, (quotableKinds.get(route.kind) ?? 0) + 1));
      const altGas = (route: MarketQuote) => gas(tx.ownerAltRepayWithdrawApprovalGas + tx.ownerAltExitRouterOverheadGas + route.gas);
      const altCost = (route: MarketQuote) => altGas(route) + operating.borrowerAltFunding;
      const alternative = best(exits, (route) => route.output - altCost(route));
      if (!alternative) return [];
      const alternativeCashVerified = ownerBalance !== null && ownerBalance >= position.debt + altGas(alternative);
      const floor = larger(position.debt, alternative.output - altCost(alternative) + ownerRfqCosts + operating.minBorrowerBenefit);
      return exits.map((exit) => {
        const costs = {
          gas: gas(tx.buyerQuoteApprovalGas + tx.buyerExitApprovalGas + tx.buyerExitRouterOverheadGas + exit.gas),
          funding: operating.buyerFunding, hedge: operating.buyerHedge, fixedRisk: operating.buyerRisk,
          movement: bpsCost(exit.output, operating.movementBps),
        };
        const price = requirements.map((bps) => ({ bps, ...priceInterval(floor, exit.output, costs, operating.minBuyerNet, bps) }));
        return { cirbtc, exit, alternative, alternativeCashVerified, borrowerRfqCosts: ownerRfqCosts,
          borrowerAlternativeCosts: altCost(alternative), borrowerCashUsdc: ownerBalance, costs, price,
          minimumBuyerWorkingCapital: floor + costs.gas + operating.outstandingQuotes,
          gapBeforeBuyerCosts: exit.output - floor };
      });
    });
    const winners = requirements.map((bps, i) => ({ bps, opportunity: best(rows, (row) => row.price[i].width) }));
    const top = winners[0].opportunity;
    const minimumKnownPayment = top?.minimumBuyerWorkingCapital ?? position.debt + operating.outstandingQuotes;
    const rejection = [
      !market.enabled ? 'reserve_or_managers_unavailable' : null,
      !rows.length || stale ? 'market_price_stale_or_unavailable' : null,
      anchor !== null && position.transferableAfterFullRepayUpperBound < anchor ? 'insufficient_collateral_liquidity_at_direct_debt_anchor' : null,
      rows.length && rows.every((row) => row.price[0].width < 0n) ? 'negative_economic_margin' : null,
      buyerBalance === null ? 'buyer_inventory_unavailable' : buyerBalance < minimumKnownPayment ? 'insufficient_buyer_inventory' : null,
      'missing_borrower_authorization',
    ].filter((reason) => reason !== null);
    const routesByKind = Object.fromEntries([...Map.groupBy(rows, (row) => row.exit.kind)].map(([kind, available]) =>
      [kind, best(available, (row) => row.price[0].width)]));
    return { owner: position.owner, debt: position.debt, collateralLimit: position.transferableAfterFullRepayUpperBound,
      anchor, sizesEvaluated: sizes.length, quotedSizes: new Set(rows.map(({ cirbtc }) => cirbtc)).size,
      splitProbes, rejection, winners, routesByKind, rows };
  });
  const sensitivity = requirements.map((bps, i) => {
    const viable = stale || !market.enabled ? [] : report.filter((row) => row.winners[i].opportunity?.price[i].feasible);
    const opportunities = viable.map((row) => row.winners[i].opportunity!);
    return { bps, viable: viable.length, nominalSampleDebt: sum(viable.map((row) => row.debt)),
      expectedNetAtBorrowerMin: sum(opportunities.map((row) => row.price[i].expectedNetAtBorrowerMin)),
      minimumWorkingCapital: opportunities.length ? min(...opportunities.map((row) => row.minimumBuyerWorkingCapital)) : null,
      annualTurnoverForTargetUsdcAtThreshold: [20_000n, 25_000n].map((target) => target * 1_000_000n * 10_000n / bps),
    };
  });
  const costWaterfall = [
    ['before_buyer_costs', []], ['buyer_gas', ['gas']], ['funding_and_hedge', ['gas', 'funding', 'hedge']],
    ['fixed_risk', ['gas', 'funding', 'hedge', 'fixedRisk']], ['movement_buffer', ['gas', 'funding', 'hedge', 'fixedRisk', 'movement']],
  ] as const;
  const reasonCounts = Object.fromEntries([...Map.groupBy(report.flatMap(({ rejection }) => rejection), (reason) => reason)]
    .map(([reason, matches]) => [reason, matches.length]));
  return {
    block: window.to, historical, stale, gasPrice, buyerInventory: buyerBalance, market,
    costAssumptions: { transactionGasUnits: tx, operating },
    cohort: { indexPages: index.pages, holderPages: holders.pages, marketIndexComplete: index.complete && holders.complete,
      universe: indexedOwners.size, stateReads: positions.length, stateFailures: failures, eligible: eligible.length, evaluated: report.length },
    discovery, routeQuotesByKind: Object.fromEntries(quotableKinds), singleAndHopProbes: Object.fromEntries(direct.probes),
    splitLegProbes: Object.fromEntries(legs.probes), rejectionCounts: reasonCounts, sensitivity,
    costWaterfall: Object.fromEntries(costWaterfall.map(([stage, keys]) => [stage, report.filter(({ rows }) =>
      rows.some((row) => row.gapBeforeBuyerCosts - sum(keys.map((key) => row.costs[key as keyof Costs])) >= row.price[0].requiredProfit)).length])),
    bestNetAcrossSample: best(report.flatMap(({ rows }) => rows), (row) => row.price[0].expectedNetAtBorrowerMin)?.price[0].expectedNetAtBorrowerMin ?? null,
    borrowerBenchmark: 'Best sampled same-collateral exit minus self-funded repay/withdraw/sale costs, conditional on funding. Aave Repay with Supply and other aggregator exits were not modeled without an executable quote.',
    splitMethod: 'Independent disjoint pool legs at one block, 5/95 and 25/75 allocations at one representative size per borrower. Gas includes both legs and 30000 extra units.',
    executableQuotes: 0, realizedProfitUsdc: 0n, candidates: report.map(({ rows: _rows, ...row }) => row),
  };
}
