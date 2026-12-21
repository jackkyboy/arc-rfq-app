import { getAddress, isAddress, isHex } from 'viem';
import type { Address, Hex } from 'viem';
import { MARKET } from './chain.ts';

const endpoint = 'https://api.v4.aave.com/graphql';
const maxPages = 150;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Page<T> = { items: T[]; pageInfo: { next: string | null } };
type IndexedAmount = { amount: { onChainValue: string }; token: { address: Address } };
type IndexedRow = {
  __typename: string; id: string; timestamp: string; txHash: Hex; user: Address;
  borrowed?: IndexedAmount; repaid?: IndexedAmount; withdrawn?: IndexedAmount; debt?: IndexedAmount;
};
export type IndexedActivity = {
  kind: 'Borrow' | 'Repay' | 'Withdraw' | 'Liquidation'; owner: Address; timestamp: bigint; hash: Hex; amount: bigint;
};

const activityQuery = `query MainSpokeActivities($request: ActivitiesRequest!) {
  activities(request: $request) {
    items {
      __typename
      ... on BorrowActivity { id timestamp txHash user borrowed { amount { onChainValue } token { address } } }
      ... on RepayActivity { id timestamp txHash user repaid { amount { onChainValue } token { address } } }
      ... on WithdrawActivity { id timestamp txHash user withdrawn { amount { onChainValue } token { address } } }
      ... on LiquidatedActivity { id timestamp txHash user debt { amount { onChainValue } token { address } } }
    }
    pageInfo { next }
  }
}`;
const holderQuery = `query CurrentUSDCBorrowers($request: PaginatedReserveHoldersRequest!) {
  reserveHolders(request: $request) { items { address } pageInfo { next } }
}`;

async function graph<T>(query: string, request: object): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables: { request } }),
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error(`Aave index HTTP ${response.status}`);
      const envelope = await response.json() as { data?: T; errors?: { message: string }[] };
      if (!envelope.data || envelope.errors?.length) throw new Error(envelope.errors?.[0]?.message ?? 'Aave index missing data');
      return envelope.data;
    } catch (error) {
      if (attempt === 2) throw error;
      await wait(800 * (attempt + 1));
    }
  }
}

export async function indexedBorrowers() {
  const owners = new Set<Address>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let error: string | null = null;
  let page = 0;
  for (; page < maxPages; page++) {
    try {
      const result: { reserveHolders: Page<{ address: Address }> } = await graph(holderQuery, {
        reserve: { reserveInput: { chainId: MARKET.chainId, spoke: MARKET.spoke, onChainId: String(MARKET.debtReserve) } },
        filter: 'BORROWED', orderBy: { amount: 'DESC' }, pageSize: 'FIFTY', cursor,
      });
      for (const item of result.reserveHolders.items) owners.add(getAddress(item.address));
      cursor = result.reserveHolders.pageInfo.next;
      if (!cursor) return { owners: [...owners], pages: page + 1, complete: true, error: null };
      if (cursors.has(cursor)) throw new Error('Aave holder cursor repeated');
      cursors.add(cursor);
    } catch (cause) { error = (cause as Error).message; break; }
  }
  return { owners: [...owners], pages: page, complete: false, error: error ?? 'Aave holder page limit reached' };
}

export async function indexedHistory(start: bigint, end: bigint, liquidationsOnly = false) {
  const records: IndexedActivity[] = [];
  const cursors = new Set<string>();
  const ids = new Set<string>();
  let cursor: string | null = null;
  let last: bigint | null = null;
  let newest: bigint | null = null;
  let error: string | null = null;
  let page = 0;
  for (; page < maxPages; page++) {
    try {
      const result: { activities: Page<IndexedRow> } = await graph(activityQuery, {
        query: { spoke: { chainId: MARKET.chainId, address: MARKET.spoke } },
        types: liquidationsOnly ? ['LIQUIDATED'] : ['BORROW', 'REPAY', 'WITHDRAW'], pageSize: 'FIFTY', cursor,
      });
      let reachedStart = false;
      for (const row of result.activities.items) {
        const seconds = Date.parse(row.timestamp) / 1000;
        if (!Number.isFinite(seconds)) throw new Error('Aave index returned an invalid activity timestamp');
        const timestamp = BigInt(Math.floor(seconds));
        newest ??= timestamp;
        if (last !== null && timestamp > last) throw new Error('Aave activity ordering changed');
        last = timestamp;
        if (timestamp < start) {
          reachedStart = true;
          break;
        }
        if (timestamp > end || ids.has(row.id)) continue;
        const asset = row.repaid ?? row.borrowed ?? row.withdrawn ?? row.debt;
        if (!asset) throw new Error('Unexpected Aave activity payload');
        const kind = row.repaid ? 'Repay' : row.borrowed ? 'Borrow' : row.withdrawn ? 'Withdraw' : 'Liquidation';
        if (asset.token.address.toLowerCase() !== (kind === 'Withdraw' ? MARKET.cirbtc : MARKET.usdc).toLowerCase()) continue;
        if (!isAddress(row.user) || !isHex(row.txHash) || row.txHash.length !== 66 ||
            !/^\d+$/.test(asset.amount.onChainValue)) throw new Error('Unexpected Aave index address, hash or amount');
        ids.add(row.id);
        records.push({ kind, owner: getAddress(row.user), timestamp, hash: row.txHash, amount: BigInt(asset.amount.onChainValue) });
      }
      cursor = result.activities.pageInfo.next;
      if (reachedStart || !cursor) return { records, pages: page + 1, complete: true, newest, oldest: last, error: null };
      if (cursors.has(cursor)) throw new Error('Aave activity cursor repeated');
      cursors.add(cursor);
    } catch (cause) { error = (cause as Error).message; break; }
  }
  return { records, pages: page, complete: false, newest, oldest: last, error: error ?? 'Aave activity page limit reached' };
}
