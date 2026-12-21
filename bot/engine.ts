import { readFile } from 'node:fs/promises';
import {
  decodeFunctionData, getAddress, hexToBytes, isAddress, isHex,
  parseTransaction, recoverTransactionAddress,
} from 'viem';
import type { Abi, Address, Hex, TransactionSerialized } from 'viem';
import { MARKET, min, takerAbi, tokenAbi, spokeAbi } from './chain.ts';
import type { newReader, Exit } from './chain.ts';
import { bestPositive, candidateSizes, evaluate, gasInUsdc } from './pricing.ts';

type Reader = ReturnType<typeof newReader>;
type Dict = Record<string, unknown>;
type Setup = {
  owner: Address; buyer: Address; settlement?: Address;
  transactionCosts: {
    buyerQuoteApprovalGas: bigint; buyerExitApprovalGas: bigint; buyerExitRouterOverheadGas: bigint;
    ownerRfqSetupGas: bigint; ownerCloseGas: bigint; ownerAltRepayWithdrawApprovalGas: bigint;
    ownerAltExitRouterOverheadGas: bigint;
  };
  operatingCosts: {
    buyerFunding: bigint; buyerHedge: bigint; buyerRisk: bigint; borrowerAltFunding: bigint;
    movementBps: bigint; outstandingQuotes: bigint; maxBuyerPayment: bigint;
    minBuyerNet: bigint; minBorrowerBenefit: bigint;
  };
  ttl: bigint;
};
type Artifact = { abi: Abi; runtime: Hex; immutableReferences: Record<string, { start: number; length: number }[]> };
const artifact = JSON.parse(await readFile(new URL('../web/contract.json', import.meta.url), 'utf8')) as Artifact;

function unsigned(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !/^\d{1,78}$/.test(value) || BigInt(value) >= 1n << 256n) {
    throw new Error(`${label} must be a nonnegative uint256 decimal string in raw units`);
  }
  return BigInt(value);
}

function address(value: unknown, label: string): Address {
  if (typeof value !== 'string' || !isAddress(value) || BigInt(value) === 0n) {
    throw new Error(`${label} must be a nonzero address`);
  }
  return getAddress(value);
}

