/**
 * Mirrors a real market price into the testnet demo's mock feeds (`contracts/mock-feed` in
 * damper-contracts). Testnet tooling: the feeds say whatever their admin says, so nothing
 * here may ever run against mainnet.
 */
import { Address, Asset, Networks } from '@stellar/stellar-sdk';
import { midPrice, type OrderBook } from './market.js';
import type { Sep40Asset } from './rpc.js';

/** A mid price from a book wider than this says little about where XLM actually trades. */
export const MAX_SPREAD = 0.05;

/**
 * The book's mid, or an error. `midPrice` falls back to one side when the other is empty;
 * that is fine for a depth estimate but not for a price that will be published.
 */
export function mirroredPrice(book: OrderBook): number {
  const ask = book.asks[0]?.price;
  const bid = book.bids[0]?.price;
  if (ask === undefined || bid === undefined) throw new Error('the order book has an empty side, so it has no mid price');
  const mid = midPrice(book)!;
  if (!Number.isFinite(mid) || !(mid > 0)) throw new Error(`the order book's mid price is not usable: ${mid}`);
  const spread = (ask - bid) / mid;
  if (spread > MAX_SPREAD) {
    throw new Error(`the order book's spread is ${(spread * 100).toFixed(1)}%, above the ${MAX_SPREAD * 100}% limit`);
  }
  return mid;
}

/** `price` in a feed's fixed-point units. Refuses a price that would round to zero. */
export function toFeedUnits(price: number, decimals: number): bigint {
  // Through toFixed's decimal string: price * 10 ** decimals loses digits past 2^53.
  const [whole, frac = ''] = price.toFixed(Math.min(decimals, 20)).split('.');
  const units = BigInt(whole! + frac.padEnd(decimals, '0'));
  if (units <= 0n) throw new Error(`${price} is zero at ${decimals} decimals`);
  return units;
}

/** `Stellar:C...` or `Other:XLM`, as the keeper's reports print assets. */
export function parseSep40Asset(spec: string): Sep40Asset {
  const at = spec.indexOf(':');
  const kind = spec.slice(0, at);
  const value = spec.slice(at + 1);
  if (kind === 'Stellar') {
    parseContractId(value);
    return ['Stellar', value];
  }
  if (kind === 'Other' && /^[A-Za-z0-9_]{1,32}$/.test(value)) return ['Other', value];
  throw new Error(`an asset must be Stellar:<contract id> or Other:<symbol>, got ${JSON.stringify(spec)}`);
}

export function parseContractId(id: string): string {
  if (!id.startsWith('C')) throw new Error(`not a contract id: ${JSON.stringify(id)}`);
  try {
    return Address.fromString(id).toString();
  } catch {
    throw new Error(`not a contract id: ${JSON.stringify(id)}`);
  }
}

/** Native XLM's contract on testnet: what the demo oracle prices. */
export const TESTNET_XLM: Sep40Asset = ['Stellar', Asset.native().contractId(Networks.TESTNET)];

export interface FeedClient {
  /** The passphrase the RPC endpoint itself reports. */
  passphrase(): Promise<string>;
  decimals(feed: string): Promise<number>;
  setPrice(feed: string, asset: Sep40Asset, price: bigint): Promise<{ hash: string; ledger: number | undefined }>;
}

export interface FeedResult {
  feed: string;
  price?: bigint;
  tx?: { hash: string; ledger: number | undefined };
  error?: string;
}

/**
 * Publish `price` to every feed. One feed failing does not stop the others: the oracle needs
 * a quorum of them, not all. The network is checked by asking the endpoint, so an `--rpc`
 * pointing somewhere else is refused whatever `--network` says.
 */
export async function mirrorPrice(
  client: FeedClient,
  feeds: string[],
  asset: Sep40Asset,
  price: number,
  submit: boolean,
): Promise<FeedResult[]> {
  const passphrase = await client.passphrase();
  if (passphrase !== Networks.TESTNET) throw new Error(`refusing to run: the RPC endpoint serves ${JSON.stringify(passphrase)}, not testnet`);
  const results: FeedResult[] = [];
  // One at a time: every transaction uses the admin account's next sequence number.
  for (const feed of feeds) {
    try {
      const units = toFeedUnits(price, await client.decimals(feed));
      const tx = submit ? await client.setPrice(feed, asset, units) : undefined;
      results.push({ feed, price: units, tx });
    } catch (e) {
      results.push({ feed, error: (e as Error).message });
    }
  }
  return results;
}
