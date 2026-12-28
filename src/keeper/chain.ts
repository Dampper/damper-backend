import {
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { sep40Other, sep40Stellar, ViewError, type Sep40Asset, type ViewClient } from '../rpc.js';
import { withRetry } from '../scan.js';
import type { Control, QueuedChange } from './control.js';
import type { AssetState } from './decide.js';

function assetScVal(a: Sep40Asset): xdr.ScVal {
  return a[0] === 'Stellar' ? sep40Stellar(a[1]) : sep40Other(a[1]);
}

export const assetKey = (a: Sep40Asset) => `${a[0]}:${a[1]}`;

interface RawPolicy {
  up_bps_per_hour: number;
  down_bps_per_hour: number;
  window_secs: bigint;
}
interface RawAnchor {
  price: bigint;
  timestamp: bigint;
}
interface RawPrice {
  price: bigint;
  timestamp: bigint;
}
interface RawGate {
  tight_up_bps_per_hour: number;
  tight_down_bps_per_hour: number;
  min_cost_ratio_bps: number;
  max_evidence_age: bigint;
}
interface RawEvidence {
  up_cost: bigint;
  up_exposure: bigint;
  down_cost: bigint;
  down_exposure: bigint;
  timestamp: bigint;
}

/** How the host answers a call to a function the contract does not export. */
export const isMissingFunction = (e: unknown) =>
  e instanceof ViewError && /Error\(WasmVm, MissingValue\)/.test(e.message);

type QueuedKind = Exclude<QueuedChange['kind'], 'delay'>;
const CHANGE_VARIANT: Record<QueuedKind, string> = {
  sources: 'Sources',
  policy: 'Policy',
  gate: 'Gate',
  anchor: 'Anchor',
};

/** `Change` as the contract encodes it: a vector of the variant's name and its asset, if any. */
function changeScVal(variant: string, asset?: Sep40Asset): xdr.ScVal {
  const parts: xdr.ScVal[] = [xdr.ScVal.scvSymbol(variant)];
  if (asset) parts.push(assetScVal(asset));
  return xdr.ScVal.scvVec(parts);
}

/** `pending_change`'s answer, as `scValToNative` decodes it. */
export interface RawPending {
  eta: bigint;
  value: [string, unknown];
}

/** Turn a decoded `Pending` into a `QueuedChange`. Throws on a shape the keeper does not know. */
export function fromRaw(raw: RawPending): QueuedChange {
  const eta = Number(raw.eta);
  const [variant, v] = raw.value;
  switch (variant) {
    case 'Sources':
      return {
        kind: 'sources',
        eta,
        feeds: (v as [string, Sep40Asset][]).map(([oracle, asset]) => ({ oracle, asset: assetKey(asset) })),
      };
    case 'Policy': {
      const p = v as RawPolicy;
      return { kind: 'policy', eta, policy: { upBpsPerHour: p.up_bps_per_hour, downBpsPerHour: p.down_bps_per_hour, windowSecs: Number(p.window_secs) } };
    }
    case 'Gate': {
      const g = v as RawGate;
      return {
        kind: 'gate',
        eta,
        gate: {
          tightUpBpsPerHour: g.tight_up_bps_per_hour,
          tightDownBpsPerHour: g.tight_down_bps_per_hour,
          minCostRatioBps: g.min_cost_ratio_bps,
          maxEvidenceAge: Number(g.max_evidence_age),
        },
      };
    }
    case 'Anchor':
      return { kind: 'anchor', eta, price: v as bigint };
    case 'Delay':
      return { kind: 'delay', eta, secs: Number(v as bigint) };
    default:
      throw new Error(`unknown queued change ${String(variant)}`);
  }
}

/**
 * The delay, any queued change to it, and any admin transfer in progress. An oracle deployed
 * before the delay existed has none of these functions: that, and only that, reads as
 * unsupported. Any other failure fails the pass, like every other read.
 */
export async function readControl(view: ViewClient, oracle: string): Promise<Control> {
  let delay: bigint;
  try {
    delay = await withRetry(() => view.call<bigint>(oracle, 'delay'));
  } catch (e) {
    if (isMissingFunction(e)) return { supported: false };
    throw e;
  }
  const [pendingAdmin, queuedDelay] = await Promise.all([
    withRetry(() => view.call<string | null>(oracle, 'pending_admin')),
    withRetry(() => view.call<RawPending | null>(oracle, 'pending_change', [changeScVal('Delay')])),
  ]);
  return {
    supported: true,
    delaySecs: Number(delay),
    pendingAdmin: pendingAdmin ?? undefined,
    queuedDelay: queuedDelay ? (fromRaw(queuedDelay) as Extract<QueuedChange, { kind: 'delay' }>) : undefined,
  };
}

/** Everything the keeper needs to know about every asset the oracle serves. */
export async function readOracle(view: ViewClient, oracle: string) {
  const assets = await withRetry(() => view.call<Sep40Asset[]>(oracle, 'assets'));
  const keeper = await withRetry(() => view.call<string>(oracle, 'keeper'));
  const decimals = await withRetry(() => view.call<number>(oracle, 'decimals'));
  const control = await readControl(view, oracle);
  const states: { key: string; asset: Sep40Asset; state: AssetState }[] = [];
  for (const asset of assets) {
    const arg = [assetScVal(asset)];
    // A read that fails must fail the pass. Swallowing the error would make a gated asset look
    // ungated and silently drop its alerts. Transport errors are retried; a contract error is not.
    const read = <T>(method: string) => withRetry(() => view.call<T | null>(oracle, method, arg));
    const [policy, effectivePolicy, anchor, raw, quote, gate, evidence] = await Promise.all([
      read<RawPolicy>('policy'),
      read<RawPolicy>('effective_policy'),
      read<RawAnchor>('anchor'),
      read<RawPrice>('raw_price'),
      read<RawPrice>('lastprice'),
      read<RawGate>('gate'),
      read<RawEvidence>('evidence'),
    ]);
    const queued: QueuedChange[] = [];
    if (control.supported) {
      const kinds = Object.keys(CHANGE_VARIANT) as QueuedKind[];
      const raws = await Promise.all(
        kinds.map((k) =>
          withRetry(() => view.call<RawPending | null>(oracle, 'pending_change', [changeScVal(CHANGE_VARIANT[k], asset)])),
        ),
      );
      for (const r of raws) if (r) queued.push(fromRaw(r));
    }
    states.push({
      key: assetKey(asset),
      asset,
      state: {
        asset: assetKey(asset),
        policy: policy
          ? {
              upBpsPerHour: policy.up_bps_per_hour,
              downBpsPerHour: policy.down_bps_per_hour,
              windowSecs: Number(policy.window_secs),
            }
          : undefined,
        effectivePolicy: effectivePolicy
          ? {
              upBpsPerHour: effectivePolicy.up_bps_per_hour,
              downBpsPerHour: effectivePolicy.down_bps_per_hour,
              windowSecs: Number(effectivePolicy.window_secs),
            }
          : undefined,
        anchor: anchor ? { price: anchor.price, timestamp: Number(anchor.timestamp) } : undefined,
        raw: raw?.price,
        quote: quote?.price,
        decimals,
        gate: gate
          ? {
              tightUpBpsPerHour: gate.tight_up_bps_per_hour,
              tightDownBpsPerHour: gate.tight_down_bps_per_hour,
              minCostRatioBps: gate.min_cost_ratio_bps,
              maxEvidenceAge: Number(gate.max_evidence_age),
            }
          : undefined,
        evidence: evidence
          ? {
              upCost: evidence.up_cost,
              upExposure: evidence.up_exposure,
              downCost: evidence.down_cost,
              downExposure: evidence.down_exposure,
              timestamp: Number(evidence.timestamp),
            }
          : undefined,
        queued: queued.length > 0 ? queued : undefined,
      },
    });
  }
  return { keeper, decimals, states, control };
}

export interface PokeResult {
  hash: string;
  ledger: number | undefined;
}

/** Simulate, sign and submit one contract call, then wait for it to land. */
async function submitInvoke(
  view: ViewClient,
  signer: Keypair,
  oracle: string,
  method: string,
  args: xdr.ScVal[],
): Promise<PokeResult> {
  const account = await view.server.getAccount(signer.publicKey());
  const built = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: view.network.passphrase,
  })
    .addOperation(new Contract(oracle).call(method, ...args))
    .setTimeout(60)
    .build();

  const sim = await view.server.simulateTransaction(built);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method} simulation failed: ${sim.error}`);
  const tx = rpc.assembleTransaction(built, sim).build();
  tx.sign(signer);

  const sent = await view.server.sendTransaction(tx);
  if (sent.status === 'ERROR') throw new Error(`${method} rejected: ${sent.errorResult?.toXDR('base64')}`);
  const final = await view.server.pollTransaction(sent.hash, { attempts: 30 });
  if (final.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`${method} ${sent.hash} ended ${final.status}`);
  }
  return { hash: sent.hash, ledger: final.ledger };
}

export function submitPoke(view: ViewClient, signer: Keypair, oracle: string, asset: Sep40Asset) {
  return submitInvoke(view, signer, oracle, 'poke', [assetScVal(asset)]);
}

/** Set a mock feed's price (testnet demo only; see `feedMock.ts`). */
export function submitSetPrice(view: ViewClient, signer: Keypair, feed: string, asset: Sep40Asset, price: bigint) {
  return submitInvoke(view, signer, feed, 'set_price', [assetScVal(asset), nativeToScVal(price, { type: 'i128' })]);
}

export function submitEvidence(
  view: ViewClient,
  signer: Keypair,
  oracle: string,
  asset: Sep40Asset,
  e: { upCost: bigint; upExposure: bigint; downCost: bigint; downExposure: bigint },
) {
  const i128 = (v: bigint) => nativeToScVal(v, { type: 'i128' });
  return submitInvoke(view, signer, oracle, 'publish_evidence', [
    assetScVal(asset),
    i128(e.upCost),
    i128(e.upExposure),
    i128(e.downCost),
    i128(e.downExposure),
  ]);
}
