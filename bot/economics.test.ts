import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { MARKET } from './chain.ts';
import type { newReader } from './chain.ts';
import { parseSetup, quote, simulate } from './engine.ts';
import { candidateSizes, evaluate, gasInUsdc } from './pricing.ts';
import { priceInterval } from './research.ts';
import { splitExits } from './research-market.ts';
import type { MarketQuote } from './research-market.ts';

const owner = privateKeyToAccount('0x' + 'a11ce'.padStart(64, '0') as `0x${string}`);
const buyer = privateKeyToAccount('0x' + 'b0b'.padStart(64, '0') as `0x${string}`);
const settlement = '0x0000000000000000000000000000000000000123';
const artifact = JSON.parse(readFileSync(new URL('../web/contract.json', import.meta.url), 'utf8'));

test('RFQ price interval includes the exact threshold and rounds buyer capacity downward', () => {
  const costs = { gas: 1n, funding: 0n, hedge: 0n, fixedRisk: 0n, movement: 0n };
  const equality = priceInterval(10_000n, 10_011n, costs, 1n, 10n);
  assert.equal(equality.buyerMax, 10_000n);
  assert.equal(equality.feasible, true);
  assert.equal(equality.requiredProfit, 10n);
  const short = priceInterval(10_000n, 10_010n, costs, 1n, 10n);
  assert.equal(short.buyerMax, 9_999n);
  assert.equal(short.feasible, false);
  assert.equal(priceInterval(10_000n, 10_011n, costs, 11n, 10n).feasible, false);
  assert.equal(priceInterval(0n, 0n, costs, 0n, 1n).feasible, false);
});

test('split exits combine individual quotes only across distinct pools', () => {
  const a: MarketQuote = { id: 'a', kind: 'v3_direct', pools: ['a'], output: 25n, gas: 10n };
  const b: MarketQuote = { id: 'b', kind: 'v4_direct', pools: ['b'], output: 75n, gas: 20n };
  const quotes = new Map([[25n, [a]], [75n, [a, b]]]);
  assert.deepEqual(splitExits(quotes, 100n, 2_500n),
    [{ id: 'a/b:2500', kind: 'split', pools: ['a', 'b'], output: 100n, gas: 30_030n }]);
});

const setup = parseSetup({
  owner: owner.address, buyer: buyer.address, settlement, ttl: '120',
  transactionCosts: {
    buyerQuoteApprovalGas: '0', buyerExitApprovalGas: '0', buyerExitRouterOverheadGas: '40000',
    ownerRfqSetupGas: '0', ownerCloseGas: '550000', ownerAltRepayWithdrawApprovalGas: '800000',
    ownerAltExitRouterOverheadGas: '40000',
  },
  operatingCosts: {
    buyerFunding: '0', buyerHedge: '0', buyerRisk: '0', borrowerAltFunding: '0',
    movementBps: '0', outstandingQuotes: '0', maxBuyerPayment: '100000000',
    minBuyerNet: '1', minBorrowerBenefit: '1',
  },
});

test('Arc native gas rounds upward to six decimals and size grid stays within collateral', () => {
  assert.equal(gasInUsdc(522_237n, 25_000_000_000n), 13_056n);
  assert.equal(gasInUsdc(1n, 1n), 1n);
  assert.deepEqual(candidateSizes(10_000n, 9_850n), [9_800n, 9_850n]);
});

const model = {
  debt: 1_000_000n, buyerExit: 1_300_000n, buyerTransactionGas: 500n, buyerFunding: 300n, buyerHedge: 100n,
  buyerRisk: 100n, movementBps: 25n, buyerSpendCap: 1_300_000n, borrowerRfqCosts: 500n,
  bestComparableAlternativeNet: 285_000n, minBuyerNet: 1n, minBorrowerBenefit: 1n,
};
test('pricing conserves retained collateral by comparing same-size proceeds and rejects adverse economics', () => {
  const price = evaluate(model);
  assert.equal(price.payment, 1_285_501n);
  assert.equal(price.marketMovementBuffer, 3_250n);
  assert.equal(price.borrowerBenefit, 1n);
  assert.equal(price.expectedBuyerNet, 10_249n);
  assert.deepEqual(price.feeScenarios.map((x) => x.bps), [5n, 10n, 15n]);
  assert.equal(evaluate({ ...model, buyerSpendCap: 0n }).accepted, false);
  assert.equal(evaluate(model, 1_285_000n).accepted, false);
  assert.equal(evaluate({ ...model, buyerHedge: 100_000n }).accepted, false);
});

