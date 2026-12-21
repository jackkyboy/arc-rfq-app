import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { newReader } from './chain.ts';
import { scan } from './scanner.ts';
import { parseSetup, quote, simulate } from './engine.ts';
import { verifyHistory } from './research-history.ts';
import { researchEconomics } from './research.ts';
import { crossChainResearch } from './cross-chain-research.ts';

function integer(value: string, min: number, max: number, label: string) {
  if (!/^\d+$/.test(value)) throw new Error(`${label} must be an integer`);
  const number = Number(value);
  if (number < min || number > max) throw new Error(`${label} must be in [${min}, ${max}]`);
  return number;
}

async function start() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean' }, source: { type: 'string', default: 'index' }, config: { type: 'string' }, signed: { type: 'string' },
      days: { type: 'string', default: '30' }, limit: { type: 'string', default: '25' },
      'classify-limit': { type: 'string', default: '500' },
      'from-block': { type: 'string' }, 'to-block': { type: 'string' },
      section: { type: 'string', default: 'all' },
    },
  });
  if (values.help) {
    console.log(`npm run rfq -- SCAN [--days 30] [--source index|rpc] [--limit 25] [--classify-limit 500]
npm run rfq -- SCAN --from-block BLOCK --to-block BLOCK
npm run rfq -- QUOTE --config ./research.json
npm run rfq -- SIMULATE --config ./research.json --signed ./owner-signed-close.txt
npm run rfq -- RESEARCH --config ./research.json [--section all|history|economics] [--from-block BLOCK --to-block BLOCK]

npm run rfq -- CROSS_CHAIN_RESEARCH

The default mode is SIMULATE. LIVE is disabled.
ARC_RPC_URL can override the read-only Arc RPC. ARC_LOG_RANGE defaults to 10000.
Each unsigned amount and gas-unit input in research.json is a decimal string.
Configuration fields:
  owner, buyer, settlement (required for SIMULATE), ttl (seconds, optional);
  transactionCosts: buyerQuoteApprovalGas, buyerExitApprovalGas, buyerExitRouterOverheadGas,
    ownerRfqSetupGas, ownerCloseGas, ownerAltRepayWithdrawApprovalGas, ownerAltExitRouterOverheadGas;
  operatingCosts (USDC micro-units except movementBps): buyerFunding, buyerHedge, buyerRisk,
    borrowerAltFunding, movementBps, outstandingQuotes, maxBuyerPayment, minBuyerNet, minBorrowerBenefit.
Enter explicit budgets for the full flow. A zero budget is appropriate only for an already
completed approval or nonapplicable cost. SIMULATE reads the owner's signed Arc close transaction
from a local file, decodes it, and uses a read-only contract call. Keep that file private.`);
    return;
  }
  const [mode = 'SIMULATE', extra] = positionals;
  if (mode === 'CROSS_CHAIN_RESEARCH' && !extra) {
    console.log(JSON.stringify(await crossChainResearch(), (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2));
    return;
  }
  if (extra || !['SCAN', 'QUOTE', 'SIMULATE', 'RESEARCH'].includes(mode)) {
    throw new Error('Mode must be SCAN, QUOTE, SIMULATE or RESEARCH. LIVE is disabled.');
  }
  const range = BigInt(integer(process.env.ARC_LOG_RANGE ?? '10000', 1, 100_000, 'ARC_LOG_RANGE'));
  const reader = newReader({ url: process.env.ARC_RPC_URL, range });
  let result;
  if (mode === 'SCAN' || mode === 'RESEARCH') {
    const days = integer(values.days, 30, 90, 'days');
    const limit = integer(values.limit, 0, 500, 'limit');
    const classifications = integer(values['classify-limit'], 0, 25_000, 'classify-limit');
    let window;
    if (values['from-block'] || values['to-block']) {
      if (!values['from-block'] || !values['to-block']) throw new Error('Provide both block bounds');
      const from = BigInt(integer(values['from-block'], 1, Number.MAX_SAFE_INTEGER, 'from-block'));
      const to = BigInt(integer(values['to-block'], Number(from), Number.MAX_SAFE_INTEGER, 'to-block'));
      if (await reader.client.getChainId() !== 5042) throw new Error('Expected Arc Mainnet chain 5042');
      const [start, end] = await Promise.all([
        reader.client.getBlock({ blockNumber: from }), reader.client.getBlock({ blockNumber: to }),
      ]);
      window = { from, to, startTime: start.timestamp, observedAt: end.timestamp };
    } else window = await reader.historicalWindow(days);
    if (mode === 'SCAN') {
      if (values.source !== 'index' && values.source !== 'rpc') throw new Error('SCAN source must be index or rpc');
      result = await scan(reader, window, { limit, classifications, source: values.source });
    } else {
      if (!['all', 'history', 'economics'].includes(values.section)) throw new Error('RESEARCH section must be all, history or economics');
      if (!values.config && values.section !== 'history') throw new Error('RESEARCH economics needs --config');
      const setup = values.config ? parseSetup(JSON.parse(await readFile(values.config, 'utf8'))) : null;
      const history = values.section === 'economics' ? null : await verifyHistory(reader, window);
      const economics = values.section === 'history' || !setup ? null : await researchEconomics(reader, setup, window, !!values['to-block']);
      const incomeScenarios = history && economics ? economics.sensitivity.map(({ bps }) => ({
        thresholdBps: bps,
        scenarios: [1n, 5n, 10n].map((capturePercent) => {
          const observed = history.directCollateralFundedClosures.verifiedAddressableLowerBound;
          const seconds = history.window.seconds;
          const annualizedVolume = seconds > 0n ? observed * capturePercent * 365n * 86_400n / (100n * seconds) : 0n;
          return { capturePercent, annualizedVerifiedVolumeAtCapture: annualizedVolume,
            illustrativeNetAtThreshold: annualizedVolume * bps / 10_000n };
        }),
      })) : null;
      result = { mode: 'RESEARCH', history, economics, incomeScenarios };
    }
  } else {
    if (!values.config) throw new Error(`${mode} needs --config. Run npm run rfq -- --help`);
    const setup = parseSetup(JSON.parse(await readFile(values.config, 'utf8')));
    if (mode === 'QUOTE') result = await quote(reader, setup);
    else {
      if (!values.signed) throw new Error('SIMULATE needs --signed with the owner-authorized close transaction');
      result = await simulate(reader, setup, (await readFile(values.signed, 'utf8')).trim());
    }
  }
  console.log(JSON.stringify(result, (_key, value) => typeof value === 'bigint' ? value.toString() : value, 2));
}

await start().catch((error: { shortMessage?: string; message?: string }) => {
  console.error((error.shortMessage ?? error.message ?? 'Request failed').split('\n')[0]);
  process.exitCode = 1;
});
