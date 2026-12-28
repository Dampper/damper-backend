/** `feed-mock`'s flags and environment, with the keeper's precedence: flag, variable, default. */
import { parseArgs } from 'node:util';
import { TESTNET_XLM, parseContractId, parseSep40Asset } from '../feedMock.js';
import type { Sep40Asset } from '../rpc.js';
import type { Env } from './keeperConfig.js';

export interface FeedMockConfig {
  feeds: string[];
  asset: Sep40Asset;
  rpc: string | undefined;
  marketHorizon: string | undefined;
  submit: boolean;
}

export function resolveFeedMockConfig(argv: string[], env: Env): FeedMockConfig {
  const { values: flags } = parseArgs({
    args: argv,
    options: {
      feed: { type: 'string', multiple: true },
      asset: { type: 'string' },
      network: { type: 'string' },
      rpc: { type: 'string' },
      'market-horizon': { type: 'string' },
      submit: { type: 'boolean', default: false },
    },
  });
  // Unlike the keeper there is no mainnet default to fall back to, so an unset network is
  // testnet, and anything else that was asked for is refused rather than ignored.
  const network = flags.network ?? (env.DAMPER_NETWORK || 'testnet');
  if (network !== 'testnet') throw new Error(`feed-mock only runs on testnet, not ${JSON.stringify(network)}`);

  const listed = flags.feed ?? (env.DAMPER_MOCK_FEEDS ?? '').split(',');
  const feeds = [...new Set(listed.map((f) => f.trim()).filter(Boolean))].map(parseContractId);
  if (feeds.length === 0) throw new Error('--feed <contract id> (repeatable), or DAMPER_MOCK_FEEDS, is required');

  const asset = flags.asset ?? (env.DAMPER_MOCK_ASSET || undefined);
  return {
    feeds,
    asset: asset ? parseSep40Asset(asset) : TESTNET_XLM,
    rpc: flags.rpc,
    marketHorizon: flags['market-horizon'] ?? (env.DAMPER_MARKET_HORIZON || undefined),
    submit: flags.submit,
  };
}
