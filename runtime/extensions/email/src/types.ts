import type { z } from "zod";
import type {
  EmailAccountConfigSchema,
  EmailChannelConfigSchema,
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
   * Set when the account's raw config failed per-account validation and this
   * is a placeholder resolved from the lenient parse. The account stays
   * listed so the gateway can surface a per-account "configuration is
   * invalid" status instead of the whole channel refusing to start (#501).
   */
  configInvalid?: true;
  resolvedSecrets: {
    inboundPass: string;
    outboundPass: string;
  };
};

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
  raw: { source: "imap" | "webhook"; accountId: string };
};

export type BounceClassification =
  | { kind: "bounce"; originalMessageId: string | null; diagnosticCode: string | null }
  | { kind: "autoreply" }
  | { kind: "delivery" };

export type FilterDecision =
  | { outcome: "accept" }
  | {
      outcome: "reject";
      reason: string;
      stage: "sender" | "dmarc" | "subject" | "body" | "rate" | "attachment" | "autosubmitted" | "list-unsubscribe";
    };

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
