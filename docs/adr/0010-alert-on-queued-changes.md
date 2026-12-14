# 0010. Alert on every change queued behind the oracle's delay

Status: accepted, 2026-12-14

## Context

The guarded oracle now makes every change that would loosen an asset's protection wait out a delay, 24 hours by default ([contracts ADR 0008](https://github.com/Dampper/damper-contracts/blob/main/docs/adr/0008-admin-transfer-and-delayed-loosening.md)). That covers replacing sources, loosening a policy or gate, re-seeding an anchor, and shortening the delay. Each one is announced in a `change_queued` event with its exact value. The delay only helps if someone notices during it. A pool's operators are not going to read contract events. The keeper already reads the oracle every pass and already has a channel to a person.

## Decision

Every pass, the keeper reads the delay, any proposed admin transfer, and the queued change of each kind for each asset (`delay`, `pending_admin`, `pending_change`). It raises:

| Code | Severity | When |
| --- | --- | --- |
| `sources-queued`, `policy-queued`, `gate-queued`, `reseed-queued` | critical | a change of that kind is queued for the asset |
| `delay-queued` | critical | a shorter delay is queued (oracle-wide) |
| `admin-proposed` | critical | an admin transfer is waiting for the new address to accept (oracle-wide) |
| `no-delay` | warn | the delay is 0, so nothing is ever announced (oracle-wide) |

Each message says what would change against what is in force now, listing only the fields that differ. It gives the exact time the change can be applied (or that it already can), and what to do if nobody on the team queued it. Prices are printed exactly, not rounded to dollars: a re-seed from 1.06 to 1.20 must not read "$1 → $1".

Everything is critical because only loosening changes are ever queued: tightening applies at once and never appears here. An operator who queued the change themselves gets the alert as confirmation. One who did not has a day to act.

Oracle-wide alerts go to the webhook under the asset name `oracle`. Per-asset ones ride with that asset's other alerts, so they also appear on the dashboard's status page through the existing status report, with no change to its format.

An oracle deployed before the delay existed has none of these functions. The host answers a call to a missing export with `Error(WasmVm, MissingValue)`. The keeper treats that, and only that, as "this oracle has no queue". Any other failure of these reads fails the pass, like every other read ([0005](0005-alert-delivery.md)): a transient error must not hide a queued change.

## Consequences

- Five more simulated reads per asset per pass on an oracle that has a queue: the delay, the pending admin, and one `pending_change` for each of the four per-asset kinds. The delay is read once per pass, not per asset.
- The live testnet demo oracle predates the delay, so it shows none of this until it is redeployed. The behaviour was checked end to end against a throwaway testnet oracle built from the current contract: a loosened policy and a re-seed were queued, an admin transfer proposed, and a dry-run pass raised `policy-queued`, `reseed-queued` and `admin-proposed` with the values and times above.
