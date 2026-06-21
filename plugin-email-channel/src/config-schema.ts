import { z } from "zod";

export const SecretRefSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("env"), name: z.string().min(1) }),
  z.object({ type: z.literal("file"), path: z.string().min(1) }),
  z.object({ type: z.literal("exec"), cmd: z.string().min(1), timeoutMs: z.number().int().positive().optional() }),
]);

const RateBucketSchema = z.object({
  count: z.number().int().positive(),
  windowMs: z.number().int().positive(),
});

export const EmailFilterConfigSchema = z.object({
  // DMARC enforcement tiers, in increasing strictness:
  //   off         - accept everything; pass the auth result through to
  //                 listeners so each flow can decide for itself (default)
  //   not-fail    - reject only explicit DMARC=fail. Blocks forged mail
  //                 from domains that DO publish DMARC without breaking
  //                 small senders who don't
  //   quarantine  - require pass or quarantine
  //   strict      - require pass only
  //
  // Auth results (dmarc/spf/dkim) are always logged at the channel layer
  // and always carried on the accepted envelope's `message.authResults`,
  // regardless of this setting. This setting only controls whether the
  // channel layer pre-filters; flows that want their own policy should
  // leave this on "off" and gate at the flow trigger / artifact level.
  requireDmarc: z.enum(["off", "not-fail", "quarantine", "strict"]).default("off"),
  rejectAutoSubmitted: z.boolean().default(true),
  rejectListUnsubscribe: z.boolean().default(false),
  allowFrom: z.array(z.string()).default([]),
  blockSubject: z.array(z.string()).default([]),
  blockBody: z.array(z.string()).default([]),
  attachment: z
    .object({
      maxSizeMb: z.number().positive().default(25),
      blockExt: z.array(z.string()).default([".exe", ".bat", ".scr", ".vbs", ".js"]),
    })
    .prefault({}),
  rateLimit: z
    .object({
      perSender: RateBucketSchema.optional(),
      perDomain: RateBucketSchema.optional(),
    })
    .prefault({}),
});

const ImapInboundSchema = z.object({
  mode: z.literal("imap"),
  imap: z.object({
    host: z.string().min(1),
    port: z.number().int().positive().default(993),
    secure: z.boolean().default(true),
    user: z.string().min(1),
    pass: SecretRefSchema,
    pollIntervalMs: z.number().int().positive().default(20000),
    useIdle: z.boolean().default(true),
    folder: z.string().min(1).default("INBOX"),
    processExisting: z.boolean().default(false),
  }),
});

const WebhookInboundSchema = z.object({
  mode: z.literal("webhook"),
  webhook: z.object({
    provider: z.enum(["postmark", "mailgun", "ses", "gmail-pubsub", "generic"]),
    signingSecret: SecretRefSchema.optional(),
    path: z.string().min(1),
  }),
});

export const EmailInboundConfigSchema = z.discriminatedUnion("mode", [
  ImapInboundSchema,
  WebhookInboundSchema,
]);

export const EmailOutboundConfigSchema = z.object({
  smtp: z.object({
    host: z.string().min(1),
    port: z.number().int().positive().default(465),
    secure: z.boolean().default(true),
    user: z.string().min(1),
    pass: SecretRefSchema,
  }),
  replyToMode: z.enum(["thread", "new", "inbound-from"]).default("thread"),
  from: z.string().min(1),
});

export const EmailAccountConfigSchema = z.object({
  address: z.string().email(),
  displayName: z.string().default(""),
  inbound: EmailInboundConfigSchema.optional(),
  outbound: EmailOutboundConfigSchema,
  quoteStrip: z.boolean().default(true),
  filters: EmailFilterConfigSchema.prefault({}),
  bounce: z
    .object({
      surfaceToOperator: z.literal(true).default(true),
      markTaskFailed: z.boolean().default(true),
      retainDays: z.number().int().positive().default(30),
    })
    .prefault({}),
  preserveSubaddress: z.boolean().default(false),
});

export const EmailChannelConfigSchema = z.object({
  defaultAccount: z.string().min(1).optional(),
  accounts: z.record(z.string().min(1), EmailAccountConfigSchema),
});

export const OpenClawConfigSliceSchema = z.object({
  channels: z
    .object({
      email: EmailChannelConfigSchema.optional(),
    })
    .passthrough(),
});
