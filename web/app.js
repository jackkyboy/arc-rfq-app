import {
  createPublicClient, createWalletClient, custom, defineChain, formatUnits, getAddress,
  hashTypedData, hexToBigInt, http, isAddress, parseAbi, parseUnits, toHex,
} from 'viem';
import contract from './contract.json';

const byId = (id) => document.getElementById(id);
const configResponse = await fetch('/api/config');
if (!configResponse.ok) throw new Error('เปิดการตั้งค่า Arc ไม่สำเร็จ');
const settings = await configResponse.json();
const chain = defineChain({
  id: settings.chainId, name: 'Arc Mainnet',
  nativeCurrency: { name: 'USD Coin', symbol: 'USDC', decimals: 18 },
  rpcUrls: { default: { http: [settings.rpc] } },
  blockExplorers: { default: { name: 'Arc Explorer', url: settings.explorer } },
});
const rpc = createPublicClient({ chain, transport: http(location.origin + '/api/rpc', { batch: false }) });
const erc20 = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner,address spender) view returns (uint256)',
  'function approve(address spender,uint256 amount) returns (bool)',
]);
const spoke = parseAbi([
  'function getUserTotalDebt(uint256 reserveId,address user) view returns (uint256)',
  'function getUserSuppliedAssets(uint256 reserveId,address user) view returns (uint256)',
  'function setUserPositionManager(address positionManager,bool approve)',
  'function setUsingAsCollateral(uint256 reserveId,bool usingAsCollateral,address onBehalfOf)',
  'function supply(uint256 reserveId,uint256 amount,address onBehalfOf) returns (uint256,uint256)',
  'function borrow(uint256 reserveId,uint256 amount,address onBehalfOf) returns (uint256,uint256)',
]);
const taker = parseAbi([
  'function approveWithdraw(address spoke,uint256 reserveId,address spender,uint256 amount)',
]);
const reserve = { debt: BigInt(settings.debtReserve), collateral: BigInt(settings.collateralReserve) };
const quoteTypes = { Quote: [
  { name: 'buyer', type: 'address' },
  { name: 'owner', type: 'address' },
  { name: 'collateralRecipient', type: 'address' },
  { name: 'usdcIn', type: 'uint256' },
  { name: 'collateralOut', type: 'uint256' },
  { name: 'nonce', type: 'uint256' },
  { name: 'deadline', type: 'uint256' },
] };
const fields = ['owner', 'buyer', 'settlement', 'depositAmount', 'borrowAmount', 'quotePrice', 'quoteSize', 'minDebt', 'ttl'];
let remembered = {};
try { remembered = JSON.parse(localStorage.getItem('arc-rfq-v1') || '{}') || {}; } catch {}
let signed = remembered.signed;
const history = Array.isArray(remembered.history) ? remembered.history.filter(
  (item) => item && typeof item.label === 'string' && /^0x[0-9a-f]{64}$/i.test(item.hash),
).slice(0, 12) : [];
let provider;

function note(message, error = false) {
  byId('status').textContent = message;
  byId('status').classList.toggle('error', error);
}

function save() {
  const values = Object.fromEntries(fields.map((id) => [id, byId(id).value]));
  try { localStorage.setItem('arc-rfq-v1', JSON.stringify({ ...values, signed, history })); } catch {}
}

for (const id of fields) {
  if (typeof remembered[id] === 'string') byId(id).value = remembered[id];
  byId(id).addEventListener('input', save);
}

function address(id) {
  const value = byId(id).value.trim();
  if (!isAddress(value)) throw new Error(`กรอกที่อยู่ ${byId(id).parentElement.firstChild.textContent.trim()} ให้ถูกต้อง`);
  return getAddress(value);
}

function roles() {
  const owner = address('owner');
  const buyer = address('buyer');
  if (owner === buyer) throw new Error('เลือกบัญชีเจ้าของสถานะและผู้ซื้อคนละบัญชี');
  return { owner, buyer };
}

