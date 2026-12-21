import { decodeFunctionResult, encodeFunctionData, getAddress, parseAbi, zeroAddress } from 'viem';
import type { Address, Hex } from 'viem';
import { MARKET, newReader } from './chain.ts';
import { discoverRoutes } from './research-market.ts';
import { bpsCost } from './pricing.ts';

const ETH = {
  chainId: 1, rpc: 'https://ethereum.drpc.org',
  usdc: getAddress('0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'),
  cirbtc: getAddress('0x72dfb2e44f59c5ad2bafe84314e5b99a7cd5075e'),
  factory: getAddress('0x1f98431c8ad98523631ae4a59f267346ea31f984'),
  quoter: getAddress('0x61ffe014ba17989e743c5f6cb21bf9697530b21e'),
};
const WBTC = getAddress('0x2260fac5e5542a773aa44fbcfedf7c193bc2c599');
const WETH = getAddress('0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2');
const V4 = '0x8Dc178eFB8111BB0973Dd9d722ebeFF267c98F94';
const fees = [100, 500, 3000, 10000];
const factoryAbi = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const v3Abi = parseAbi(['function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256,uint160,uint32,uint256)']);
const v4Abi = parseAbi(['function quoteExactInputSingle(((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) poolKey,bool zeroForOne,uint128 exactAmount,bytes hookData) params) returns (uint256,uint256)']);
const tokenAbi = parseAbi(['function decimals() view returns (uint8)']);
type Reader = ReturnType<typeof newReader>;
type Key = {currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address};
type Leg = {pool: string; tokenIn: Address; tokenOut: Address; fee: number; key?: Key};
type Route = Leg[];
type Quote = {pools: string[]; tokens: Address[]; output: bigint; gas: bigint};
type Market = {reader: Reader; block: bigint; usdc: Address; cirbtc: Address; quoter: Address; routes: Route[]; errors: string[]};
const eq = (a: string,b: string) => a.toLowerCase() === b.toLowerCase();
const reverse = (route: Route): Route => [...route].reverse().map(l => ({...l, tokenIn:l.tokenOut, tokenOut:l.tokenIn}));
const rank = (a: Quote,b: Quote) => a.output > b.output ? -1 : a.output < b.output ? 1 : 0;
const cache = new Map<string, Promise<Quote|null>>();
async function v3Routes(reader: Reader, block: bigint, market: typeof ETH, errors: string[]): Promise<Route[]> {
  const pairs: [Address,Address][] = [[market.usdc,market.cirbtc],[market.usdc,WBTC],[WBTC,market.cirbtc],[market.usdc,WETH],[WETH,market.cirbtc]];
  const jobs = pairs.flatMap(([tokenIn,tokenOut]) => fees.map(fee => ({tokenIn,tokenOut,fee})));
  const rows = await reader.readBatch(jobs.map(j => reader.rpcCall(market.factory,encodeFunctionData({abi:factoryAbi,functionName:'getPool',args:[j.tokenIn,j.tokenOut,j.fee]}),block)),2);
  const legs: Leg[] = [];
  for (const [i,row] of rows.entries()) {
    if (typeof row.result !== 'string' || row.result === '0x') {errors.push('Ethereum factory: '+JSON.stringify(row.error ?? {}));continue;}
    const pool = decodeFunctionResult({abi:factoryAbi,functionName:'getPool',data:row.result as Hex});
    if (pool !== zeroAddress) legs.push({...jobs[i],pool});
  }
  return [...legs.filter(l=>eq(l.tokenOut,market.cirbtc)&&eq(l.tokenIn,market.usdc)).map(l=>[l]),
    ...[WBTC,WETH].flatMap(mid=>legs.filter(l=>eq(l.tokenIn,market.usdc)&&eq(l.tokenOut,mid)).flatMap(a=>legs.filter(l=>eq(l.tokenIn,mid)&&eq(l.tokenOut,market.cirbtc)).map(b=>[a,b])))];
}
async function quoteLeg(m: Market, leg: Leg, amount: bigint): Promise<Quote|null> {
  const id = [m.quoter,m.block,leg.pool,leg.tokenIn,amount].join(':');
  if (!cache.has(id)) cache.set(id,(async()=>{
    const data = leg.key ? encodeFunctionData({abi:v4Abi,functionName:'quoteExactInputSingle',args:[{poolKey:leg.key,zeroForOne:eq(leg.tokenIn,leg.key.currency0),exactAmount:amount,hookData:'0x'}]}) :
      encodeFunctionData({abi:v3Abi,functionName:'quoteExactInputSingle',args:[{tokenIn:leg.tokenIn,tokenOut:leg.tokenOut,amountIn:amount,fee:leg.fee,sqrtPriceLimitX96:0n}]});
    const [row] = await m.reader.readBatch([m.reader.rpcCall(leg.key?V4:m.quoter,data,m.block)]);
    if(typeof row.result!=='string'||row.result==='0x'){
      if (!/revert|liquidity/i.test(row.error?.message??'')) m.errors.push('quote '+leg.pool+': '+JSON.stringify(row.error??{}));
      return null;
    }
    const result = leg.key?decodeFunctionResult({abi:v4Abi,functionName:'quoteExactInputSingle',data:row.result as Hex}):decodeFunctionResult({abi:v3Abi,functionName:'quoteExactInputSingle',data:row.result as Hex});
    // V3 can return partial output when hitting the price boundary.
    if (result[0]<=0n || (result.length===4&&(result[1]<=4295128740n||result[1]>=1461446703485210103287273052203988822378723970341n)))return null;
    return {pools:[leg.pool],tokens:[leg.tokenIn,leg.tokenOut],output:result[0],gas:result.length===4?result[3]:result[1]};
  })());
  return cache.get(id)!;
}
async function quotes(m: Market, amount: bigint, buy: boolean) {
  const routes = buy?m.routes:m.routes.map(reverse);
  // Run only unique legs at a time; cached by block, direction and amount.
  const results = await Promise.all(routes.map(async route=>{
    let output=amount, gas=0n;
    for(const leg of route){
      const q=await quoteLeg(m,leg,output);
      if(!q)return null;
      output=q.output;gas+=q.gas;
    }
    return {pools:route.map(l=>l.pool),tokens:[route[0].tokenIn,...route.map(l=>l.tokenOut)],output,gas};
  }));
  return results.filter((x):x is Quote=>x!==null).sort(rank);
}
export async function crossChainResearch() {
  cache.clear();
  const arc = newReader({url:process.env.ARC_RPC_URL??'https://arc.drpc.org'});
  const eth = newReader({url:process.env.ETH_RPC_URL??ETH.rpc});
  const startedAt = BigInt(Math.floor(Date.now()/1000));
  const [a,e,aid,eid] = await Promise.all([arc.client.getBlock(),eth.client.getBlock(),arc.client.getChainId(),eth.client.getChainId()]);
  if(aid!==MARKET.chainId||eid!==ETH.chainId)throw new Error('Incorrect chain IDs');
  const skew=a.timestamp>e.timestamp?a.timestamp-e.timestamp:e.timestamp-a.timestamp;
  if(skew>30n||[a,e].some(b=>b.timestamp>startedAt+30n||startedAt-b.timestamp>60n))throw new Error('Stale or unsynchronized chain heads');
  const checks = await Promise.all([[arc,MARKET,a.number],[eth,ETH,e.number]].flatMap(([r,m,b])=>{
    const reader=r as Reader;const market=m as typeof ETH;const blockNumber=b as bigint;
    return [reader.read({address:market.usdc,abi:tokenAbi,functionName:'decimals',blockNumber}),reader.read({address:market.cirbtc,abi:tokenAbi,functionName:'decimals',blockNumber})];
  }));
  if(checks.join(',')!=='6,8,6,8')throw new Error('Unexpected token decimals');
  const errorsA:string[]=[],errorsE:string[]=[];
  const [ar,er]=await Promise.all([discoverRoutes(arc,a.number),v3Routes(eth,e.number,ETH,errorsE)]);
  const arcRoutes:Route[]=ar.routes.map(r=>{
    if(r.kind==='v3_direct')return [{pool:r.id,tokenIn:MARKET.usdc,tokenOut:MARKET.cirbtc,fee:r.fee!}];
    const keys=[...r.keys!].reverse();
    let tokenIn:Address=MARKET.usdc;
    return keys.map((key,i)=>{const tokenOut=eq(key.currency0,tokenIn)?key.currency1:key.currency0;const l={pool:[...r.pools].reverse()[i],tokenIn,tokenOut,fee:key.fee,key};tokenIn=tokenOut;return l;});
  });
  const am:Market={reader:arc,block:a.number,usdc:MARKET.usdc,cirbtc:MARKET.cirbtc,quoter:MARKET.quoter,routes:arcRoutes,errors:errorsA};
  const em:Market={reader:eth,block:e.number,usdc:ETH.usdc,cirbtc:ETH.cirbtc,quoter:ETH.quoter,routes:er,errors:errorsE};
  const rows=[];
  async function direction(source:Market,dest:Market,notional:bigint,name:string){
    const buys=await quotes(source,notional,true);
    // Best acquisition is sufficient for a gross screen if its exit can fill.
    // Otherwise try the next distinct acquisition output.
    let best:{buy:Quote;sell:Quote}|null=null;
    for(const buy of buys){
      const sell=(await quotes(dest,buy.output,false))[0];
      if(sell){best={buy,sell};break;}
    }
    if(!best)return {name,notional,quoted:false as const,buyCount:buys.length};
    const gross=best.sell.output-notional;
    return {name,notional,quoted:true as const,buyCount:buys.length,...best,gross,grossBps:Number(gross*1000000n/notional)/100,
      netProfit:null, sensitivity:[1n,5n,10n,15n,20n,25n].map(bps=>({bps,grossAfterAdverseMove:gross-bpsCost(best!.sell.output,bps)})),
      prefundedMinimumExcludingGas: notional+best.sell.output};
  }
  for(const size of [100n,500n,1000n,5000n,10000n,25000n,50000n]){
    const n=size*1000000n;
    rows.push(...await Promise.all([direction(am,em,n,'A'),direction(em,am,n,'B')]));
    if(size===1000n&&!rows.some(r=>r.quoted&&r.gross>0n))break;
  }
  const complete=rows.filter(r=>r.quoted);
  const best=complete.sort((x,y)=>x.grossBps>y.grossBps?-1:1)[0]??null;
  const finishedAt=BigInt(Math.floor(Date.now()/1000));
  const positive=complete.some(r=>r.gross>0n);
  return {mode:'CROSS_CHAIN_RESEARCH',readOnly:true,startedAt,finishedAt,snapshot:{arc:{block:a.number,hash:a.hash,timestamp:a.timestamp},ethereum:{block:e.number,hash:e.hash,timestamp:e.timestamp},skewSeconds:skew},
    routeCoverage:{arc:arcRoutes,ethereum:er,arcExcluded:ar.excluded,aero:'not verified at pool level; excluded',ethereumV4:'not probed in initial screen'},
    errors:{arc:errorsA,ethereum:errorsE},quoteCalls:cache.size,rows,best,
    decision:positive?'CONDITIONAL':errorsA.length||errorsE.length||complete.length!==rows.length||finishedAt-a.timestamp>120n||finishedAt-e.timestamp>120n?'INCOMPLETE':'FAIL_SCREEN',
    limitations:['Gross only; no net or RFQ interval without verified execution costs and borrower alternative.','Quotes are pinned simulations, not guaranteed fills.','No bridge fees, capital return, funding or historical frequency assumed.','FAIL_SCREEN applies to sampled routes only, not all liquidity.']};
}
