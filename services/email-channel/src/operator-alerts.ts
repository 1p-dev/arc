// Operator-alert emitter interface.
//
// SPEC intent: bounces are NEVER silently dropped. They must reach the
// operator inbox with a clear reason, a link back to the original outbound
// Message-ID (so the operator can find the thread), and — when derivable —
// the task ID to mark as failed.
//
// In step 5 we wire a concrete implementation against the agency-agent
// operator-inbox pattern (engram/concepts/decisions/operator-inbox.md and
// the existing MailboxMessage infra). Keeping the interface here lets the
// inbound pipeline be tested against a simple in-memory collector.

export type OperatorAlert = {
  kind: "bounce" | "filter-reject" | "security-reject";
  accountId: string;
  inboundMessageId: string;
  subject: string;
  sender: string;
  /** The Message-ID of our original outbound send, if derivable. */
  originalOutboundMessageId?: string | null;
  /** Short description of the failure. */
  reason: string;
  /** Any extra machine-readable hints (SMTP diagnostic code, filter stage). */
  details?: Record<string, string>;
  /** When true, the caller should ALSO mark the linked task as failed. */
  markTaskFailed?: boolean;
  occurredAt: Date;
};

export interface OperatorAlertEmitter {
  emit(alert: OperatorAlert): Promise<void>;
}

export class InMemoryAlertEmitter implements OperatorAlertEmitter {
  public readonly alerts: OperatorAlert[] = [];
  async emit(alert: OperatorAlert): Promise<void> {
    this.alerts.push(alert);
  }
  reset(): void {
    this.alerts.length = 0;
  }
}