function amount(id, decimals, allowZero = false) {
  const value = byId(id).value.trim();
  const pattern = new RegExp(`^\\d{1,18}(?:\\.\\d{1,${decimals}})?$`);
  if (!pattern.test(value)) throw new Error(`ตรวจจำนวนในช่อง ${byId(id).parentElement.firstChild.textContent.trim()}`);
  const units = parseUnits(value, decimals);
  if (!allowZero && units === 0n) throw new Error('จำนวนต้องมากกว่าศูนย์');
  return units;
}

async function connect() {
  provider = window.ethereum?.providers?.find((item) => item.isMetaMask) ?? window.ethereum;
  if (!provider) throw new Error('เปิดหน้านี้ในเบราว์เซอร์โปรไฟล์ที่ติดตั้ง MetaMask แล้วลองอีกครั้ง');
  await provider.request({ method: 'eth_requestAccounts' });
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(chain.id) }] });
  } catch (error) {
    if (error.code !== 4902 && error.data?.originalError?.code !== 4902) throw error;
    await provider.request({ method: 'wallet_addEthereumChain', params: [{
      chainId: toHex(chain.id), chainName: chain.name, nativeCurrency: chain.nativeCurrency,
      rpcUrls: [settings.rpc], blockExplorerUrls: [settings.explorer],
    }] });
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHex(chain.id) }] });
  }
  provider.removeListener?.('accountsChanged', showWallet);
  provider.removeListener?.('chainChanged', showWallet);
  provider.on?.('accountsChanged', showWallet);
  provider.on?.('chainChanged', showWallet);
  await showWallet();
  note('เชื่อมกระเป๋าแล้ว');
}

async function activeAddress() {
  if (!provider) throw new Error('เชื่อม MetaMask ก่อน');
  const [accounts, id] = await Promise.all([
    provider.request({ method: 'eth_accounts' }),
    provider.request({ method: 'eth_chainId' }),
  ]);
  if (Number(id) !== chain.id) throw new Error('สลับ MetaMask ไป Arc Mainnet ก่อน');
  if (!accounts[0]) throw new Error('เลือกบัญชีที่เชื่อมกับแอปใน MetaMask');
  return getAddress(accounts[0]);
}

async function showWallet() {
  try { byId('wallet').textContent = `บัญชีที่กำลังใช้ ${await activeAddress()} · Arc Mainnet`; }
  catch (error) { byId('wallet').textContent = error.message; }
}

async function signer(expected) {
  const account = await activeAddress();
  if (expected && expected !== account) throw new Error(`สลับ MetaMask ไปบัญชี ${expected}`);
  return createWalletClient({ account, chain, transport: custom(provider) });
}

const read = (address, abi, functionName, args) => rpc.readContract({ address, abi, functionName, args });
const debtOf = (owner) => read(settings.spoke, spoke, 'getUserTotalDebt', [reserve.debt, owner]);
const tokenBalance = (token, account) => read(token, erc20, 'balanceOf', [account]);
const settlementArgs = [settings.usdc, settings.cirBtc, settings.spoke, settings.giver, settings.taker, reserve.debt, reserve.collateral];

function normalizedRuntime(code) {
  const characters = code.toLowerCase().slice(2).split('');
  for (const references of Object.values(contract.immutableReferences)) {
    for (const { start, length } of references) characters.fill('0', start * 2, (start + length) * 2);
  }
  return characters.join('');
}

async function verifySettlement() {
  const address_ = address('settlement');
  const code = await rpc.getCode({ address: address_ });
  if (code?.length !== contract.runtime.length || normalizedRuntime(code) !== normalizedRuntime(contract.runtime)) {
    throw new Error('ที่อยู่นี้ไม่มี bytecode ของ ArcRfqClose รุ่นที่มากับแอป');
  }
  const getters = ['usdc', 'cirBtc', 'spoke', 'giver', 'taker', 'debtReserveId', 'collateralReserveId'];
  const values = await Promise.all(getters.map((item) => read(address_, contract.abi, item, [])));
  if (values.some((value, index) => String(value).toLowerCase() !== String(settlementArgs[index]).toLowerCase())) {
    throw new Error('สัญญานี้ตั้งค่า token หรือ Aave market คนละชุดกับแอป');
  }
  return address_;
}

