import { describe, expect, it } from 'vitest';
import { controlAlerts, formatPrice, queuedAlerts, type QueuedChange } from '../src/keeper/control.js';

const NOW = 1_800_000_000;
const ETA = NOW + 86_400;
const POLICY = { upBpsPerHour: 500, downBpsPerHour: 4294967295, windowSecs: 3600 };
const GATE = { tightUpBpsPerHour: 100, tightDownBpsPerHour: 100, minCostRatioBps: 15_000, maxEvidenceAge: 3600 };

describe('queuedAlerts', () => {
  it('raises one critical alert per queued change, each with its own code', () => {
    const queued: QueuedChange[] = [
      { kind: 'sources', eta: ETA, feeds: [{ oracle: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAA', asset: 'Stellar:CX' }] },
      { kind: 'policy', eta: ETA, policy: { ...POLICY, upBpsPerHour: 5000 } },
      { kind: 'gate', eta: ETA, gate: { ...GATE, minCostRatioBps: 10_000 } },
      { kind: 'anchor', eta: ETA, price: 12_000_000n },
    ];
    const alerts = queuedAlerts(queued, { policy: POLICY, gate: GATE, anchor: 10_000_000n }, NOW);
    expect(alerts.map((a) => a.code)).toEqual(['sources-queued', 'policy-queued', 'gate-queued', 'reseed-queued']);
    expect(alerts.every((a) => a.severity === 'critical')).toBe(true);
    expect(alerts.every((a) => a.message.includes(new Date(ETA * 1000).toISOString()))).toBe(true);
    expect(alerts.every((a) => a.message.includes('cancel_change'))).toBe(true);
  });

  it('says what would change, against what is in force now', () => {
    const [policy] = queuedAlerts([{ kind: 'policy', eta: ETA, policy: { upBpsPerHour: 5000, downBpsPerHour: 100, windowSecs: 7200 } }], { policy: POLICY }, NOW);
    expect(policy!.message).toContain('up 500 bps/h → 5000 bps/h, down free → 100 bps/h, window 1h → 2h');
    const [onlyUp] = queuedAlerts([{ kind: 'policy', eta: ETA, policy: { ...POLICY, upBpsPerHour: 5000 } }], { policy: POLICY }, NOW);
    expect(onlyUp!.message).toContain('queued: up 500 bps/h → 5000 bps/h;'); // unchanged fields left out
    const [gate] = queuedAlerts([{ kind: 'gate', eta: ETA, gate: { ...GATE, minCostRatioBps: 10_000 } }], { gate: GATE }, NOW);
    expect(gate!.message).toContain('cost ratio 1.5x → 1x');
    const [anchor] = queuedAlerts([{ kind: 'anchor', eta: ETA, price: 12_000_000n }], { anchor: 10_000_000n }, NOW);
    expect(anchor!.message).toContain('anchor 1 → 1.2, bypassing the clamp');
  });

  it('prints prices exactly, not rounded', () => {
    expect(formatPrice(10_600_000n, 7)).toBe('1.06');
    expect(formatPrice(1n, 7)).toBe('0.0000001');
    expect(formatPrice(-25_000_000n, 7)).toBe('-2.5');
    expect(formatPrice(42n, 0)).toBe('42');
  });

  it('says when a queued change is already due', () => {
    const [a] = queuedAlerts([{ kind: 'policy', eta: NOW - 60, policy: POLICY }], { policy: POLICY }, NOW);
    expect(a!.message).toContain('it can be applied now');
  });

  it('says nothing when nothing is queued', () => {
    expect(queuedAlerts([], { policy: POLICY }, NOW)).toEqual([]);
  });
});

describe('controlAlerts', () => {
  it('reports an admin transfer in progress and a queued shorter delay', () => {
    const alerts = controlAlerts(
      { supported: true, delaySecs: 86_400, pendingAdmin: 'GNEWADMIN', queuedDelay: { kind: 'delay', eta: ETA, secs: 3600 } },
      NOW,
    );
    expect(alerts.map((a) => [a.severity, a.code])).toEqual([
      ['critical', 'admin-proposed'],
      ['critical', 'delay-queued'],
    ]);
    expect(alerts[0]!.message).toContain('GNEWADMIN');
    expect(alerts[1]!.message).toContain('delay 24h → 1h');
  });

  it('warns when the delay is zero, since nothing then warns pools', () => {
    expect(controlAlerts({ supported: true, delaySecs: 0 }, NOW).map((a) => a.code)).toEqual(['no-delay']);
  });

  it('says nothing about an oracle from before the delay, or a quiet one', () => {
    expect(controlAlerts({ supported: false }, NOW)).toEqual([]);
    expect(controlAlerts({ supported: true, delaySecs: 86_400 }, NOW)).toEqual([]);
  });
});
