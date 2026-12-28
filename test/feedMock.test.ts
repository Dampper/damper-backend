import { Asset, Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveFeedMockConfig } from '../src/cli/feedMockConfig.js';
import { USDC_CLASSIC } from '../src/config.js';
import { TESTNET_XLM, mirrorPrice, mirroredPrice, parseSep40Asset, toFeedUnits, type FeedClient } from '../src/feedMock.js';
import { fetchOrderBook } from '../src/market.js';

const feed = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const [A, B, C] = [feed(1), feed(2), feed(3)];
const book = (bid?: number, ask?: number) => ({
  bids: bid === undefined ? [] : [{ price: bid, amount: 1 }],
  asks: ask === undefined ? [] : [{ price: ask, amount: 1 }],
});

afterEach(() => vi.unstubAllGlobals());

describe('mirroredPrice', () => {
  it('is the mid of the book Horizon returns', async () => {
    const fetched = vi.fn(async (_url: string) =>
      Response.json({ asks: [{ price: '0.1180000', amount: '10' }], bids: [{ price: '0.1160000', amount: '10' }] }),
    );
    vi.stubGlobal('fetch', fetched);
    const b = await fetchOrderBook('https://horizon.test', { code: 'XLM', issuer: undefined }, USDC_CLASSIC);
    expect(mirroredPrice(b)).toBeCloseTo(0.117, 10);
    expect(fetched.mock.calls[0]![0]).toContain('selling_asset_type=native');
  });

  it('refuses a book with an empty side', () => {
    expect(() => mirroredPrice(book(0.1))).toThrow(/empty side/);
    expect(() => mirroredPrice(book(undefined, 0.1))).toThrow(/empty side/);
  });

  it('refuses a spread too wide to have a meaningful mid', () => {
    expect(() => mirroredPrice(book(0.1, 0.2))).toThrow(/spread/);
  });
});

describe('toFeedUnits', () => {
  it('scales to the feed decimals without float error', () => {
    expect(toFeedUnits(0.117, 7)).toBe(1_170_000n);
    expect(toFeedUnits(0.5, 14)).toBe(50_000_000_000_000n);
    expect(toFeedUnits(3, 0)).toBe(3n);
    expect(toFeedUnits(0.5, 24)).toBe(5n * 10n ** 23n);
  });

  it('refuses a price that rounds to zero', () => {
    expect(() => toFeedUnits(0.00000001, 7)).toThrow(/zero/);
  });
});

function fakeClient(over: Partial<FeedClient> = {}) {
  const setPrice = vi.fn(async (_feed: string, _asset: unknown, _price: bigint) => ({ hash: 'h', ledger: 9 }));
  return { client: { passphrase: async () => Networks.TESTNET as string, decimals: async () => 7, setPrice, ...over }, setPrice };
}

describe('mirrorPrice', () => {
  it('sends nothing on a dry run', async () => {
    const { client, setPrice } = fakeClient();
    const r = await mirrorPrice(client, [A, B], TESTNET_XLM, 0.117, false);
    expect(r).toEqual([{ feed: A, price: 1_170_000n, tx: undefined }, { feed: B, price: 1_170_000n, tx: undefined }]);
    expect(setPrice).not.toHaveBeenCalled();
  });

  it('sets every feed, each in its own decimals', async () => {
    const { client, setPrice } = fakeClient({ decimals: async (f) => (f === A ? 7 : 14) });
    await mirrorPrice(client, [A, B], TESTNET_XLM, 0.5, true);
    expect(setPrice.mock.calls).toEqual([[A, TESTNET_XLM, 5_000_000n], [B, TESTNET_XLM, 50_000_000_000_000n]]);
  });

  it('carries on past a feed that fails and reports it', async () => {
    const { client } = fakeClient({
      setPrice: async (f) => {
        if (f === B) throw new Error('boom');
        return { hash: 'h', ledger: 9 };
      },
    });
    const r = await mirrorPrice(client, [A, B, C], TESTNET_XLM, 0.117, true);
    expect(r.map((x) => x.error ?? 'ok')).toEqual(['ok', 'boom', 'ok']);
  });

  it('refuses an endpoint that serves mainnet, before touching a feed', async () => {
    const { client, setPrice } = fakeClient({ passphrase: async () => Networks.PUBLIC });
    await expect(mirrorPrice(client, [A], TESTNET_XLM, 0.117, true)).rejects.toThrow(/refusing/);
    expect(setPrice).not.toHaveBeenCalled();
  });
});

describe('resolveFeedMockConfig', () => {
  it('refuses mainnet from the flag or the environment', () => {
    expect(() => resolveFeedMockConfig(['--feed', A, '--network', 'mainnet'], {})).toThrow(/testnet/);
    expect(() => resolveFeedMockConfig(['--feed', A], { DAMPER_NETWORK: 'mainnet' })).toThrow(/testnet/);
  });

  it('reads feeds and the asset from the environment, and lets flags win', () => {
    const env = { DAMPER_MOCK_FEEDS: `${A}, ${B},${A}`, DAMPER_MOCK_ASSET: 'Other:XLM' };
    expect(resolveFeedMockConfig([], env)).toMatchObject({ feeds: [A, B], asset: ['Other', 'XLM'], submit: false });
    expect(resolveFeedMockConfig(['--feed', C, '--asset', `Stellar:${A}`, '--submit'], env)).toMatchObject({
      feeds: [C],
      asset: ['Stellar', A],
      submit: true,
    });
  });

  it('defaults to native XLM on testnet', () => {
    expect(resolveFeedMockConfig(['--feed', A], {}).asset).toEqual(['Stellar', Asset.native().contractId(Networks.TESTNET)]);
  });

  it('needs a feed, and rejects ids that are not contracts', () => {
    expect(() => resolveFeedMockConfig([], {})).toThrow(/--feed/);
    expect(() => resolveFeedMockConfig(['--feed', 'CNOPE'], {})).toThrow(/not a contract id/);
    expect(() => resolveFeedMockConfig(['--feed', Keypair.random().publicKey()], {})).toThrow(/not a contract id/);
    expect(() => parseSep40Asset('XLM')).toThrow(/an asset must be/);
  });
});