function renderTransaction({ label, hash }) {
  const item = document.createElement('li');
  const link = document.createElement('a');
  link.href = `${settings.explorer}/tx/${hash}`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = `${hash.slice(0, 12)}…`;
  item.append(`${label} · `, link);
  byId('history').prepend(item);
}

async function receipt(label, hash) {
  const item = { label, hash };
  history.unshift(item);
  if (history.length > 12) history.pop();
  renderTransaction(item);
  while (byId('history').children.length > 12) byId('history').lastElementChild.remove();
  save();
  note('ส่งธุรกรรมแล้ว กำลังรอผลจาก Arc');
  const result = await rpc.waitForTransactionReceipt({ hash, timeout: 45_000, pollingInterval: 1_500 });
  if (result.status !== 'success') throw new Error('ธุรกรรมถูกย้อนบนเชน ตรวจผลได้จากลิงก์ด้านล่าง');
  note(`${label} สำเร็จ`);
  return result;
}

async function write(label, actor, contractAddress, abi, functionName, args) {
  const wallet = await signer(actor);
  note('กำลังจำลองธุรกรรมก่อนส่งให้กระเป๋า');
  const { request } = await rpc.simulateContract({
    address: contractAddress, abi, functionName, args, account: wallet.account.address,
  });
  note('ตรวจรายละเอียดและยืนยันใน MetaMask');
  return receipt(label, await wallet.writeContract(request));
}

async function refresh(report = true) {
  const { owner, buyer } = roles();
  const [ownerUsdc, buyerUsdc, ownerCirBtc, buyerCirBtc, supplied, debt] = await Promise.all([
    tokenBalance(settings.usdc, owner), tokenBalance(settings.usdc, buyer),
    tokenBalance(settings.cirBtc, owner), tokenBalance(settings.cirBtc, buyer),
    read(settings.spoke, spoke, 'getUserSuppliedAssets', [reserve.collateral, owner]), debtOf(owner),
  ]);
  const data = [
    ['เจ้าของ · USDC', formatUnits(ownerUsdc, 6)],
    ['เจ้าของ · cirBTC ในกระเป๋า', formatUnits(ownerCirBtc, 8)],
    ['ผู้ซื้อ · USDC', formatUnits(buyerUsdc, 6)],
    ['ผู้ซื้อ · cirBTC ในกระเป๋า', formatUnits(buyerCirBtc, 8)],
    ['เจ้าของ · cirBTC ที่ฝากใน Aave', formatUnits(supplied, 8)],
    ['เจ้าของ · หนี้ USDC', formatUnits(debt, 6)],
  ];
  const entries = data.flatMap(([label, value]) => {
    const key = document.createElement('dt');
    const cell = document.createElement('dd');
    key.textContent = label;
    cell.textContent = value;
    return [key, cell];
  });
  byId('balances').replaceChildren(...entries);
  byId('balances').hidden = false;
  if (report) note('อัปเดตจาก Arc Mainnet แล้ว');
}

function paintQuote() {
  const label = byId('quote-summary');
  if (!signed?.quote) {
    label.textContent = 'ยังไม่มี RFQ ที่เซ็นไว้';
    return;
  }
  const { usdcIn, collateralOut, deadline } = signed.quote;
  const expiration = new Date(Number(deadline) * 1000).toLocaleString('th-TH');
  label.textContent = `RFQ ที่เซ็นแล้ว ${formatUnits(BigInt(usdcIn), 6)} USDC แลก ${formatUnits(BigInt(collateralOut), 8)} cirBTC · หมดอายุ ${expiration}`;
}

