import { UNBOUNDED, type Alert } from './decide.js';

/**
 * Changes the oracle's admin has queued behind the contract's delay (contract ADR 0008), and
 * the alerts that announce them. Every queued change would loosen an asset's protection, so
 * the delay is only worth anything if someone is told while it runs. Pure: no network, no
 * clock.
 */

export interface PolicyValue {
  upBpsPerHour: number;
  downBpsPerHour: number;
  windowSecs: number;
}

export interface GateValue {
  tightUpBpsPerHour: number;
  tightDownBpsPerHour: number;
  minCostRatioBps: number;
  maxEvidenceAge: number;
}

export type QueuedChange =
  | { kind: 'sources'; eta: number; feeds: { oracle: string; asset: string }[] }
  | { kind: 'policy'; eta: number; policy: PolicyValue }
  | { kind: 'gate'; eta: number; gate: GateValue }
  | { kind: 'anchor'; eta: number; price: bigint }
  | { kind: 'delay'; eta: number; secs: number };

/** The oracle-wide part: the delay itself and any admin transfer in progress. */
export interface Control {
  /** False for an oracle built before the delay existed: it has no queue to watch. */
  supported: boolean;
  delaySecs?: number;
  pendingAdmin?: string;
  queuedDelay?: Extract<QueuedChange, { kind: 'delay' }>;
}

const CODES: Record<QueuedChange['kind'], string> = {
  sources: 'sources-queued',
  policy: 'policy-queued',
  gate: 'gate-queued',
  anchor: 'reseed-queued',
  delay: 'delay-queued',
};

const rate = (r: number) => (r === UNBOUNDED ? 'free' : `${r} bps/h`);
const duration = (secs: number) =>
  secs % 3600 === 0 ? `${secs / 3600}h` : secs % 60 === 0 ? `${secs / 60} min` : `${secs}s`;
const when = (eta: number, now: number) =>
  eta <= now
    ? `it can be applied now (due since ${new Date(eta * 1000).toISOString()})`
    : `it can be applied from ${new Date(eta * 1000).toISOString()}`;
/** A price in the oracle's fixed-point units, exactly, as a decimal: 12_000_000 at 7 decimals is 1.2. */
export function formatPrice(v: bigint, decimals: number): string {
  const neg = v < 0n;
  const digits = (neg ? -v : v).toString().padStart(decimals + 1, '0');
  const whole = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}
const shortId = (id: string) => (id.length > 12 ? `${id.slice(0, 5)}…${id.slice(-4)}` : id);

/** `label before → after`, or nothing when the value is not changing. */
function change<T>(label: string, before: T | undefined, after: T, show: (v: T) => string) {
  if (before === after) return undefined;
  return before === undefined ? `${label} ${show(after)}` : `${label} ${show(before)} → ${show(after)}`;
}
const changes = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(', ');

/** What the queued change would do, against what is in force now. */
function describe(
  q: QueuedChange,
  current: { policy?: PolicyValue; gate?: GateValue; anchor?: bigint; sources?: number; delaySecs?: number },
  decimals: number,
): string {
  switch (q.kind) {
    case 'sources': {
      const feeds = q.feeds.map((f) => shortId(f.oracle)).join(', ');
      return `new upstream feeds are queued, replacing ${current.sources ?? 'the current'} with ${q.feeds.length} (${feeds}). Check every one before it applies: whoever controls a majority of them sets the median`;
    }
    case 'policy': {
      const p = q.policy;
      const c = current.policy;
      return `a looser clamp policy is queued: ${changes(
        change('up', c?.upBpsPerHour, p.upBpsPerHour, rate),
        change('down', c?.downBpsPerHour, p.downBpsPerHour, rate),
        change('window', c?.windowSecs, p.windowSecs, duration),
      )}`;
    }
    case 'gate': {
      const g = q.gate;
      const c = current.gate;
      return `a looser cost gate is queued: ${changes(
        change('tight up', c?.tightUpBpsPerHour, g.tightUpBpsPerHour, rate),
        change('tight down', c?.tightDownBpsPerHour, g.tightDownBpsPerHour, rate),
        change('cost ratio', c?.minCostRatioBps, g.minCostRatioBps, (v) => `${v / 10_000}x`),
        change('evidence life', c?.maxEvidenceAge, g.maxEvidenceAge, duration),
      )}`;
    }
    case 'anchor':
      return `a re-seed of the anchor is queued: ${change('anchor', current.anchor, q.price, (v) => formatPrice(v, decimals))}, bypassing the clamp`;
    case 'delay':
      return `a shorter delay is queued: ${change('delay', current.delaySecs, q.secs, duration)}. Every later loosening change will wait only that long`;
  }
}

/** One critical alert per queued change on an asset. */
export function queuedAlerts(
  queued: QueuedChange[],
  current: { policy?: PolicyValue; gate?: GateValue; anchor?: bigint; sources?: number },
  now: number,
  decimals = 7,
): Alert[] {
  return queued.map((q) => ({
    severity: 'critical' as const,
    code: CODES[q.kind],
    message: `${describe(q, current, decimals)}; ${when(q.eta, now)}. If you did not queue this, cancel it with cancel_change and rotate the admin key.`,
  }));
}

/** Alerts that concern the whole oracle rather than one asset. */
export function controlAlerts(c: Control, now: number): Alert[] {
  const out: Alert[] = [];
  if (c.pendingAdmin) {
    out.push({
      severity: 'critical',
      code: 'admin-proposed',
      message: `an admin transfer to ${c.pendingAdmin} is proposed; it takes effect as soon as that address accepts. If you did not propose it, propose the current admin to withdraw it.`,
    });
  }
  if (c.queuedDelay) {
    out.push({
      severity: 'critical',
      code: CODES.delay,
      message: `${describe(c.queuedDelay, { delaySecs: c.delaySecs }, 7)}; ${when(c.queuedDelay.eta, now)}. If you did not queue this, cancel it with cancel_change and rotate the admin key.`,
    });
  }
  if (c.supported && c.delaySecs === 0) {
    out.push({
      severity: 'warn',
      code: 'no-delay',
      message: 'the delay is 0: any change to this oracle applies the moment it is signed, with no warning to pools',
    });
  }
  return out;
}
