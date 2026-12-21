import {
  createPublicClient, decodeEventLog, decodeFunctionResult, encodeFunctionData,
  getAddress, http, parseAbi, toEventSelector, toHex,
} from 'viem';
import type { Address, Hex } from 'viem';

export const MARKET = {
  chainId: 5042,
  rpc: 'https://rpc.mainnet.arc.io',
  spoke: '0xB843bdC3a87A05E77E07Df9FE48928b3A34b134d',
  hub: '0x17288dfc86205301064577b98B02b81017e6F79C',
  usdc: '0x3600000000000000000000000000000000000000',
  cirbtc: '0x171A4217b86A807A64eB94757Db6849fb4bDbAA0',
  giver: '0x01Da80Eef3004ebbF90b7637B1De7fF30fBc7cf1',
  taker: '0xe9fae1C386c6f45B1fb3C3Ef01aDE424DAd4bCcF',
  factory: '0xf0db7b58379503491d857dB50AC9ece64c653918',
  quoter: '0x7DfD4F31be6814D2906BDE155c3e1B146EAc1468',
  debtReserve: 0n,
  collateralReserve: 2n,
} as const;

export const spokeAbi = parseAbi([
  'function getUserTotalDebt(uint256 reserveId,address user) view returns (uint256)',
  'function getUserSuppliedAssets(uint256 reserveId,address user) view returns (uint256)',
  'function getUserReserveStatus(uint256 reserveId,address user) view returns (bool,bool)',
  'function getUserAccountData(address user) view returns ((uint256 riskPremium,uint256 avgCollateralFactor,uint256 healthFactor,uint256 totalCollateralValue,uint256 totalDebtValueRay,uint256 activeCollateralCount,uint256 borrowCount))',
  'function getReserveConfig(uint256 reserveId) view returns ((uint24 collateralRisk,bool paused,bool frozen,bool borrowable,bool receiveSharesEnabled))',
  'function isPositionManager(address user,address manager) view returns (bool)',
  'function isPositionManagerActive(address manager) view returns (bool)',
  'function getReserveId(address hub,uint256 assetId) view returns (uint256)',
]);
export const tokenAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner,address spender) view returns (uint256)',
]);
export const hubAbi = parseAbi([
  'function getAssetLiquidity(uint256 assetId) view returns (uint256)',
  'function getAssetId(address underlying) view returns (uint256)',
]);
export const takerAbi = parseAbi([
  'function withdrawAllowance(address spoke,uint256 reserveId,address owner,address spender) view returns (uint256)',
]);
export const events = parseAbi([
  'event Borrow(uint256 indexed reserveId,address indexed caller,address indexed user,uint256 drawnShares,uint256 drawnAmount)',
  'event Repay(uint256 indexed reserveId,address indexed caller,address indexed user,uint256 drawnShares,uint256 totalAmountRepaid,(int256 sharesDelta,int256 offsetRayDelta,uint256 restoredPremiumRay) premiumDelta)',
  'event Withdraw(uint256 indexed reserveId,address indexed caller,address indexed user,uint256 withdrawnShares,uint256 withdrawnAmount)',
  'event LiquidationCall(uint256 indexed collateralReserveId,uint256 indexed debtReserveId,address indexed user,address liquidator,bool receiveShares,uint256 debtAmountRestored,uint256 drawnSharesLiquidated,(int256 sharesDelta,int256 offsetRayDelta,uint256 restoredPremiumRay) premiumDelta,uint256 collateralAmountRemoved,uint256 collateralSharesLiquidated,uint256 collateralSharesToLiquidator)',
]);
const factoryAbi = parseAbi(['function getPool(address tokenA,address tokenB,uint24 fee) view returns (address)']);
const dexAbi = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
  'function quoteExactOutputSingle((address tokenIn,address tokenOut,uint256 amount,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountIn,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);

