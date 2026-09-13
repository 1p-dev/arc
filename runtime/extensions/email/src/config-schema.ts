import { z } from "zod";

export const SecretRefSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("env"), name: z.string().min(1) }),
  z.object({ type: z.literal("file"), path: z.string().min(1) }),
  z.object({ type: z.literal("exec"), cmd: z.string().min(1), timeoutMs: z.number().int().positive().optional() }),
]);

// The gateway's canonical SecretRef shape ({source, provider?, id}), vault
// included. The gateway resolves these into plaintext strings in the runtime
// config snapshot before this plugin's config is consumed, so an account
// normally sees a string here. The shape stays accepted so a config that
// reaches this plugin unresolved parses cleanly and fails at account start
// with a per-account credential message instead of invalidating the whole
// channel (#501).
export const GatewaySecretRefSchema = z.object({
  source: z.enum(["env", "file", "exec", "vault"]),
  provider: z.string().min(1).optional(),
  id: z.string().min(1),
});

// Everything an account password field accepts: a resolved plaintext string
// (empty string means the gateway disabled an unavailable credential), the
// plugin's legacy refs, or the gateway's canonical refs.
export const SecretInputSchema = z.union([z.string(), SecretRefSchema, GatewaySecretRefSchema]);

// A stable reference to a mailbox connection the gateway owns (the connections
// tool's `connectionRef`). It carries no credential material; the gateway
// projects a short-lived access token from it when the account signs in.
export const EmailConnectionRefSchema = z.object({
  source: z.literal("connection"),
  provider: z.literal("easy"),
  adapter: z.literal("microsoft-365"),
  id: z.string().min(1).max(200),
});

// How the account signs in to IMAP and SMTP. `password` is the classic pair
// (app password in the `pass` slots). `oauth2` signs in with XOAUTH2 using a
// token from the named connection, and the `pass` slots are not used.
export const EmailAuthConfigSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("password") }),
  z.object({
    mode: z.literal("oauth2"),
    provider: z.literal("microsoft-365"),
    connectionRef: EmailConnectionRefSchema,
  }),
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
    // Required in password mode (enforced on the account), unused in oauth2 mode.
    pass: SecretInputSchema.optional(),
    pollIntervalMs: z.number().int().positive().default(20000),
    useIdle: z.boolean().default(true),
    // How often to break and re-issue IDLE while watching the folder.
    //
    // RFC 2177 lets a client hold IDLE for 29 minutes, and almost nothing in
    // a real path tolerates that: providers reap quiet connections, NAT and
    // firewall conntrack drop idle flows, and the IMAP client itself gives up
    // on a silent socket after five minutes and breaks IDLE to send a NOOP.
    // A DONE/IDLE round trip comfortably inside all of those keeps the
    // connection watched instead of cycling (#673). Two minutes costs one
    // round trip per account per two minutes.
    idleRefreshMs: z.number().int().positive().default(120000),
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

export const EmailInboundConfigSchema = z.discriminatedUnion("mode", [ImapInboundSchema, WebhookInboundSchema]);

export const EmailOutboundConfigSchema = z.object({
  smtp: z.object({
    host: z.string().min(1),
    port: z.number().int().positive().default(465),
    secure: z.boolean().default(true),
    user: z.string().min(1),
    // Required in password mode (enforced on the account), unused in oauth2 mode.
    pass: SecretInputSchema.optional(),
  }),
  replyToMode: z.enum(["thread", "new", "inbound-from"]).default("thread"),
  from: z.string().min(1),
});

const PASSWORD_REQUIRED = "pass is required when auth.mode is password";

export const EmailAccountConfigSchema = z
  .object({
    address: z.string().email(),
    displayName: z.string().default(""),
    auth: EmailAuthConfigSchema.default({ mode: "password" }),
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
  })
  .superRefine((account, ctx) => {
    if (account.auth.mode !== "password") {
      return;
    }
    if (account.inbound?.mode === "imap" && account.inbound.imap.pass === undefined) {
      ctx.addIssue({ code: "custom", path: ["inbound", "imap", "pass"], message: PASSWORD_REQUIRED });
    }
    if (account.outbound.smtp.pass === undefined) {
      ctx.addIssue({ code: "custom", path: ["outbound", "smtp", "pass"], message: PASSWORD_REQUIRED });
    }
  });

export const EmailChannelConfigSchema = z.object({
  defaultAccount: z.string().min(1).optional(),
  accounts: z.record(z.string().min(1), EmailAccountConfigSchema),
});

// Channel-level shape with opaque accounts, for the lenient per-account parse:
// when the full parse fails, each account is validated on its own so one bad
// account degrades itself instead of taking the whole channel down (#501).
export const EmailChannelShellSchema = z.object({
  defaultAccount: z.string().min(1).optional(),
  accounts: z.record(z.string().min(1), z.unknown()),
});

export const OpenClawConfigSliceSchema = z.object({
  channels: z
    .object({
      email: EmailChannelConfigSchema.optional(),
    })
    .passthrough(),
});
