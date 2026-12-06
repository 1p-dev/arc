import type { FailoverReason } from "../agents/pi-embedded-helpers/types.js";

export type ProviderIssueSeverity = "warning" | "error";

export type ProviderIssueAction =
  | "reconnect"
  | "replace_credential"
  | "add_credits"
  | "wait"
  | "retry"
  | "choose_model"
  | "review_setup"
  /** The vendor suspended the account: only its owner can act, by appealing with the vendor. */
  | "appeal";

/**
 * Stable, presentation-ready provider failure metadata.
 *
 * `reason` is always the canonical router verdict. Consumers must not infer a
 * different category by parsing `detail`, `title`, or `message`.
 */
export type ProviderIssue = {
  reason: FailoverReason;
  severity: ProviderIssueSeverity;
  title: string;
  message: string;
  action: ProviderIssueAction;
  actionLabel: string;
  /** A sanitised provider error for diagnostics and explicit test results. */
  detail?: string;
  /** True when an operator action is needed, rather than a routine retry. */
  attention: boolean;
};
