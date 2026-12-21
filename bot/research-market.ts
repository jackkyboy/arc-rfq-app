import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { MARKET } from './chain.ts';
import type { DexRoute, newReader } from './chain.ts';

type Reader = ReturnType<typeof newReader>;
const v4Manager = '0x6049c9a0e26405C0985f9E3685C87d0aE917f82B';
const v4Quoter = '0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94';
const eurc = '0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1' as const;
const ids = [
  '0xc955cbfb9d03cde6f78901a81740264f895b9c00025beb9115cf2d7b86b3ee5a',
  '0x2e6e7f11473f1534c44954c6ff96848bf950ec20078686bd2e5f894893fbe560',
  '0x932a29f936ac1f6a682fef3eab27efd034bdb52f27ab9f184090cb47b9319ca7',
  '0x85ff2b5048d26bbdf37e249333b59891605149a4a5476cea5c93050501e0f83d',
  '0x277ee17ce1b8d104c7199bc4352a9b58467a585c8ae1b1bd735af7fce16b1a8d',
  '0x266ecece1d716f9a35a87cbc9834c0ef81f342e7b85ea45000070848a1fe1ffe',
  '0x51d70d1b051cf27b1dba844a9503bfabe88530a1500e31563a80e1b777eb6749',
  '0x5e62c38ad102f8605bc8a07b66024b61a308881a239248c1fb6fb781bb55de9c',
  '0x8bea76455993403109a779601c4141ac89d161af0273d43ce185c3c15edf6832',
] as const;
const v3Abi = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256,uint160,uint32,uint256)',
  'function quoteExactOutputSingle((address tokenIn,address tokenOut,uint256 amount,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256,uint160,uint32,uint256)',
]);
const v4Abi = parseAbi([
  'function poolKeys(bytes25) view returns (address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks)',
  'function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256,uint256)',
  'function quoteExactInput((address exactCurrency,(address intermediateCurrency,uint24 fee,int24 tickSpacing,address hooks,bytes hookData)[] path,uint128 exactAmount) params) returns (uint256,uint256)',
]);
type V4Key = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
type Route = { id: string; kind: 'v3_direct' | 'v4_direct' | 'v4_eurc_hop'; pools: string[]; fee?: number; keys?: V4Key[] };
export type MarketQuote = { id: string; kind: Route['kind'] | 'split'; pools: string[]; output: bigint; gas: bigint };
const stablePair = (key: V4Key, a: Address, b: Address) =>
  [key.currency0, key.currency1].includes(a) && [key.currency0, key.currency1].includes(b);

export async function discoverRoutes(reader: Reader, blockNumber: bigint) {
  const [direct, v4] = await Promise.all([
    reader.dexRoutes(blockNumber),
    Promise.all(ids.map(async (id) => {
      const values = await reader.read({ address: v4Manager, abi: v4Abi, functionName: 'poolKeys', args: [id.slice(0, 52) as Hex], blockNumber });
      const [currency0, currency1, fee, tickSpacing, hooks] = values;
      const verified = keccak256(encodeAbiParameters(
        [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }], values,
      )) === id;
      return { id, verified, key: { currency0, currency1, fee, tickSpacing, hooks } };
    })),
  ]);
  const plain = v4.filter(({ verified, key }) => verified && key.hooks === zeroAddress);
  const directly = plain.filter(({ key }) => stablePair(key, MARKET.cirbtc, MARKET.usdc));
  const firstHop = plain.filter(({ key }) => stablePair(key, MARKET.cirbtc, eurc));
  const secondHop = plain.filter(({ key }) => stablePair(key, eurc, MARKET.usdc));
  const routes: Route[] = [
    ...direct.map(({ pool, fee }) => ({ id: pool, kind: 'v3_direct' as const, pools: [pool], fee })),
    ...directly.map(({ id, key }) => ({ id, kind: 'v4_direct' as const, pools: [id], keys: [key] })),
    ...firstHop.flatMap((first) => secondHop.map((second) => ({
      id: first.id + '/' + second.id, kind: 'v4_eurc_hop' as const, pools: [first.id, second.id], keys: [first.key, second.key],
    }))),
  ];
  return { routes, v3Pools: direct, verifiedV4Pools: v4,
    excluded: v4.filter(({ verified, key }) => !verified || key.hooks !== zeroAddress).map(({ id, verified }) =>
      ({ id, reason: verified ? 'hook_execution_depends_on_router_or_hook_data' : 'pool_key_unverified' })) };
}

