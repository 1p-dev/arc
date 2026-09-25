export type EmbeddedContextFile = {
  path: string;
  content: string;
  /** Set when the prompt carries less than the whole file (#865). */
  truncated?: boolean;
};

// Canon fact 2: the reason union is owned by canon/reason-policy.ts together
// with its operational policy table; re-exported here for existing consumers.
export type { FailoverReason } from "../../canon/reason-policy.js";
