import { decodeEventLog, getAddress, parseAbi, toEventSelector } from 'viem';
import type { Address, Hex } from 'viem';
import { events, MARKET } from './chain.ts';
import type { Log, newReader } from './chain.ts';
import { indexedHistory } from './indexer.ts';

type Reader = ReturnType<typeof newReader>;
type Window = { from: bigint; to: bigint; observedAt: bigint; startTime: bigint };
type MarketLog = { kind: 'Repay' | 'Borrow' | 'Withdraw' | 'LiquidationCall'; owner: Address; reserve: bigint;
  collateralReserve?: bigint; caller?: Address; hash: Hex; index: bigint; block: bigint; amount: bigint };
type Receipt = { transactionHash: Hex; status: Hex; logs: Log[] };
const transfer = parseAbi(['event Transfer(address indexed from,address indexed to,uint256 value)']);
const transferTopic = toEventSelector(transfer[0]);
const selectors = new Set(events.map((event) => toEventSelector(event)));
const total = (rows: { amount: bigint }[]) => rows.reduce((sum, row) => sum + row.amount, 0n);
const distinct = (rows: { owner: Address }[]) => new Set(rows.map((row) => row.owner)).size;
const chronological = (a: MarketLog, b: MarketLog) => a.block === b.block
  ? Number(a.index - b.index) : a.block < b.block ? -1 : 1;

function marketLogs(receipt: Receipt, window: Window) {
  return receipt.logs.flatMap((log): MarketLog[] => {
    if (log.address.toLowerCase() !== MARKET.spoke.toLowerCase() || !selectors.has(log.topics[0])) return [];
    const block = BigInt(log.blockNumber);
    if (block < window.from || block > window.to) return [];
    const { eventName, args } = decodeEventLog({ abi: events, data: log.data, topics: log.topics });
    const base = { kind: eventName, owner: getAddress(args.user), block, hash: receipt.transactionHash, index: BigInt(log.logIndex) };
    if (eventName === 'LiquidationCall') {
      return [{ ...base, reserve: args.debtReserveId, collateralReserve: args.collateralReserveId, amount: args.debtAmountRestored }];
    }
    const amount = eventName === 'Repay' ? args.totalAmountRepaid : eventName === 'Borrow' ? args.drawnAmount : args.withdrawnAmount;
    return [{ ...base, reserve: args.reserveId, caller: getAddress(args.caller), amount }];
  });
}

function verifiedSale(repay: MarketLog, withdrawal: MarketLog, receipt: Receipt, pools: Set<string>) {
  if (withdrawal.index >= repay.index || !repay.caller) return false;
  // Require a direct, ordered receipt flow from the repayment caller to a known pool and back.
  const transfers = receipt.logs.filter((log) => log.topics[0] === transferTopic && log.topics.length === 3 &&
    [MARKET.usdc.toLowerCase(), MARKET.cirbtc.toLowerCase()].includes(log.address.toLowerCase()) &&
    BigInt(log.logIndex) < repay.index).map((log) => ({
      token: log.address.toLowerCase(), index: BigInt(log.logIndex),
      ...decodeEventLog({ abi: transfer, data: log.data, topics: log.topics }).args,
    }));
  return transfers.some((sold) => sold.token === MARKET.cirbtc.toLowerCase() && sold.index > withdrawal.index &&
    sold.from === repay.caller && sold.value > 0n && sold.value <= withdrawal.amount &&
    transfers.some((received) => received.token === sold.token && received.to === sold.from &&
      received.from.toLowerCase() === MARKET.hub.toLowerCase() && received.value === withdrawal.amount &&
      received.index < sold.index) &&
    pools.has(sold.to.toLowerCase()) && transfers.some((paid) => paid.token === MARKET.usdc.toLowerCase() &&
      paid.from === sold.to && paid.to === repay.caller && paid.value >= repay.amount));
}

