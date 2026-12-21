import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const port = Number(process.env.PORT || 4176);
const host = '127.0.0.1';
const origin = `http://${host}:${port}`;
const rpc = 'https://rpc.mainnet.arc.io';
const config = {
  chainId: 5042,
  rpc,
  explorer: 'https://explorer.arc.io',
  usdc: '0x3600000000000000000000000000000000000000',
  cirBtc: '0x171A4217b86A807A64eB94757Db6849fb4bDbAA0',
  spoke: '0xB843bdC3a87A05E77E07Df9FE48928b3A34b134d',
  giver: '0x01Da80Eef3004ebbF90b7637B1De7fF30fBc7cf1',
  taker: '0xe9fae1C386c6f45B1fb3C3Ef01aDE424DAd4bCcF',
  debtReserve: 0,
  collateralReserve: 2,
};
const methods = new Set([
  'eth_blockNumber', 'eth_call', 'eth_chainId', 'eth_estimateGas', 'eth_getBalance',
  'eth_getBlockByNumber', 'eth_getCode', 'eth_getTransactionByHash',
  'eth_getTransactionReceipt', 'eth_getTransactionCount',
]);
const page = await readFile(new URL('./web/index.html', import.meta.url));
const css = await readFile(new URL('./web/style.css', import.meta.url));
const { outputFiles: [bundle] } = await build({
  entryPoints: [fileURLToPath(new URL('./web/app.js', import.meta.url))],
  bundle: true, write: false, minify: true, format: 'esm',
});

function send(res, status, type, body) {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(body);
}

const assets = new Map([
  ['/', ['text/html; charset=utf-8', page]],
  ['/style.css', ['text/css; charset=utf-8', css]],
  ['/app.js', ['text/javascript; charset=utf-8', bundle.contents]],
  ['/api/config', ['application/json', JSON.stringify(config)]],
]);
const json = (res, status, body) => send(res, status, 'application/json', JSON.stringify(body));

async function readRpc(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 100_000) throw new Error('RPC request too large');
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString());
  if (body?.jsonrpc !== '2.0' || !methods.has(body.method)) throw new Error('Read-only RPC method is unavailable');
  return body;
}

createServer(async (req, res) => {
  if (req.headers.host !== `${host}:${port}` || (req.headers.origin && req.headers.origin !== origin)) {
    return json(res, 403, { error: 'Open the app from its local address' });
  }
  const asset = assets.get(req.url);
  if (req.method === 'GET' && asset) return send(res, 200, ...asset);
  if (req.method !== 'POST' || req.url !== '/api/rpc') return json(res, 404, { error: 'Route not found' });

  let body;
  try {
    body = await readRpc(req);
  } catch (error) {
    return json(res, 400, { error: error.message });
  }
  try {
    const upstream = await fetch(rpc, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    if (!upstream.ok) throw new Error(`Arc RPC HTTP ${upstream.status}`);
    return json(res, 200, await upstream.json());
  } catch (error) {
    console.error(`[${new Date().toISOString()}] ${body.method}: ${error.message}`);
    return json(res, 200, { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: 'Arc RPC unavailable. Try again.' } });
  }
}).listen(port, host, () => console.log(`Arc RFQ running at ${origin}`));