type Rpc = { method: string; params: unknown[] };
type RpcReply = { id: number; result?: unknown; error?: { message: string; code: number } };
export type Log = { data: Hex; topics: [Hex, ...Hex[]]; blockNumber: Hex; transactionHash: Hex; logIndex: Hex; address: Address };
export type Activity = { kind: 'Borrow' | 'Repay' | 'Withdraw'; owner: Address; block: bigint; hash: Hex; index: bigint; amount: bigint };
export type DexRoute = { fee: number; pool: Address };
export type Exit = DexRoute & { usdc: bigint; gasUnits: bigint; ticksCrossed: number };

const BATCH_SIZE = 8;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const min = (...values: bigint[]) => values.reduce((x, y) => x < y ? x : y);

export function newReader(opts: { url?: string; range?: bigint } = {}) {
  const url = opts.url ?? MARKET.rpc;
  const range = opts.range ?? 10_000n;
  if (range < 1n) throw new Error('RPC range must be positive');
  const client = createPublicClient({ transport: http(url, { timeout: 15_000, retryCount: 4, retryDelay: 1000 }) });
  const read = client.readContract;

  async function raw(requests: Rpc[]) {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(requests.map((req, id) => ({ ...req, id, jsonrpc: '2.0' }))),
          signal: AbortSignal.timeout(25_000),
        });
        if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
        const reply: RpcReply[] = await response.json();
        if (!Array.isArray(reply)) throw new Error('RPC does not accept a JSON-RPC batch');
        const byId = new Map(reply.map((row) => [row.id, row]));
        const results = requests.map((_, id) => byId.get(id) ?? { id, error: { code: 0, message: 'No RPC reply' } });
        if (attempt < 2 && results.some((row) => row.error?.code === -32005)) {
          await sleep(800 * (attempt + 1));
          continue;
        }
        return results;
      } catch (error) {
        if (attempt >= 2) throw error;
        await sleep(500 * (attempt + 1));
      }
    }
  }

  function rpcCall(to: Address, data: Hex, block: bigint): Rpc {
    return { method: 'eth_call', params: [{ to, data }, toHex(block)] };
  }

  async function readBatch(requests: Rpc[], parallelBatches = 1) {
    const result: RpcReply[] = [];
    const width = BATCH_SIZE * parallelBatches;
    for (let start = 0; start < requests.length; start += width) {
      const batches = Array.from({ length: parallelBatches }, (_, i) =>
        requests.slice(start + i * BATCH_SIZE, start + (i + 1) * BATCH_SIZE)).filter((batch) => batch.length);
      result.push(...(await Promise.all(batches.map(raw))).flat());
      if (start + width < requests.length) await sleep(350);
    }
    return result;
  }

  async function historicalWindow(days: number) {
    const head = await client.getBlock({ blockTag: 'latest' });
    if (await client.getChainId() !== MARKET.chainId) throw new Error('Expected Arc Mainnet chain 5042');
    const startTime = head.timestamp - BigInt(days) * 86_400n;
    let low = 0n;
    let high = head.number;
    while (low < high) {
      const mid = (low + high) / 2n;
      const block = await client.getBlock({ blockNumber: mid });
      if (block.timestamp < startTime) low = mid + 1n;
      else high = mid;
    }
    return { from: low, to: head.number, observedAt: head.timestamp, startTime };
  }

  async function history(from: bigint, to: bigint) {
    if (from > to) throw new Error('from-block must be <= end block');
    const ranges: { start: bigint; end: bigint }[] = [];
    for (let start = from; start <= to; start += range) ranges.push({ start, end: min(to, start + range - 1n) });
    const records: Activity[] = [];
    const failures: { start: bigint; end: bigint; reason: string }[] = [];
    const seen = new Set<string>();
    const activityEvents = [events[0], events[1], events[2]] as const;
    const selectors = activityEvents.map((e) => toEventSelector(e));
    for (let index = 0; index < ranges.length; index += BATCH_SIZE) {
      const group = ranges.slice(index, index + BATCH_SIZE);
      let replies: RpcReply[];
      try {
        replies = await raw(group.map(({ start, end }) => ({
          method: 'eth_getLogs',
          params: [{ address: MARKET.spoke, fromBlock: toHex(start), toBlock: toHex(end),
            topics: [selectors, [toHex(MARKET.debtReserve, { size: 32 }), toHex(MARKET.collateralReserve, { size: 32 })]] }],
        })));
      } catch (error) {
        for (const interval of group) failures.push({ ...interval, reason: (error as Error).message });
        continue;
      }
      for (const [i, reply] of replies.entries()) {
        if (!Array.isArray(reply.result) || reply.result.length >= 10_000) {
          failures.push({ ...group[i], reason: reply.error?.message ?? 'RPC log result missing or hit output limit' });
          continue;
        }
        for (const log of reply.result as Log[]) {
          const { eventName, args } = decodeEventLog({ abi: activityEvents, data: log.data, topics: log.topics });
          if (args.reserveId !== (eventName === 'Withdraw' ? MARKET.collateralReserve : MARKET.debtReserve)) continue;
          const key = log.transactionHash + ':' + log.logIndex;
          if (seen.has(key)) continue;
          seen.add(key);
          const amount = eventName === 'Repay' ? args.totalAmountRepaid : eventName === 'Borrow' ? args.drawnAmount : args.withdrawnAmount;
          records.push({ kind: eventName, owner: getAddress(args.user), block: BigInt(log.blockNumber),
            hash: log.transactionHash, index: BigInt(log.logIndex), amount });
        }
      }
      if ((index / BATCH_SIZE + 1) % 10 === 0) process.stderr.write(`Scanned ${Math.min(index + BATCH_SIZE, ranges.length)} / ${ranges.length} log ranges\n`);
      if (index + BATCH_SIZE < ranges.length) await sleep(450);
    }
    records.sort((a, b) => a.block === b.block ? Number(a.index - b.index) : a.block < b.block ? -1 : 1);
    return { records, logRanges: ranges.length, failures };
  }

  const marketStatus = async (blockNumber: bigint) => {
    const [debtConfig, collateralConfig, debtId, collateralId, managers, collateralLiquidity] = await Promise.all([
      read({ address: MARKET.spoke, abi: spokeAbi, functionName: 'getReserveConfig', args: [MARKET.debtReserve], blockNumber }),
      read({ address: MARKET.spoke, abi: spokeAbi, functionName: 'getReserveConfig', args: [MARKET.collateralReserve], blockNumber }),
      read({ address: MARKET.hub, abi: hubAbi, functionName: 'getAssetId', args: [MARKET.usdc], blockNumber }),
      read({ address: MARKET.hub, abi: hubAbi, functionName: 'getAssetId', args: [MARKET.cirbtc], blockNumber }),
      Promise.all([MARKET.giver, MARKET.taker].map((manager) =>
        read({ address: MARKET.spoke, abi: spokeAbi, functionName: 'isPositionManagerActive', args: [manager], blockNumber }))),
      read({ address: MARKET.hub, abi: hubAbi, functionName: 'getAssetLiquidity', args: [MARKET.collateralReserve], blockNumber }),
    ]);
    const ids = await Promise.all([debtId, collateralId].map((id) => read({
      address: MARKET.spoke, abi: spokeAbi, functionName: 'getReserveId', args: [MARKET.hub, id], blockNumber,
    })));
    if (ids[0] !== MARKET.debtReserve || ids[1] !== MARKET.collateralReserve || collateralId !== MARKET.collateralReserve) {
      throw new Error('Arc market or reserve mapping changed');
    }
    return { enabled: !debtConfig.paused && !collateralConfig.paused && managers.every(Boolean), collateralLiquidity };
  };

  function readPositionCall(fn: 'getUserTotalDebt' | 'getUserSuppliedAssets' | 'getUserReserveStatus',
      reserve: bigint, owner: Address, block: bigint) {
    return rpcCall(MARKET.spoke, encodeFunctionData({ abi: spokeAbi, functionName: fn, args: [reserve, owner] }), block);
  }
  const debtCall = (owner: Address, block: bigint) => readPositionCall('getUserTotalDebt', MARKET.debtReserve, owner, block);
  const collateralCall = (owner: Address, block: bigint) => readPositionCall('getUserSuppliedAssets', MARKET.collateralReserve, owner, block);
  const enabledCall = (owner: Address, block: bigint) => readPositionCall('getUserReserveStatus', MARKET.collateralReserve, owner, block);
  const dataOf = (rows: RpcReply[]) => rows.map((row) => {
    if (row.error || typeof row.result !== 'string' || row.result === '0x') throw new Error(row.error?.message ?? 'Empty contract read');
    return row.result as Hex;
  });

  async function positions(owners: Address[], block: bigint, collateralLiquidity: bigint) {
    const queries = owners.flatMap((owner) => [
      debtCall(owner, block), collateralCall(owner, block), enabledCall(owner, block),
      rpcCall(MARKET.spoke, encodeFunctionData({ abi: spokeAbi, functionName: 'getUserAccountData', args: [owner] }), block),
    ]);
    const replies = await readBatch(queries);
    const answer = [];
    const failures = [];
    for (const [i, owner] of owners.entries()) {
      try {
        const [debtData, collateralData, statusData, accountData] = dataOf(replies.slice(i * 4, i * 4 + 4));
        const debt = decodeFunctionResult({ abi: spokeAbi, functionName: 'getUserTotalDebt', data: debtData });
        const supplied = decodeFunctionResult({ abi: spokeAbi, functionName: 'getUserSuppliedAssets', data: collateralData });
        const [asCollateral] = decodeFunctionResult({ abi: spokeAbi, functionName: 'getUserReserveStatus', data: statusData });
        const account = decodeFunctionResult({ abi: spokeAbi, functionName: 'getUserAccountData', data: accountData });
        answer.push({
          owner, debt, supplied, asCollateral, healthFactorWad: debt > 0n ? account.healthFactor : null,
          borrowedReserves: account.borrowCount, transferableAfterFullRepayUpperBound:
            account.borrowCount === 1n && debt > 0n && asCollateral ? min(supplied, collateralLiquidity) : 0n,
        });
      } catch (error) { failures.push({ owner, reason: (error as Error).message }); }
    }
    return { positions: answer, failures };
  }

  async function confirmedRepayments(hashes: Hex[], from: bigint, to: bigint) {
    const receipts = await readBatch(hashes.map((hash) => ({ method: 'eth_getTransactionReceipt', params: [hash] })));
    const records: Activity[] = [];
    let verified = 0;
    for (const [i, reply] of receipts.entries()) {
      const receipt = reply.result as { status?: string; blockNumber?: Hex; logs?: (Log & { address: Address })[] } | null;
      if (reply.error || !receipt?.blockNumber || !Array.isArray(receipt.logs) || receipt.status !== '0x1') continue;
      const block = BigInt(receipt.blockNumber);
      if (block < from || block > to) continue;
      let matched = false;
      for (const log of receipt.logs) {
        if (log.address.toLowerCase() !== MARKET.spoke.toLowerCase() || log.topics[0] !== toEventSelector(events[1])) continue;
        const { args } = decodeEventLog({ abi: [events[1]], data: log.data, topics: log.topics });
        if (args.reserveId !== MARKET.debtReserve) continue;
        matched = true;
        records.push({ kind: 'Repay', owner: getAddress(args.user), block, hash: hashes[i],
          index: BigInt(log.logIndex), amount: args.totalAmountRepaid });
      }
      if (matched) verified++;
    }
    return { records, verified };
  }

  async function classifyRepayments(groups: { owner: Address; block: bigint; amount: bigint }[]) {
    const queries = groups.flatMap(({ owner, block }) => [
      debtCall(owner, block - 1n), debtCall(owner, block), collateralCall(owner, block - 1n),
      enabledCall(owner, block - 1n),
    ]);
    const replies = await readBatch(queries);
    const states: ({ debtBefore: bigint; debtAfter: bigint; cirbtcBefore: bigint; cirbtcEnabled: boolean } | null)[] = [];
    let observedCirBtcBackedVolume = 0n;
    let closures = 0;
    let classified = 0;
    for (const [i, { amount }] of groups.entries()) {
      try {
        const [beforeDebt, afterDebt, balance, enabled] = dataOf(replies.slice(i * 4, i * 4 + 4));
        const toDebt = (data: Hex) => decodeFunctionResult({ abi: spokeAbi, functionName: 'getUserTotalDebt', data });
        const collateral = decodeFunctionResult({ abi: spokeAbi, functionName: 'getUserSuppliedAssets', data: balance });
        const [asCollateral] = decodeFunctionResult({ abi: spokeAbi, functionName: 'getUserReserveStatus', data: enabled });
        const debtBefore = toDebt(beforeDebt);
        const debtAfter = toDebt(afterDebt);
        states.push({ debtBefore, debtAfter, cirbtcBefore: collateral, cirbtcEnabled: asCollateral });
        classified++;
        if (asCollateral && collateral > 0n && debtBefore > 0n) {
          observedCirBtcBackedVolume += amount;
          if (debtAfter === 0n) closures++;
        }
      } catch { states.push(null); }
    }
    return { classified, observedCirBtcBackedVolume, closures, states };
  }

  async function dexRoutes(blockNumber: bigint): Promise<DexRoute[]> {
    const result = await Promise.all([100, 500, 3000, 10000].map(async (fee) => ({
      fee, pool: await read({ address: MARKET.factory, abi: factoryAbi, functionName: 'getPool',
        args: [MARKET.cirbtc, MARKET.usdc, fee], blockNumber }),
    })));
    return result.filter(({ pool }) => BigInt(pool) !== 0n);
  }

  async function quoteAmounts(amount: bigint, routes: DexRoute[], block: bigint, exactOut: boolean) {
    const common = { tokenIn: MARKET.cirbtc, tokenOut: MARKET.usdc, sqrtPriceLimitX96: 0n };
    const requests = routes.map(({ fee }) => rpcCall(MARKET.quoter, exactOut
      ? encodeFunctionData({ abi: dexAbi, functionName: 'quoteExactOutputSingle', args: [{ ...common, amount, fee }] })
      : encodeFunctionData({ abi: dexAbi, functionName: 'quoteExactInputSingle', args: [{ ...common, amountIn: amount, fee }] }), block));
    const replies = await readBatch(requests);
    return replies.flatMap((reply, i) => {
      try {
        const [data] = dataOf([reply]);
        const [amount, , ticksCrossed, gasUnits] = exactOut
          ? decodeFunctionResult({ abi: dexAbi, functionName: 'quoteExactOutputSingle', data })
          : decodeFunctionResult({ abi: dexAbi, functionName: 'quoteExactInputSingle', data });
        return [{ ...routes[i], amount, gasUnits, ticksCrossed }];
      } catch { return []; }
    });
  }

  async function bestExit(cirbtc: bigint, routes: DexRoute[], block: bigint): Promise<Exit | null> {
    const quotes = await quoteAmounts(cirbtc, routes, block, false);
    const best = quotes.sort((a, b) => a.amount === b.amount ? Number(a.gasUnits - b.gasUnits) : a.amount > b.amount ? -1 : 1)[0];
    return best && best.amount > 0n ? { fee: best.fee, pool: best.pool, usdc: best.amount, gasUnits: best.gasUnits, ticksCrossed: best.ticksCrossed } : null;
  }

  async function collateralFor(usdc: bigint, routes: DexRoute[], block: bigint) {
    const results = await quoteAmounts(usdc, routes, block, true);
    return results.length ? min(...results.map((r) => r.amount)) : null;
  }

  return { client, read, readBatch, rpcCall, historicalWindow, history, marketStatus, positions,
    confirmedRepayments, classifyRepayments, dexRoutes, bestExit, collateralFor };
}