function fixture({ ownerUsdc = 10_000_000n, buyerUsdc = 10_000_000n } = {}) {
  const requests: string[] = [];
  const timestamp = BigInt(Math.floor(Date.now() / 1000));
  const route = { fee: 100, pool: '0x82916bee18fCEF517B26C72d7Cb5F13694E1dB41' };
  const constants: Record<string, unknown> = {
    usdc: MARKET.usdc, cirBtc: MARKET.cirbtc, spoke: MARKET.spoke, giver: MARKET.giver, taker: MARKET.taker,
    debtReserveId: 0n, collateralReserveId: 2n, allowance: 3_000_000n, withdrawAllowance: 10_000n,
    isPositionManager: true,
  };
  const reader = {
    client: {
      getChainId: async () => 5042, getBlock: async () => ({ number: 40n, timestamp }),
      getGasPrice: async () => 25_000_000_000n,
      getCode: async () => artifact.runtime, getTransactionCount: async () => 7,
      call: async () => { requests.push('call'); return {}; },
      estimateGas: async () => { requests.push('estimate'); return 510_000n; },
    },
    marketStatus: async () => ({ enabled: true, collateralLiquidity: 100_000_000n }),
    positions: async () => ({ positions: [{ owner: owner.address, debt: 1_000_000n, supplied: 50_000n,
      asCollateral: true, healthFactorWad: 2n * 10n ** 18n, borrowedReserves: 1n, transferableAfterFullRepayUpperBound: 50_000n }],
      failures: [] }),
    dexRoutes: async () => [route],
    collateralFor: async () => 3_000n,
    bestExit: async (amount: bigint) => ({ ...route, usdc: amount * 400n, gasUnits: 90_000n, ticksCrossed: 0 }),
    read: async ({ functionName, args }: { functionName: string; args: unknown[] }) =>
      functionName === 'balanceOf' ? args[0] === owner.address ? ownerUsdc : buyerUsdc : constants[functionName],
  } as unknown as ReturnType<typeof newReader>;
  return { reader, requests, timestamp };
}

test('declines an unsigned quote if borrower alternative or buyer funds are unavailable', async () => {
  for (const balances of [{ ownerUsdc: 100n }, { buyerUsdc: 0n }]) {
    const { reader } = fixture(balances);
    const output = await quote(reader, setup);
    assert.equal(output.best, null);
    assert.equal(output.executableQuotes, 0);
    assert.ok(output.candidates.length > 0);
  }
});

test('a positive unsigned economics result remains hypothetical', async () => {
  const { reader } = fixture();
  const output = await quote(reader, setup);
  assert.ok(output.best?.expectedBuyerNet && output.best.expectedBuyerNet > 0n);
  assert.equal(output.executableQuotes, 0);
});

test('simulates exact owner-authorized call without a transaction submission path', async () => {
  const { reader, requests, timestamp } = fixture();
  const data = encodeFunctionData({
    abi: artifact.abi, functionName: 'close', args: [{
      buyer: buyer.address, owner: owner.address, collateralRecipient: buyer.address,
      usdcIn: 1_192_000n, collateralOut: 3_000n, nonce: 1n, deadline: timestamp + 60n,
    }, { minUsdcIn: 1_180_000n, minDebtReduction: 1_000_000n, maxCollateralOut: 3_000n }, '0x1234'],
  });
  const transaction = { to: settlement, chainId: 5042, nonce: 7, gas: 550_000n, gasPrice: 25_000_000_000n, data } as const;
  const alteredSender = await buyer.signTransaction(transaction);
  await assert.rejects(simulate(reader, setup, alteredSender), /does not match/);
  assert.deepEqual(requests, []);
  const signed = await owner.signTransaction(transaction);
  const result = await simulate(reader, setup, signed);
  assert.equal(result.ownerAuthorized, true);
  assert.equal(result.settlementSimulationPassed, true);
  assert.equal(result.executableQuotes, 1);
  assert.deepEqual(requests, ['call', 'estimate']);
  assert.equal(result.realizedProfitUsdc, 0n);
});