function quoteData(settlement) {
  if (!signed || signed.settlement !== settlement) throw new Error('เซ็น RFQ สำหรับสัญญานี้ก่อน');
  const { owner, buyer } = roles();
  const { quote } = signed;
  if (quote.owner !== owner || quote.buyer !== buyer ||
      BigInt(quote.usdcIn) !== amount('quotePrice', 6) || BigInt(quote.collateralOut) !== amount('quoteSize', 8)) {
    throw new Error('เงื่อนไขบนหน้าจอเปลี่ยน กรุณาเซ็น RFQ ใหม่');
  }
  const message = {
    ...quote, usdcIn: BigInt(quote.usdcIn), collateralOut: BigInt(quote.collateralOut),
    nonce: BigInt(quote.nonce), deadline: BigInt(quote.deadline),
  };
  const limits = { minUsdcIn: message.usdcIn, minDebtReduction: amount('minDebt', 6, true), maxCollateralOut: message.collateralOut };
  return [message, limits, signed.signature];
}

async function deploy() {
  const wallet = await signer(address('owner'));
  if (byId('settlement').value.trim()) throw new Error('มีที่อยู่สัญญาในฟอร์มแล้ว ล้างช่องก่อนหากต้องการ deploy ใหม่');
  note('ตรวจค่า gas และยืนยันการ deploy ใน MetaMask');
  const hash = await wallet.deployContract({ abi: contract.abi, bytecode: contract.bytecode, args: settlementArgs });
  const result = await receipt('Deploy ArcRfqClose', hash);
  if (!result.contractAddress) throw new Error('ไม่พบที่อยู่สัญญาใน receipt');
  byId('settlement').value = getAddress(result.contractAddress);
  save();
}

async function signQuote() {
  const { owner, buyer } = roles();
  const wallet = await signer(buyer);
  const settlement = await verifySettlement();
  const usdcIn = amount('quotePrice', 6);
  const collateralOut = amount('quoteSize', 8);
  const ttl = Number(byId('ttl').value);
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 1440) throw new Error('อายุราคา RFQ ต้องอยู่ในช่วง 1–1,440 นาที');
  const [block, debt, balance, allowance] = await Promise.all([
    rpc.getBlock(), debtOf(owner), tokenBalance(settings.usdc, buyer),
    read(settings.usdc, erc20, 'allowance', [buyer, settlement]),
  ]);
  if (debt === 0n || debt > usdcIn) throw new Error('ต้องมีหนี้ USDC ที่ราคา RFQ ครอบคลุมก่อนเซ็น');
  if (balance < usdcIn || allowance < usdcIn) throw new Error('USDC หรือวงเงินอนุมัติของผู้ซื้อไม่พอ');
  const nonce = hexToBigInt(toHex(crypto.getRandomValues(new Uint8Array(32))));
  const quote = { buyer, owner, collateralRecipient: buyer, usdcIn, collateralOut, nonce, deadline: block.timestamp + BigInt(ttl * 60) };
  const typed = { domain: { name: 'Arc RFQ Close', version: '1', chainId: chain.id, verifyingContract: settlement },
    primaryType: 'Quote', types: quoteTypes, message: quote };
  const digest = await read(settlement, contract.abi, 'quoteDigest', [quote]);
  if (digest !== hashTypedData(typed)) throw new Error('ข้อความ EIP-712 ไม่ตรงกับสัญญา');
  note('ตรวจยอด USDC, cirBTC และวันหมดอายุใน MetaMask ก่อนเซ็น');
  const signature = await wallet.signTypedData(typed);
  signed = { settlement, signature, quote: Object.fromEntries(Object.entries(quote).map(([key, value]) => [key, String(value)])) };
  save();
  paintQuote();
  note('บันทึก RFQ ที่เซ็นไว้ในเบราว์เซอร์แล้ว');
}

