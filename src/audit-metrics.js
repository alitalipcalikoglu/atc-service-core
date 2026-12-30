/**
 * Prometheus lines for a service's audit forwarding: how many events were recorded, sent, dropped
 * (rejected on their own by the audit service, or pushed out of a full buffer) or failed (a flush
 * that will be retried), how many wait, and whether the target currently refuses this service. A
 * rising `dropped` means audit events are being lost; a non-zero `audit_forward_refused_status` or a
 * stuck `pending` means they are being held back. Alert on all three.
 */
export class AuditMetrics {
  /**
   * @param {{ enabled?: boolean, stats?: { recorded: number, sent: number, dropped: number, failed: number }, refusal?: { status: number }|null, buffer?: unknown[], pendingCount?: () => number }|undefined|null} audit
   *   An {@link import('./audit-client.js').AuditClient}, or an object with the same fields; `pendingCount()` (in outbox mode the rows waiting in the table) wins over the buffer length.
   * @returns {string[]}
   */
  static lines(audit) {
    const s = audit?.stats ?? { recorded: 0, sent: 0, dropped: 0, failed: 0 };
    return [
      '# HELP audit_forward_enabled 1 when AUDIT_URL is configured and events are forwarded.',
      '# TYPE audit_forward_enabled gauge',
      `audit_forward_enabled ${audit?.enabled ? 1 : 0}`,
      '# HELP audit_forward_events_total Audit events by forwarding outcome (dropped = lost for good).',
      '# TYPE audit_forward_events_total counter',
      ...(/** @type {const} */ (['recorded', 'sent', 'dropped', 'failed'])).map((r) => `audit_forward_events_total{result="${r}"} ${s[r]}`),
      '# HELP audit_forward_pending Audit events waiting to be delivered.',
      '# TYPE audit_forward_pending gauge',
      `audit_forward_pending ${audit?.pendingCount?.() ?? audit?.buffer?.length ?? 0}`,
      '# HELP audit_forward_refused_status HTTP status with which the audit target currently refuses this service (bad key, wrong URL, redirect); 0 = not refused. Events are kept meanwhile.',
      '# TYPE audit_forward_refused_status gauge',
      `audit_forward_refused_status ${audit?.refusal?.status ?? 0}`,
    ];
  }
}
