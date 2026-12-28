# 0011. Mirror a real price into the testnet demo's mock feeds

Status: accepted, 2026-12-28

## Context

The testnet demo oracle reads three mock feeds (`contracts/mock-feed` in damper-contracts), each set by an admin calling `set_price` by hand. They were set once, on 24 November, and never again. The oracle's `max_age` is one hour, so every feed has read as stale since then, `lastprice` has returned nothing, and the keeper and the dashboard's status page have shown a critical `no-quote` alert for over a month (#27). Anyone evaluating the project from the live dashboard sees a broken oracle, not the one built and tested.

A testnet feed holding a real price is not a security property of anything — the mock feed's whole point is that its admin can set it to whatever they want. It only has to look, to a reader of the dashboard, like a live price a real upstream feed would report.

## Decision

`npm run feed-mock` reads the mid of the XLM/USDC order book on the **mainnet** Stellar DEX (the real market, since testnet SDEX has no depth) and calls `set_price` on each configured feed with it. It:

- previews by default, and only sends with `--submit`;
- refuses to run against anything but testnet, checked both from `--network`/`DAMPER_NETWORK` and from the RPC endpoint's own reported passphrase, so pointing it at the wrong endpoint by mistake is caught even if the network flag is right;
- refuses a book with an empty side or a spread wider than 5%, rather than publish a meaningless mid;
- keeps going if one feed's transaction fails, since the oracle only needs a quorum of its sources, not all of them.

`keeper.yml` runs it with `--submit` right before each keeper pass, gated on `vars.DAMPER_MOCK_FEEDS` being set (so a real deployment, which has none, does nothing here) and on its own `continue-on-error`, so a failed refresh does not stop the keeper pass that follows it from running and alerting on whatever state the oracle is actually in.

## Consequences

- The demo needs its own admin key as a new GitHub Actions secret, `DAMPER_FEED_ADMIN_SECRET`, distinct from the keeper's.
- All three feeds get the same number, so the demo shows one oracle quoting a price, not three independent sources agreeing on one — already true before this change, just now less visible since the dashboard has a price to show at all.
- GitHub Actions' schedule runs every 5 to 8 hours in practice rather than every 5 minutes (ADR 0008), so the feeds can still be up to that old between refreshes; still well inside the one-hour `max_age` of a fresh run, not of the gap between them.
