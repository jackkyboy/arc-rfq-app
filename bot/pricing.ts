import { min } from './chain.ts';

export const TOKEN_SCALE = 1_000_000n;
const BPS = 10_000n;
const NATIVE_PER_USDC_MICRO = 10n ** 12n;

function ceilDiv(x: bigint, y: bigint) {
  return (x + y - 1n) / y;
}

export function gasInUsdc(gasUnits: bigint, priceInNativeAtoms: bigint) {
  if (gasUnits < 0n || priceInNativeAtoms < 0n) throw new Error('Gas inputs must be nonnegative');
  return ceilDiv(gasUnits * priceInNativeAtoms, NATIVE_PER_USDC_MICRO);
}

export function bpsCost(value: bigint, bps: bigint) {
  if (value < 0n || bps < 0n || bps > BPS) throw new Error('Invalid value or basis points');
  return ceilDiv(value * bps, BPS);
}

export function candidateSizes(anchor: bigint, collateralCap: bigint) {
  if (anchor <= 0n || collateralCap <= 0n) return [];
  const steps = [9_800n, 9_950n, 10_000n, 10_050n, 10_250n, 10_500n, 11_000n, 12_500n];
  return [...new Set(steps.map((step) => min(ceilDiv(anchor * step, BPS), collateralCap)).filter((x) => x > 0n))];
}

type Economics = {
  debt: bigint;
  buyerExit: bigint;
  buyerTransactionGas: bigint;
  buyerFunding: bigint;
  buyerHedge: bigint;
  buyerRisk: bigint;
  movementBps: bigint;
  buyerSpendCap: bigint;
  borrowerRfqCosts: bigint;
  bestComparableAlternativeNet: bigint;
  minBuyerNet: bigint;
  minBorrowerBenefit: bigint;
};

export function evaluate(input: Economics, fixedPayment?: bigint) {
  const minimumBuyerNet = input.minBuyerNet > 0n ? input.minBuyerNet : 1n;
  const minimumOwnerBenefit = input.minBorrowerBenefit > 0n ? input.minBorrowerBenefit : 1n;
  const marketMovementBuffer = bpsCost(input.buyerExit, input.movementBps);
  const buyerCosts = input.buyerTransactionGas + input.buyerFunding + input.buyerHedge + input.buyerRisk + marketMovementBuffer;
  const ownerFloor = [
    input.debt,
    input.bestComparableAlternativeNet + input.debt + input.borrowerRfqCosts + minimumOwnerBenefit,
  ].reduce((x, y) => x > y ? x : y);
  const buyerBreakEven = input.buyerExit - buyerCosts;
  const buyerCeiling = min(buyerBreakEven - minimumBuyerNet, input.buyerSpendCap);
  const payment = fixedPayment ?? ownerFloor;
  const expectedBuyerNet = buyerBreakEven - payment;
  const borrowerBenefit = payment - input.debt - input.borrowerRfqCosts - input.bestComparableAlternativeNet;
  const reasons = [];
  if (payment < input.debt) reasons.push('payment_below_current_debt');
  if (payment > input.buyerSpendCap) reasons.push('buyer_inventory_insufficient');
  if (borrowerBenefit < minimumOwnerBenefit) reasons.push('borrower_value_below_equivalent_alternative');
  if (expectedBuyerNet < minimumBuyerNet) reasons.push('buyer_net_below_minimum');
  return {
    accepted: reasons.length === 0, reasons, payment, ownerFloor, buyerCeiling, buyerBreakEven,
    buyerCosts, marketMovementBuffer, expectedBuyerNet, borrowerBenefit,
    feeScenarios: [5n, 10n, 15n].map((bps) => ({
      bps, hypotheticalBuyerFee: bpsCost(payment, bps), expectedBuyerNet: expectedBuyerNet - bpsCost(payment, bps),
    })),
  };
}

export function bestPositive<T extends { accepted: boolean; expectedBuyerNet: bigint; payment: bigint }>(quotes: T[]) {
  return quotes.filter((item) => item.accepted).sort((a, b) => {
    if (a.expectedBuyerNet !== b.expectedBuyerNet) return a.expectedBuyerNet > b.expectedBuyerNet ? -1 : 1;
    return a.payment < b.payment ? -1 : a.payment === b.payment ? 0 : 1;
  })[0] ?? null;
}