async function preview() {
  const settlement = await verifySettlement();
  const args = quoteData(settlement);
  const owner = args[0].owner;
  await rpc.simulateContract({ address: settlement, abi: contract.abi, functionName: 'close', args, account: owner });
  const debt = await debtOf(owner);
  note(`จำลองผ่าน · หนี้ที่อ่านล่าสุด ${formatUnits(debt, 6)} USDC · ผู้ซื้อจ่าย ${formatUnits(args[0].usdcIn, 6)} USDC`);
}

async function executeClose() {
  const settlement = await verifySettlement();
  const args = quoteData(settlement);
  await write('ปิดหนี้', args[0].owner, settlement, contract.abi, 'close', args);
  signed = undefined;
  save();
  paintQuote();
  await refresh(false).catch(() => note('ปิดหนี้สำเร็จ · RPC ยังอ่านยอดหลังธุรกรรมไม่ได้'));
}

async function cancel() {
  if (!signed) throw new Error('ยังไม่มี RFQ ที่บันทึกไว้');
  const settlement = await verifySettlement();
  if (signed.settlement !== settlement) throw new Error('กรอกที่อยู่สัญญาของ RFQ ที่ต้องการยกเลิก');
  await write('ยกเลิก RFQ', getAddress(signed.quote.buyer), settlement, contract.abi, 'cancelNonce', [BigInt(signed.quote.nonce)]);
  signed = undefined;
  save();
  paintQuote();
}

async function useAccount(role) {
  byId(role).value = await activeAddress();
  save();
  note('บันทึกที่อยู่แล้ว');
}

function on(id, action) {
  byId(id).addEventListener('click', async () => {
    const buttons = [...document.querySelectorAll('button, input')];
    buttons.forEach((button) => { button.disabled = true; });
    note('กำลังตรวจข้อมูล');
    try { await action(); }
    catch (error) { note(error.shortMessage || error.message || 'ทำรายการไม่สำเร็จ', true); }
    finally { buttons.forEach((button) => { button.disabled = false; }); }
  });
}

on('connect', connect);
on('use-owner', () => useAccount('owner'));
on('use-buyer', () => useAccount('buyer'));
on('refresh', () => refresh());
on('deploy', deploy);
on('approve-collateral', () => write('อนุมัติ cirBTC', address('owner'), settings.cirBtc, erc20, 'approve', [settings.spoke, amount('depositAmount', 8)]));
on('supply', () => write('ฝากหลักประกัน', address('owner'), settings.spoke, spoke, 'supply', [reserve.collateral, amount('depositAmount', 8), address('owner')]));
on('enable-collateral', () => write('เปิดใช้หลักประกัน', address('owner'), settings.spoke, spoke, 'setUsingAsCollateral', [reserve.collateral, true, address('owner')]));
on('borrow', () => write('กู้ USDC', address('owner'), settings.spoke, spoke, 'borrow', [reserve.debt, amount('borrowAmount', 6), address('owner')]));
on('enable-giver', () => write('เปิด Giver', address('owner'), settings.spoke, spoke, 'setUserPositionManager', [settings.giver, true]));
on('enable-taker', () => write('เปิด Taker', address('owner'), settings.spoke, spoke, 'setUserPositionManager', [settings.taker, true]));
on('approve-withdraw', async () => write('อนุมัติถอน cirBTC', address('owner'), settings.taker, taker, 'approveWithdraw', [settings.spoke, reserve.collateral, await verifySettlement(), amount('quoteSize', 8)]));
on('approve-usdc', async () => write('อนุมัติ USDC', address('buyer'), settings.usdc, erc20, 'approve', [await verifySettlement(), amount('quotePrice', 6)]));
on('sign', signQuote);
on('preview', preview);
on('close', executeClose);
on('cancel', cancel);
[...history].reverse().forEach(renderTransaction);
paintQuote();
note('พร้อมใช้งาน · เชื่อมกระเป๋าหรือกรอกที่อยู่เพื่อตรวจยอด');