function record(value: unknown, label: string): Dict {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected object: ${label}`);
  return value as Dict;
}

export function parseSetup(input: unknown): Setup {
  const data = record(input, 'configuration');
  const owner = address(data.owner, 'owner');
  const buyer = address(data.buyer, 'buyer');
  if (owner === buyer) throw new Error('Buyer and borrower must be different accounts for economic comparison');
  const tx = record(data.transactionCosts, 'transactionCosts');
  const operating = record(data.operatingCosts, 'operatingCosts');
  const g = (key: string) => unsigned(tx[key], 'transactionCosts.' + key);
  const o = (key: string) => unsigned(operating[key], 'operatingCosts.' + key);
  const result = {
    owner, buyer, settlement: data.settlement === undefined ? undefined : address(data.settlement, 'settlement'),
    transactionCosts: {
      buyerQuoteApprovalGas: g('buyerQuoteApprovalGas'), buyerExitApprovalGas: g('buyerExitApprovalGas'),
      buyerExitRouterOverheadGas: g('buyerExitRouterOverheadGas'), ownerRfqSetupGas: g('ownerRfqSetupGas'),
      ownerCloseGas: g('ownerCloseGas'), ownerAltRepayWithdrawApprovalGas: g('ownerAltRepayWithdrawApprovalGas'),
      ownerAltExitRouterOverheadGas: g('ownerAltExitRouterOverheadGas'),
    },
    operatingCosts: {
      buyerFunding: o('buyerFunding'), buyerHedge: o('buyerHedge'), buyerRisk: o('buyerRisk'),
      borrowerAltFunding: o('borrowerAltFunding'), movementBps: o('movementBps'), outstandingQuotes: o('outstandingQuotes'),
      maxBuyerPayment: o('maxBuyerPayment'), minBuyerNet: o('minBuyerNet'), minBorrowerBenefit: o('minBorrowerBenefit'),
    },
    ttl: unsigned(data.ttl ?? '300', 'ttl'),
  };
  if (result.ttl < 1n || result.ttl > 3600n || result.operatingCosts.movementBps > 10_000n) throw new Error('Invalid TTL or movement buffer');
  if (result.transactionCosts.ownerCloseGas === 0n || result.transactionCosts.ownerAltRepayWithdrawApprovalGas === 0n ||
      result.transactionCosts.buyerExitRouterOverheadGas === 0n || result.transactionCosts.ownerAltExitRouterOverheadGas === 0n) {
    throw new Error('Include positive gas budgets for close, exit router overhead and the alternative transactions');
  }
  return result;
}

function normalizeRuntime(raw: Hex) {
  const bytes = hexToBytes(raw);
  for (const offsets of Object.values(artifact.immutableReferences)) {
    for (const { start, length } of offsets) bytes.fill(0, start, start + length);
  }
  return Buffer.from(bytes).toString('hex');
}

async function verifySettlement(reader: Reader, settlement: Address, blockNumber: bigint) {
  const code = await reader.client.getCode({ address: settlement, blockNumber });
  if (!code || code.length !== artifact.runtime.length || normalizeRuntime(code) !== normalizeRuntime(artifact.runtime)) {
    throw new Error('Settlement must use the verified locally compiled Phase A runtime');
  }
  const keys = ['usdc', 'cirBtc', 'spoke', 'giver', 'taker', 'debtReserveId', 'collateralReserveId'];
  const expected = [MARKET.usdc, MARKET.cirbtc, MARKET.spoke, MARKET.giver, MARKET.taker, MARKET.debtReserve, MARKET.collateralReserve];
  const values = await Promise.all(keys.map((functionName) => reader.read({
    address: settlement, abi: artifact.abi, functionName, blockNumber,
  })));
  if (values.some((value, i) => String(value).toLowerCase() !== String(expected[i]).toLowerCase())) {
    throw new Error('Settlement immutable configuration mismatch');
  }
}

async function context(reader: Reader, config: Setup) {
  const chain = await reader.client.getChainId();
  if (chain !== MARKET.chainId) throw new Error('Expected Arc Mainnet chain 5042');
  const head = await reader.client.getBlock({ blockTag: 'latest' });
  const { number: block, timestamp } = head;
  if (BigInt(Math.floor(Date.now() / 1000)) - timestamp > 120n) throw new Error('Arc RPC head is stale');
  const status = await reader.marketStatus(block);
  const { positions, failures } = await reader.positions([config.owner], block, status.collateralLiquidity);
  if (failures.length) throw new Error('Borrower position reads failed');
  const position = positions[0];
  const payerBalance = (wallet: Address) => reader.read({
    address: MARKET.usdc, abi: tokenAbi, functionName: 'balanceOf', args: [wallet], blockNumber: block,
  });
  const [gasPrice, routes, buyerUsdc, ownerUsdc] = await Promise.all([
    reader.client.getGasPrice(), reader.dexRoutes(block), payerBalance(config.buyer), payerBalance(config.owner),
  ]);
  return { block, timestamp, status, position, gasPrice, routes, buyerUsdc, ownerUsdc };
}

type Context = Awaited<ReturnType<typeof context>>;

function quoteEconomics(config: Setup, state: Context, exit: Exit, ownerCloseGas: bigint) {
  const { transactionCosts: tx, operatingCosts: costs } = config;
  const toUsdc = (units: bigint) => gasInUsdc(units, state.gasPrice);
  const buyerGas = toUsdc(tx.buyerQuoteApprovalGas + tx.buyerExitApprovalGas + tx.buyerExitRouterOverheadGas + exit.gasUnits);
  const ownerGas = toUsdc(tx.ownerRfqSetupGas + ownerCloseGas);
  const alternativeGas = toUsdc(tx.ownerAltRepayWithdrawApprovalGas + tx.ownerAltExitRouterOverheadGas + exit.gasUnits);
  const spendAfterReservations = state.buyerUsdc > costs.outstandingQuotes + buyerGas
    ? state.buyerUsdc - costs.outstandingQuotes - buyerGas : 0n;
  return {
    buyerGas, ownerGas, alternativeGas,
    canSelfFundAlternative: state.ownerUsdc >= state.position.debt + alternativeGas,
    input: {
      debt: state.position.debt, buyerExit: exit.usdc, buyerTransactionGas: buyerGas,
      buyerFunding: costs.buyerFunding, buyerHedge: costs.buyerHedge, buyerRisk: costs.buyerRisk,
      movementBps: costs.movementBps, buyerSpendCap: min(spendAfterReservations, costs.maxBuyerPayment),
      borrowerRfqCosts: ownerGas,
      bestComparableAlternativeNet: exit.usdc - state.position.debt - alternativeGas - costs.borrowerAltFunding,
      minBuyerNet: costs.minBuyerNet, minBorrowerBenefit: costs.minBorrowerBenefit,
    },
  };
}

async function assess(reader: Reader, config: Setup, state: Context, cirbtc: bigint, ownerCloseGas: bigint, payment?: bigint) {
  const exit = await reader.bestExit(cirbtc, state.routes, state.block);
  if (!exit) return null;
  const economics = quoteEconomics(config, state, exit, ownerCloseGas);
  const result = evaluate(economics.input, payment);
  if (!economics.canSelfFundAlternative) result.reasons.push('no_verified_executable_borrower_alternative');
  if (state.ownerUsdc < economics.ownerGas) result.reasons.push('owner_gas_balance_insufficient');
  result.accepted = result.reasons.length === 0;
  return {
    cirbtc, exit, ...result, requiredBuyerWorkingCapital: result.payment + economics.buyerGas + config.operatingCosts.outstandingQuotes,
    ownerGasUsdc: economics.ownerGas, buyerGasUsdc: economics.buyerGas, alternativeGasUsdc: economics.alternativeGas,
    baseline: economics.canSelfFundAlternative ? 'Self-funded full repay, withdraw and sell equal cirBTC via quoted direct DEX route'
      : 'No self-funded alternative verified',
  };
}

export async function quote(reader: Reader, config: Setup) {
  const state = await context(reader, config);
  const { position, status } = state;
  const cap = position.transferableAfterFullRepayUpperBound;
  const summary = {
    mode: 'QUOTE', block: state.block, borrower: config.owner, buyer: config.buyer,
    gasPriceNativeAtoms: state.gasPrice, quoteExpiresAt: state.timestamp + config.ttl,
    debtUsdc: position.debt, cirbtcWithdrawalUpperBound: cap, buyerInventoryUsdc: state.buyerUsdc,
    outstandingQuoteReservationsUsdc: config.operatingCosts.outstandingQuotes,
    executableQuotes: 0, realizedProfitUsdc: 0n,
    alternativeCoverage: 'Direct same-collateral sale and self-funded payoff assessed. No verified Aave Repay with Supply quote for Arc.',
    turnover: 'Unsigned and uncommitted. No verified borrower acceptance or capital recycling time.',
    costs: 'Gas units and non-gas costs are supplied budgets. Pool fees and price impact are already in exact-input output.',
  };
  if (!status.enabled || cap === 0n || state.routes.length === 0) {
    return { ...summary, candidates: [], best: null, breakEvenSampledNotionalUsdc: null, reason: 'market, position or route not eligible' };
  }
  const anchor = await reader.collateralFor(position.debt, state.routes, state.block);
  if (!anchor) {
    return { ...summary, candidates: [], best: null, breakEvenSampledNotionalUsdc: null, reason: 'no direct exit quote around full debt size' };
  }
  const candidates = [];
  const unquotableSizes = [];
  for (const quantity of candidateSizes(anchor, cap)) {
    const result = await assess(reader, config, state, quantity, config.transactionCosts.ownerCloseGas);
    if (result) candidates.push(result);
    else unquotableSizes.push(quantity);
  }
  if (BigInt(Math.floor(Date.now() / 1000)) >= summary.quoteExpiresAt) {
    throw new Error('The market snapshot expired during pricing');
  }
  const feasible = candidates.filter(({ accepted }) => accepted);
  return { ...summary, candidates, unquotableSizes, best: bestPositive(candidates),
    breakEvenSampledNotionalUsdc: feasible.length ? min(...feasible.map(({ payment }) => payment)) : null };
}

type CloseArgs = readonly [{
  buyer: Address; owner: Address; collateralRecipient: Address; usdcIn: bigint;
  collateralOut: bigint; nonce: bigint; deadline: bigint;
}, { minUsdcIn: bigint; minDebtReduction: bigint; maxCollateralOut: bigint }, Hex];

export async function simulate(reader: Reader, config: Setup, serialized: unknown) {
  if (!config.settlement) throw new Error('SIMULATE needs a deployed Phase A settlement address');
  if (typeof serialized !== 'string' || !isHex(serialized)) throw new Error('SIMULATE needs the signed owner transaction in the local --signed file');
  const raw = serialized as TransactionSerialized;
  const transaction = parseTransaction(raw);
  if (!transaction.to || !transaction.data || (transaction.value ?? 0n) !== 0n ||
      transaction.chainId !== MARKET.chainId || getAddress(transaction.to) !== config.settlement ||
      !transaction.gas || typeof transaction.nonce !== 'number') throw new Error('Owner transaction does not target Arc Phase A close');
  const sender = getAddress(await recoverTransactionAddress({ serializedTransaction: raw }));
  if (sender !== config.owner) throw new Error('Owner transaction signature does not match the configured borrower');
  const { functionName, args } = decodeFunctionData({ abi: artifact.abi, data: transaction.data });
  if (functionName !== 'close' || args?.length !== 3) throw new Error('The owner must authorize the exact close call');
  const [terms, limits] = args as CloseArgs;
  if (getAddress(terms.owner) !== config.owner || getAddress(terms.buyer) !== config.buyer ||
      getAddress(terms.collateralRecipient) !== config.buyer) throw new Error('Owner, buyer or collateral recipient mismatch');
  const maxFee = 'maxFeePerGas' in transaction ? transaction.maxFeePerGas : 'gasPrice' in transaction ? transaction.gasPrice : undefined;
  if (!maxFee) throw new Error('Missing gas fee cap');

  const state = await context(reader, config);
  const blockNumber = state.block;
  if (!state.status.enabled || terms.deadline <= state.timestamp || maxFee < state.gasPrice ||
      terms.usdcIn < limits.minUsdcIn || terms.collateralOut === 0n || terms.collateralOut > limits.maxCollateralOut ||
      state.position.debt < limits.minDebtReduction || terms.collateralOut > state.position.transferableAfterFullRepayUpperBound) {
    throw new Error('Latest chain state violates signed limits, expiry, reserve availability or gas fee cap');
  }
  await verifySettlement(reader, config.settlement, blockNumber);
  const [nonce, usdcAllowance, withdrawalAllowance, giver, taker] = await Promise.all([
    reader.client.getTransactionCount({ address: sender, blockTag: 'pending' }),
    reader.read({ address: MARKET.usdc, abi: tokenAbi, functionName: 'allowance',
      args: [config.buyer, config.settlement], blockNumber }),
    reader.read({ address: MARKET.taker, abi: takerAbi, functionName: 'withdrawAllowance',
      args: [MARKET.spoke, MARKET.collateralReserve, sender, config.settlement], blockNumber }),
    ...[MARKET.giver, MARKET.taker].map((manager) => reader.read({
      address: MARKET.spoke, abi: spokeAbi, functionName: 'isPositionManager', args: [sender, manager], blockNumber,
    })),
  ]);
  if (transaction.nonce !== nonce || usdcAllowance < terms.usdcIn || state.buyerUsdc < terms.usdcIn ||
      state.ownerUsdc < gasInUsdc(transaction.gas, maxFee) ||
      BigInt(withdrawalAllowance) < terms.collateralOut || !giver || !taker) {
    throw new Error('Current nonce, balances or approvals cannot execute this owner-authorized quote');
  }
  const request = { account: sender, to: config.settlement, data: transaction.data, blockNumber };
  // Only the decoded call goes to the RPC. The signed owner transaction stays local.
  await reader.client.call({ ...request, gas: transaction.gas });
  const actualGasEstimate = await reader.client.estimateGas(request);
  if (actualGasEstimate > transaction.gas) throw new Error('Exact call gas estimate exceeds the owner-authorized gas limit');
  const outcome = await assess(reader, config, { ...state, gasPrice: maxFee }, terms.collateralOut, transaction.gas, terms.usdcIn);
  if (BigInt(Math.floor(Date.now() / 1000)) >= min(terms.deadline, state.timestamp + config.ttl)) {
    throw new Error('The market snapshot or signed quote expired during simulation');
  }
  const executable = outcome?.accepted === true;
  return {
    mode: 'SIMULATE', block: blockNumber, ownerAuthorized: true, settlementSimulationPassed: true,
    executableQuotes: executable ? 1 : 0, decision: executable ? 'economic_candidate_simulated' : 'economic_rejection',
    actualGasEstimate, conservativeFeeCap: maxFee, outcome, realizedProfitUsdc: 0n,
  };
}