export async function batchAnchors(reader: Reader, debts: bigint[], routes: DexRoute[], block: bigint) {
  const unique = [...new Set(debts)];
  const input = unique.flatMap((debt) => routes.map((route) => ({ debt, fee: route.fee })));
  const rows = await reader.readBatch(input.map(({ debt, fee }) => reader.rpcCall(MARKET.quoter,
    encodeFunctionData({ abi: v3Abi, functionName: 'quoteExactOutputSingle', args: [
      { tokenIn: MARKET.cirbtc, tokenOut: MARKET.usdc, amount: debt, fee, sqrtPriceLimitX96: 0n },
    ] }), block)), 3);
  const anchors = new Map<bigint, bigint>();
  for (const [i, row] of rows.entries()) {
    if (typeof row.result !== 'string' || row.result === '0x') continue;
    const [amount, sqrt] = decodeFunctionResult({ abi: v3Abi, functionName: 'quoteExactOutputSingle', data: row.result as Hex });
    const debt = input[i].debt;
    if (sqrt > 4295128740n && amount > 0n && (!anchors.has(debt) || amount < anchors.get(debt)!)) anchors.set(debt, amount);
  }
  return anchors;
}

export async function batchExits(reader: Reader, sizes: bigint[], routes: Route[], block: bigint) {
  const jobs = [...new Set(sizes)].filter((size) => size > 0n).flatMap((size) => routes.map((route) => ({ size, route })));
  const requests = jobs.map(({ size, route }) => {
    if (route.kind === 'v3_direct') return reader.rpcCall(MARKET.quoter,
      encodeFunctionData({ abi: v3Abi, functionName: 'quoteExactInputSingle', args: [
        { tokenIn: MARKET.cirbtc, tokenOut: MARKET.usdc, amountIn: size, fee: route.fee!, sqrtPriceLimitX96: 0n },
      ] }), block);
    const [first] = route.keys!;
    if (route.kind === 'v4_direct') return reader.rpcCall(v4Quoter,
      encodeFunctionData({ abi: v4Abi, functionName: 'quoteExactInputSingle', args: [
        { poolKey: first, zeroForOne: first.currency0 === MARKET.cirbtc, exactAmount: size, hookData: '0x' },
      ] }), block);
    return reader.rpcCall(v4Quoter,
      encodeFunctionData({ abi: v4Abi, functionName: 'quoteExactInput', args: [{
        exactCurrency: MARKET.cirbtc, exactAmount: size, path: route.keys!.map(({ fee, tickSpacing, hooks }, index) =>
          ({ intermediateCurrency: index === 0 ? eurc : MARKET.usdc, fee, tickSpacing, hooks, hookData: '0x' as const })),
      }] }), block);
  });
  const replies = await reader.readBatch(requests, 3);
  const results = new Map<bigint, MarketQuote[]>();
  const probes = new Map<string, { attempts: number; quoted: number; unavailable: number; reverted: number }>();
  for (const [i, reply] of replies.entries()) {
    const { size, route } = jobs[i];
    const metrics = probes.get(route.id) ?? { attempts: 0, quoted: 0, unavailable: 0, reverted: 0 };
    probes.set(route.id, metrics);
    metrics.attempts++;
    if (typeof reply.result !== 'string' || reply.result === '0x') {
      if (/revert|liquidity/i.test(reply.error?.message ?? '')) metrics.reverted++;
      else metrics.unavailable++;
      continue;
    }
    const data = reply.result as Hex;
    const decoded = route.kind === 'v3_direct' ? decodeFunctionResult({ abi: v3Abi, functionName: 'quoteExactInputSingle', data })
      : decodeFunctionResult({ abi: v4Abi, functionName: route.kind === 'v4_direct' ? 'quoteExactInputSingle' : 'quoteExactInput', data });
    if (decoded[0] === 0n || (decoded.length === 4 && decoded[1] <= 4295128740n)) { metrics.reverted++; continue; }
    const quotes = results.get(size) ?? [];
    quotes.push({ id: route.id, kind: route.kind, pools: route.pools, output: decoded[0], gas: decoded.length === 4 ? decoded[3] : decoded[1] });
    results.set(size, quotes);
    metrics.quoted++;
  }
  return { results, probes };
}

export function splitExits(results: Map<bigint, MarketQuote[]>, size: bigint, splitBps: bigint) {
  const first = size * splitBps / 10_000n;
  const other = size - first;
  const direct = (size: bigint) => (results.get(size) ?? []).filter((leg) => leg.pools.length === 1);
  return direct(first).flatMap((left) => direct(other).filter((right) => right.pools[0] !== left.pools[0]).map((right) => ({
    id: left.id + '/' + right.id + ':' + splitBps, kind: 'split' as const, pools: [...left.pools, ...right.pools],
    output: left.output + right.output, gas: left.gas + right.gas + 30_000n,
  })));
}
