/**
 * Set the testnet demo's mock feeds to XLM's current price on the mainnet Stellar DEX.
 * Usage: npm run feed-mock -- --feed C... [--feed C...] [--asset Stellar:C...|Other:XLM] [--submit]
 */
import { Keypair } from '@stellar/stellar-sdk';
import { MAINNET, TESTNET, USDC_CLASSIC } from '../config.js';
import { mirrorPrice, mirroredPrice, type FeedClient } from '../feedMock.js';
import { submitSetPrice } from '../keeper/chain.js';
import { fetchOrderBook } from '../market.js';
import { ViewClient } from '../rpc.js';
import { withRetry } from '../scan.js';
import { resolveFeedMockConfig } from './feedMockConfig.js';

async function main() {
  const config = resolveFeedMockConfig(process.argv.slice(2), process.env);

  // Like the keeper's, the secret comes from the environment only and is never printed.
  let signer: Keypair | undefined;
  if (config.submit) {
    const secret = process.env.DAMPER_FEED_ADMIN_SECRET;
    if (!secret) throw new Error('--submit needs DAMPER_FEED_ADMIN_SECRET in the environment');
    try {
      signer = Keypair.fromSecret(secret);
    } catch {
      throw new Error('DAMPER_FEED_ADMIN_SECRET is not a valid secret key');
    }
    console.log(`feed admin ${signer.publicKey()} on testnet`);
  } else {
    console.log('dry run: nothing is sent (pass --submit with DAMPER_FEED_ADMIN_SECRET to publish)');
  }

  const horizon = config.marketHorizon ?? MAINNET.horizon;
  const price = mirroredPrice(await withRetry(() => fetchOrderBook(horizon, { code: 'XLM', issuer: undefined }, USDC_CLASSIC)));
  console.log(`XLM/USDC mid on the Stellar DEX: ${price.toFixed(7)}`);

  const view = new ViewClient(config.rpc ? { ...TESTNET, rpc: config.rpc } : TESTNET);
  const client: FeedClient = {
    passphrase: async () => (await withRetry(() => view.server.getNetwork())).passphrase,
    decimals: (feed) => withRetry(() => view.call<number>(feed, 'decimals')),
    setPrice: (feed, asset, units) => submitSetPrice(view, signer!, feed, asset, units),
  };
  const results = await mirrorPrice(client, config.feeds, config.asset, price, config.submit);
  for (const r of results) {
    if (r.error) console.log(`${r.feed} ERROR ${r.error}`);
    else if (r.tx) console.log(`${r.feed} set to ${r.price} tx ${r.tx.hash} ledger ${r.tx.ledger}`);
    else console.log(`${r.feed} would be set to ${r.price}`);
  }
  if (results.some((r) => r.error)) process.exitCode = 1;
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
