/**
 * Prometheus exposition-format rendering of the ops metrics (v0.46.0).
 *
 * `renderPrometheusMetrics` turns the same `OpsMetrics` snapshot behind
 * GET /v1/metrics into the text format Prometheus scrapes
 * (https://prometheus.io/docs/instrumenting/exposition_formats/), so an
 * operator running Prometheus/Grafana can point a scrape job at
 * GET /v1/metrics/prometheus instead of shimming the JSON endpoint.
 *
 * Conventions, deliberately:
 *
 *   - Every series is a gauge, never a counter: the counts describe the
 *     retained audit chain, and archiving prunes entries, so a count can
 *     go down. Totals are not emitted as their own series — the per-kind
 *     / per-agent / per-endpoint series sum to them (`sum(...)` in PromQL).
 *   - No timestamps: the scrape time is the sample time, as Prometheus
 *     recommends. `generatedAtMs` is therefore not rendered.
 *   - Label values are escaped per the exposition format (`\` -> `\\`,
 *     `"` -> `\"`, newline -> `\n`); metric names are fixed literals.
 *   - Output is deterministic: label values are sorted, and the three
 *     decision kinds are always emitted (even at zero) so the series set
 *     is stable across scrapes. Families with no samples (no reason
 *     codes yet, no webhook endpoints yet) still emit their HELP/TYPE
 *     lines, so dashboards can rely on the metric existing.
 *   - `approvals_oldest_pending_age_ms` is omitted entirely when no hold
 *     is pending (there is no age to report), rather than emitted as 0.
 */
import type { OpsMetrics } from './metrics.js';

/** Metric-name prefix for every series this API exports. */
export const PROMETHEUS_PREFIX = 'rvn_agent_api';

/** Escape one label value per the Prometheus exposition format. */
export function escapePrometheusLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function labels(pairs: Array<[string, string]>): string {
  if (pairs.length === 0) return '';
  const sorted = [...pairs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${sorted.map(([k, v]) => `${k}="${escapePrometheusLabelValue(v)}"`).join(',')}}`;
}

function family(
  lines: string[],
  name: string,
  help: string,
  samples: Array<{ labels: Array<[string, string]>; value: number }>,
): void {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} gauge`);
  for (const sample of samples) {
    lines.push(`${name}${labels(sample.labels)} ${sample.value}`);
  }
}

function sortedEntries<T>(record: Record<string, T>): Array<[string, T]> {
  return Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Render one `OpsMetrics` snapshot as Prometheus exposition text. Pure:
 * reads nothing, writes nothing, never throws on odd values (a
 * non-finite number renders as 0 — metrics must stay scrapeable even
 * when the snapshot is strange).
 */
export function renderPrometheusMetrics(metrics: OpsMetrics): string {
  const p = PROMETHEUS_PREFIX;
  const num = (value: number): number => (Number.isFinite(value) ? value : 0);
  const lines: string[] = [];

  family(lines, `${p}_info`, 'Build/operator info about this rvn-agent-api process.', [
    { labels: [['store', metrics.store]], value: 1 },
  ]);
  family(lines, `${p}_uptime_seconds`, 'Process uptime in seconds.', [
    { labels: [], value: num(metrics.uptimeSeconds) },
  ]);
  family(lines, `${p}_audit_entries`, 'Entries in the retained audit chain (the slice these counts cover).', [
    { labels: [], value: num(metrics.audit.entries) },
  ]);
  family(lines, `${p}_audit_chain_valid`, 'Whether the retained audit hash chain verifies (1) or not (0).', [
    { labels: [], value: metrics.audit.chainValid ? 1 : 0 },
  ]);
  family(
    lines,
    `${p}_decisions`,
    'Intent decisions in the retained chain, by decision kind (ALLOW, REQUIRE_APPROVAL, DENY).',
    (['ALLOW', 'REQUIRE_APPROVAL', 'DENY'] as const).map((kind) => ({
      labels: [['kind', kind]],
      value: num(metrics.decisions.byKind[kind] ?? 0),
    })),
  );
  family(
    lines,
    `${p}_decisions_by_reason`,
    'Intent decisions in the retained chain, by reason code.',
    sortedEntries(metrics.decisions.byReasonCode).map(([reason, count]) => ({
      labels: [['reason', reason]],
      value: num(count),
    })),
  );
  family(
    lines,
    `${p}_rate_limit_429s_by_agent`,
    'Rate-limit 429s in the retained chain, by agent.',
    sortedEntries(metrics.rateLimit429s.byAgent).map(([agent, count]) => ({
      labels: [['agent', agent]],
      value: num(count),
    })),
  );
  family(
    lines,
    `${p}_rate_limit_429s_by_kind`,
    'Rate-limit 429s in the retained chain, by intent kind.',
    sortedEntries(metrics.rateLimit429s.byKind).map(([kind, count]) => ({
      labels: [['kind', kind]],
      value: num(count),
    })),
  );
  family(
    lines,
    `${p}_webhook_deliveries`,
    'Webhook deliveries in the retained chain, by endpoint URL and outcome.',
    sortedEntries(metrics.webhooks.byEndpoint).flatMap(([endpoint, counts]) => [
      { labels: [['endpoint', endpoint], ['result', 'delivered']], value: num(counts.delivered) },
      { labels: [['endpoint', endpoint], ['result', 'failed']], value: num(counts.failed) },
    ]),
  );
  family(lines, `${p}_approvals_pending`, 'Holds currently awaiting approval.', [
    { labels: [], value: num(metrics.approvals.pending) },
  ]);
  family(
    lines,
    `${p}_approvals_oldest_pending_age_ms`,
    'Age in ms of the oldest pending hold; absent when no hold is pending.',
    metrics.approvals.oldestPendingAgeMs === null
      ? []
      : [{ labels: [], value: num(metrics.approvals.oldestPendingAgeMs) }],
  );
  family(lines, `${p}_approvals_expired`, 'Holds that died unapproved (DECISION_EXPIRED) in the retained chain.', [
    { labels: [], value: num(metrics.approvals.expired) },
  ]);

  return `${lines.join('\n')}\n`;
}
