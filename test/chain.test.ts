import { Address, Keypair, StrKey, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it } from 'vitest';
import { fromRaw, isMissingFunction, readOracle } from '../src/keeper/chain.js';
import { ViewError, type ViewClient } from '../src/rpc.js';

const ASSET = ['Stellar', 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC'];
const GATE = { tight_up_bps_per_hour: 50, tight_down_bps_per_hour: 4294967295, min_cost_ratio_bps: 20000, max_evidence_age: 3600n };

/** How an oracle built before the delay existed answers `delay` and friends. */
const missing = (method: string) => new ViewError('CORACLE', method, 'HostError: Error(WasmVm, MissingValue)');

/** A fake chain: answers each oracle view, with failures injected by the test. Plays an oracle
 * from before the delay unless `control` is given. */
function fakeView(
  failures: Record<string, string[]> = {},
  control?: { delay: bigint; pendingAdmin?: string; pending?: Record<string, xdr.ScVal> },
): ViewClient {
  const answers: Record<string, unknown> = {
    assets: [ASSET],
    keeper: 'GKEEPER',
    decimals: 7,
    policy: { up_bps_per_hour: 500, down_bps_per_hour: 4294967295, window_secs: 86400n },
    anchor: { price: 10_600_000n, timestamp: 1000n },
    raw_price: { price: 10_600_000n, timestamp: 1000n },
    lastprice: { price: 10_600_000n, timestamp: 1000n },
    gate: GATE,
    evidence: null,
  };
  return {
    call: async (_c: string, method: string, args: xdr.ScVal[] = []) => {
      const queued = failures[method];
      if (queued?.length) throw new Error(queued.shift()!);
      if (method === 'delay' || method === 'pending_admin' || method === 'pending_change') {
        if (!control) throw missing(method);
        if (method === 'delay') return control.delay;
        if (method === 'pending_admin') return control.pendingAdmin ?? null;
        const [variant] = scValToNative(args[0]!) as [string];
        const v = control.pending?.[variant];
        return v ? scValToNative(v) : null;
      }
      return answers[method];
    },
  } as unknown as ViewClient;
}

describe('readOracle', () => {
  it('reads the gate, evidence and decimals into the asset state', async () => {
    const { states, decimals } = await readOracle(fakeView(), 'CORACLE');
    expect(decimals).toBe(7);
    expect(states[0]!.state.gate).toEqual({ tightUpBpsPerHour: 50, tightDownBpsPerHour: 4294967295, minCostRatioBps: 20000, maxEvidenceAge: 3600 });
    expect(states[0]!.state.evidence).toBeUndefined();
  });

  it('retries a transport failure instead of treating the asset as ungated', async () => {
    const { states } = await readOracle(fakeView({ gate: ['fetch failed'] }), 'CORACLE');
    expect(states[0]!.state.gate).toBeDefined();
  });

  it('fails the pass on a contract error rather than silently dropping the read', async () => {
    await expect(readOracle(fakeView({ gate: ['HostError: Error(Contract, #6)'] }), 'CORACLE')).rejects.toThrow(/Contract, #6/);
  });
});

// ---------------------------------------------------------------- the contract's queue (ADR 0008)

/** ScVals shaped exactly as the contract encodes them: a struct is a map with its fields as
 * symbols, in order; an enum variant is a vector of its name and its values. */
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const u64 = (n: bigint) => nativeToScVal(n, { type: 'u64' });
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });
const struct = (fields: [string, xdr.ScVal][]) =>
  xdr.ScVal.scvMap(fields.map(([k, v]) => new xdr.ScMapEntry({ key: sym(k), val: v })));
const variant = (name: string, ...values: xdr.ScVal[]) => xdr.ScVal.scvVec([sym(name), ...values]);
const addr = (id: string) => xdr.ScVal.scvAddress(Address.fromString(id).toScAddress());
const pending = (value: xdr.ScVal, eta: bigint) => struct([['eta', u64(eta)], ['value', value]]);

const FEED = StrKey.encodeContract(Buffer.alloc(32, 7));
const POLICY_VALUE = variant(
  'Policy',
  struct([['down_bps_per_hour', u32(4294967295)], ['up_bps_per_hour', u32(5000)], ['window_secs', u64(86400n)]]),
);

describe('the queue', () => {
  it('decodes every kind of queued change from what the contract returns', () => {
    const decode = (v: xdr.ScVal) => fromRaw(scValToNative(pending(v, 2000n)));
    expect(decode(POLICY_VALUE)).toEqual({
      kind: 'policy',
      eta: 2000,
      policy: { upBpsPerHour: 5000, downBpsPerHour: 4294967295, windowSecs: 86400 },
    });
    expect(
      decode(
        variant('Gate', struct([
          ['max_evidence_age', u64(600n)],
          ['min_cost_ratio_bps', u32(10000)],
          ['tight_down_bps_per_hour', u32(100)],
          ['tight_up_bps_per_hour', u32(100)],
        ])),
      ),
    ).toEqual({ kind: 'gate', eta: 2000, gate: { tightUpBpsPerHour: 100, tightDownBpsPerHour: 100, minCostRatioBps: 10000, maxEvidenceAge: 600 } });
    expect(decode(variant('Anchor', i128(12_000_000n)))).toEqual({ kind: 'anchor', eta: 2000, price: 12_000_000n });
    expect(decode(variant('Delay', u64(3600n)))).toEqual({ kind: 'delay', eta: 2000, secs: 3600 });
    expect(
      decode(variant('Sources', xdr.ScVal.scvVec([xdr.ScVal.scvVec([addr(FEED), variant('Stellar', addr(ASSET[1]!))])]))),
    ).toEqual({ kind: 'sources', eta: 2000, feeds: [{ oracle: FEED, asset: `Stellar:${ASSET[1]}` }] });
  });

  it('reads an oracle from before the delay as having no queue, and still reads its assets', async () => {
    const { states, control } = await readOracle(fakeView(), 'CORACLE');
    expect(control).toEqual({ supported: false });
    expect(states[0]!.state.queued).toBeUndefined();
    expect(states[0]!.state.policy).toBeDefined();
  });

  it('reads the delay, an admin transfer and every queued change', async () => {
    const admin = Keypair.random().publicKey();
    const { states, control } = await readOracle(
      fakeView({}, {
        delay: 86400n,
        pendingAdmin: admin,
        pending: { Policy: pending(POLICY_VALUE, 5000n), Delay: pending(variant('Delay', u64(0n)), 5000n) },
      }),
      'CORACLE',
    );
    expect(control).toEqual({ supported: true, delaySecs: 86400, pendingAdmin: admin, queuedDelay: { kind: 'delay', eta: 5000, secs: 0 } });
    expect(states[0]!.state.queued).toEqual([
      { kind: 'policy', eta: 5000, policy: { upBpsPerHour: 5000, downBpsPerHour: 4294967295, windowSecs: 86400 } },
    ]);
  });

  it('fails the pass when the delay read fails for any other reason', async () => {
    await expect(readOracle(fakeView({ delay: ['HostError: Error(Contract, #1)'] }, { delay: 0n }), 'CORACLE')).rejects.toThrow(
      /Contract, #1/,
    );
  });

  it('recognises only the missing-function error as a missing function', () => {
    expect(isMissingFunction(missing('delay'))).toBe(true);
    expect(isMissingFunction(new ViewError('C', 'delay', 'HostError: Error(Contract, #6)'))).toBe(false);
    expect(isMissingFunction(new Error('Error(WasmVm, MissingValue)'))).toBe(false); // not from a view
  });
});