export async function verifyHistory(reader: Reader, window: Window) {
  const [prior, index, liquidations, routes] = await Promise.all([
    reader.client.getBlock({ blockNumber: window.from - 1n }),
    indexedHistory(window.startTime, window.observedAt), indexedHistory(window.startTime, window.observedAt, true),
    reader.dexRoutes(window.to),
  ]);
  if (prior.timestamp >= window.startTime) throw new Error('Start block skips part of the requested timestamp window');
  const hashes = [...new Set([...index.records, ...liquidations.records].map((item) => item.hash.toLowerCase() as Hex))];
  const replies = await reader.readBatch(hashes.map((hash) => ({ method: 'eth_getTransactionReceipt', params: [hash] })));
  const receipts = new Map<Hex, Receipt>();
  const unique = new Map<string, MarketLog>();
  let duplicateLogs = 0;
  const missingReceipts: Hex[] = [];
  for (const [i, reply] of replies.entries()) {
    const receipt = reply.result as Receipt | undefined;
    if (receipt?.status !== '0x1' || receipt.transactionHash.toLowerCase() !== hashes[i] || !Array.isArray(receipt.logs)) {
      missingReceipts.push(hashes[i]);
      continue;
    }
    receipts.set(receipt.transactionHash, receipt);
    for (const log of marketLogs(receipt, window)) {
      const key = log.hash.toLowerCase() + ':' + log.index;
      if (unique.has(key)) duplicateLogs++;
      unique.set(key, log);
    }
  }
  const logs = [...unique.values()].sort(chronological);
  const logsByOwner = Map.groupBy(logs, (log) => log.owner);
  const logsByHash = Map.groupBy(logs, (log) => log.hash);
  const repays = logs.filter((log) => log.kind === 'Repay' && log.reserve === MARKET.debtReserve);
  const grouped = [...Map.groupBy(repays, ({ owner, block }) => owner + ':' + block).values()];
  const groups = grouped.map((rows) => ({ owner: rows[0].owner, block: rows[0].block, amount: total(rows) }));
  const { states } = await reader.classifyRepayments(groups);
  const pools = new Set(routes.map((route) => route.pool.toLowerCase()));
  const classified = grouped.flatMap((rows, i) => rows.map((log) => {
    const state = states[i];
    const neighbours = (logsByHash.get(log.hash) ?? []).filter((entry) => entry.owner === log.owner);
    const ownerActivity = logsByOwner.get(log.owner) ?? [];
    const sameTxLiquidation = neighbours.some((entry) => entry.kind === 'LiquidationCall' && entry.reserve === MARKET.debtReserve);
    const repeatedBorrow = ownerActivity.some((entry) => entry.kind === 'Borrow' && entry.reserve === MARKET.debtReserve &&
      chronological(entry, log) > 0);
    const refinancingEvidence = neighbours.some((entry) => entry.kind === 'Borrow' && entry.reserve !== MARKET.debtReserve);
    const sameTxReborrow = neighbours.some((entry) => entry.kind === 'Borrow' && entry.reserve === MARKET.debtReserve);
    const withdrawals = neighbours.filter((entry) => entry.kind === 'Withdraw' && entry.reserve === MARKET.collateralReserve);
    const backed = !!state && state.debtBefore > 0n && state.cirbtcBefore > 0n && state.cirbtcEnabled;
    const closes = backed && state.debtAfter === 0n;
    const blockClosure = closes && log === rows.at(-1);
    const confirmedCollateralFunded = blockClosure && !sameTxLiquidation && !refinancingEvidence && !sameTxReborrow &&
      rows.length === 1 && withdrawals.some((withdrawal) =>
        verifiedSale(log, withdrawal, receipts.get(log.hash)!, pools));
    const category = !state ? 'historical_state_unavailable' : sameTxLiquidation ? 'liquidation_related_repay'
      : refinancingEvidence ? 'same_spoke_refinancing_evidence' : sameTxReborrow ? 'same_transaction_reborrow'
      : confirmedCollateralFunded ? 'direct_collateral_funded_closure' : blockClosure && withdrawals.length ? 'closure_withdrawal_funding_unverified'
      : blockClosure ? 'closure_funding_unverified' : 'other_repayment';
    return { ...log, backed, blockClosure, category, repeatedBorrow, withdrawalsInTransaction: withdrawals.length };
  }));
  const backed = classified.filter((row) => row.backed);
  const closures = backed.filter((row) => row.blockClosure);
  const funded = backed.filter((row) => row.category === 'direct_collateral_funded_closure');
  const liquidationLogs = logs.filter((log) => log.kind === 'LiquidationCall' && log.reserve === MARKET.debtReserve);
  const withdrawLogs = logs.filter((log) => log.kind === 'Withdraw' && log.reserve === MARKET.collateralReserve);
  const byCategory = Object.fromEntries([...Map.groupBy(classified, (row) => row.category)].map(([name, rows]) =>
    [name, { count: rows.length, uniqueBorrowers: distinct(rows), volume: total(rows) }]));
  return {
    window: { ...window, previousBlockTimestamp: prior.timestamp, seconds: window.observedAt - window.startTime },
    source: { activityPages: index.pages, liquidationPages: liquidations.pages, indexComplete: index.complete && liquidations.complete,
      receiptHashes: hashes.length, missingReceipts, duplicateLogs, stateGroups: groups.length,
      missingStateGroups: states.filter((state) => state === null).length },
    repayments: { count: repays.length, uniqueBorrowers: distinct(repays), volume: total(repays), byCategory },
    backed: { count: backed.length, uniqueBorrowers: distinct(backed), volume: total(backed),
      closures: closures.length, uniqueClosingBorrowers: distinct(closures),
      repeatedBorrowEvents: backed.filter((row) => row.repeatedBorrow).length,
      repeatBorrowers: distinct(backed.filter((row) => row.repeatedBorrow)) },
    directCollateralFundedClosures: { count: funded.length, uniqueBorrowers: distinct(funded), verifiedAddressableLowerBound: total(funded) },
    liquidations: { count: liquidationLogs.length, uniqueBorrowers: distinct(liquidationLogs), volume: total(liquidationLogs) },
    cirbtcWithdrawals: { count: withdrawLogs.length, volume: total(withdrawLogs) },
    evidenceLimit: 'Indexed transaction candidates, verified receipts. Block boundaries establish debt state; only a direct ordered pool flow is counted as proven funding. Cross-market refinances, routed or cross-transaction sales can be unclassified.',
    classified,
  };
}
