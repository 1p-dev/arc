import type { z } from "zod";
import type {
  EmailAccountConfigSchema,
  EmailAuthConfigSchema,
  EmailChannelConfigSchema,
  EmailConnectionRefSchema,
  EmailFilterConfigSchema,
  EmailInboundConfigSchema,
  EmailOutboundConfigSchema,
  GatewaySecretRefSchema,
  SecretInputSchema,
  SecretRefSchema,
} from "./config-schema.js";

export type SecretRef = z.infer<typeof SecretRefSchema>;
export type GatewaySecretRef = z.infer<typeof GatewaySecretRefSchema>;
export type SecretInput = z.infer<typeof SecretInputSchema>;
export type EmailAccountConfig = z.infer<typeof EmailAccountConfigSchema>;
export type EmailAuthConfig = z.infer<typeof EmailAuthConfigSchema>;
export type EmailConnectionRef = z.infer<typeof EmailConnectionRefSchema>;
export type EmailChannelConfig = z.infer<typeof EmailChannelConfigSchema>;
export type EmailFilterConfig = z.infer<typeof EmailFilterConfigSchema>;
export type EmailInboundConfig = z.infer<typeof EmailInboundConfigSchema>;
export type EmailOutboundConfig = z.infer<typeof EmailOutboundConfigSchema>;

export type ResolvedEmailAccount = {
  accountId: string;
  address: string;
  displayName: string;
  inbound?: EmailInboundConfig;
  outbound: EmailOutboundConfig;
  quoteStrip: boolean;
  filters: EmailFilterConfig;
  bounce: EmailAccountConfig["bounce"];
  preserveSubaddress?: boolean;
  /**
   * How the account signs in. Absent means the password pair below, which is
   * what the placeholders and the sync config adapter carry; the resolved
   * account from `resolveAccount` always has it.
   */
  auth?: EmailAuthConfig;
  /**
   * Set when the account's raw config failed per-account validation and this
   * is a placeholder resolved from the lenient parse. The account stays
   * listed so the gateway can surface a per-account "configuration is
   * invalid" status instead of the whole channel refusing to start (#501).
   */
  configInvalid?: true;
  /** The password pair. Both empty in oauth2 mode, where a token stands in for them. */
  resolvedSecrets: {
    inboundPass: string;
    outboundPass: string;
  };
};

/** A short-lived mailbox sign-in token for XOAUTH2 or HTTPS API send. Never persisted. */
export type EmailAccessToken = {
  accessToken: string; // secret-scan-ok: short-lived sign-in token
  expiresAt: number;
  /** Granted OAuth scopes on the underlying connection, when known. */
  scopes?: string[];
};

/** Which mailbox operation needs the token: full IMAP/SMTP XOAUTH2 or HTTPS API send. */
export type EmailAccessTokenPurpose = "mailbox" | "send";

/**
 * Fetches a current access token for an oauth2 account. `renew` is set when
 * the last token the caller used was refused, so a cached token must not be
 * returned again. `purpose` defaults to `"mailbox"`.
 */
export type EmailAccessTokenProvider = (input: {
  renew: boolean;
  purpose?: EmailAccessTokenPurpose;
}) => Promise<EmailAccessToken>;

export type NormalisedInboundEmail = {
  messageId: string;
  threadRoot: string;
  inReplyTo: string | null;
  references: string[];
  from: { address: string; name: string | null };
  to: Array<{ address: string; name: string | null }>;
  cc: Array<{ address: string; name: string | null }>;
  subject: string;
  date: Date;
  bodyText: string;
  bodyHtml: string | null;
  strippedBodyText: string;
  attachments: Array<{
    filename: string;
    contentType: string;
    sizeBytes: number;
    contentId: string | null;
  }>;
  headers: Record<string, string>;
  authResults: {
    spf: "pass" | "fail" | "softfail" | "neutral" | "none";
    dkim: "pass" | "fail" | "none";
    dmarc: "pass" | "fail" | "quarantine" | "reject" | "none";
  };
  /**
   * What the receiving server's own Authentication-Results (the topmost block,
   * `inbound/auth-results.ts`) say about themselves. Absent on hand-built
   * messages; `present: false` when the mail carried no Authentication-Results
   * at all.
   */
  authHeader?: {
    present: boolean;
    /** The topmost header's authserv-id, lowercased, or null when it names none (Microsoft 365 writes none). */
    authServId: string | null;
    arc: "pass" | "fail" | "none";
    /** An unterminated quoted string or comment in the block: it cannot be read with confidence. */
    malformed?: boolean;
    /**
     * The newest ARC sealer before the receiving server, and the DMARC result
     * it recorded at its own hop; null when there is none or the chain is
     * ambiguous.
     */
    arcVouch?: { sealer: string; dmarc: string } | null;
    /**
     * The DMARC result as the receiving server recorded it, unrecognised ones
     * (`permerror`, `temperror`) included; `authResults.dmarc` maps those to
     * "none" for the filters and flows that read it.
     */
    dmarcResult?: string;
  };
  /** How many addresses the From header(s) named; more than one cannot be verified. */
  fromAddressCount?: number;
  raw: { source: "imap" | "webhook"; accountId: string };
};

export type BounceClassification =
  | { kind: "bounce"; originalMessageId: string | null; diagnosticCode: string | null }
  | { kind: "autoreply" }
  | { kind: "delivery" };

/**
 * One gate of the inbound filter, in evaluation order. The tag is what the
 * reject is logged and alerted with, so it is also what an operator greps for.
 */
export type FilterStage =
  | "sender"
  | "blocked-sender"
  | "dmarc"
  | "spf"
  | "dkim"
  | "autosubmitted"
  | "noreply"
  | "bulk"
  | "list-unsubscribe"
  | "subject-required"
  | "subject"
  | "body"
  | "body-size"
  | "attachment"
  | "rate";

export type FilterDecision = { outcome: "accept" } | { outcome: "reject"; reason: string; stage: FilterStage };

export type OutboundEmail = {
  accountId: string;
  to: Array<{ address: string; name?: string }>;
  cc?: Array<{ address: string; name?: string }>;
  bcc?: Array<{ address: string; name?: string }>;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: Array<{
    filename: string;
    contentType: string;
    data: Buffer | string;
  }>;
};
