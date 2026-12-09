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
  provider: z.literal("player-one"),
  adapter: z.enum(["microsoft-365", "google-workspace"]),
  id: z.string().min(1).max(200),
});

// How the account signs in to IMAP and SMTP. `password` is the classic pair
// (app password in the `pass` slots). `oauth2` signs in with XOAUTH2 using a
// token from the named connection, and the `pass` slots are not used.
export const EmailAuthConfigSchema = z
  .discriminatedUnion("mode", [
    z.object({ mode: z.literal("password") }),
    z.object({
      mode: z.literal("oauth2"),
      provider: z.enum(["microsoft-365", "google-workspace"]),
      connectionRef: EmailConnectionRefSchema,
    }),
  ])
  .refine(
    // The provider says how to sign in, and the reference which connection to sign in with: one
    // provider's sign-in with another's connection is a config that can only fail.
    (auth) => auth.mode !== "oauth2" || auth.provider === auth.connectionRef.adapter,
    { message: "auth.provider must match the connection reference's adapter", path: ["provider"] },
  );

const RateBucketSchema = z.object({
  count: z.number().int().positive(),
  windowMs: z.number().int().positive(),
});

/**
 * How an account treats an inbound message no flow claimed.
 *
 *   "agent"  the message becomes an agent turn in the per-sender chat.
 *   "none"   no agent turn and no chat; observers (flows with an observing
 *            trigger) still see it.
 */
export const InboundUnclaimedSchema = z.enum(["agent", "none"]).optional();

/**
 * The options added beside the original filter block are all OPTIONAL rather
 * than defaulted, and absent means off. An account written before they existed
 * parses to exactly the filter set it had, with no new gate switched on, which
 * is the whole invariant: nothing changes until the operator changes it.
 *
 * SPF and DKIM enforcement tiers. They read the same parsed Authentication-
 * Results the DMARC gate reads, and they gate the same way:
 *   off       accept everything, pass the result through (default)
 *   not-fail  reject only an explicit fail (spf: fail or softfail)
 *   strict    require pass
 *
 * Both stay off by default. A domain that publishes neither record produces
 * "none", which "not-fail" accepts and "strict" rejects.
 */
export const AuthRequirementSchema = z.enum(["off", "not-fail", "strict"]).optional();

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
  // Sender trust: the DMARC verdict an allowlisted sender's mail must meet for
  // its From to count as that sender (owner authority included). Unlike
  // requireDmarc it drops nothing: mail that misses it is delivered as before,
  // to the agent and to flows, but as from an unverified sender. Same tiers as
  // requireDmarc, read from the topmost Authentication-Results only; an
  // `arc=pass` there (the receiving server vouching for a forwarding hop)
  // stands in for a failed DMARC. ON by default, deliberately: "not-fail"
  // changes nothing for a domain with no DMARC record ("none"). Optional so
  // every account written before it still parses to the same shape; ABSENT
  // MEANS "not-fail" (`resolveSenderTrustRequirement`), unlike the options
  // above whose absence means off.
  trustRequiresDmarc: z.enum(["off", "not-fail", "quarantine", "strict"]).optional(),
  // The authserv-id your receiving server writes at the start of its
  // Authentication-Results (Gmail: "mx.google.com"). When set, the topmost
  // header must carry it, or the sender counts as unverified. A webhook
  // account needs it for sender trust to apply at all: a relay's message may
  // carry no header of its own, and then the topmost one is the sender's.
  authServId: z.string().trim().min(1).optional(),
  // ARC sealers trusted to vouch for forwarded mail whose DMARC broke on the
  // way: the `d=` of the newest ARC-Seal before the receiving server, matched
  // with its subdomains. Their seal counts only when the receiving server's
  // ARC check passed and the sealer recorded DMARC pass at its own hop.
  // Absent means Google and Microsoft 365 ("google.com", "microsoft.com");
  // an empty list trusts no sealer.
  trustedArcSealers: z.array(z.string().trim().min(1)).optional(),
  // SPF and DKIM gates, same shape and the same parsed auth results as DMARC.
  requireSpf: AuthRequirementSchema,
  requireDkim: AuthRequirementSchema,
  rejectAutoSubmitted: z.boolean().default(true),
  rejectListUnsubscribe: z.boolean().default(false),
  // Mail from an address that cannot receive a reply. Matches the sender's
  // local part against no-reply, noreply, do-not-reply and donotreply.
  rejectNoReply: z.boolean().optional(),
  // Mailing-list and bulk traffic: Precedence: bulk/junk/list, or a List-Id
  // header. Separate from rejectAutoSubmitted, which reads Auto-Submitted.
  rejectBulk: z.boolean().optional(),
  // Sender allowlist. Entries are addresses ("alice@example.com") or whole
  // domains ("@example.com"). Empty means every sender is allowed in.
  allowFrom: z.array(z.string()).default([]),
  // Sender blocklist, same entry forms. Evaluated after allowFrom, so an
  // allowlisted sender that is also blocked is rejected: first reject wins.
  blockFrom: z.array(z.string()).optional(),
  // At least one of these regexes must match the subject. Empty means no
  // subject requirement.
  requireSubject: z.array(z.string()).optional(),
  blockSubject: z.array(z.string()).default([]),
  blockBody: z.array(z.string()).default([]),
  // Reject a body larger than this many kilobytes. 0 or absent means no cap.
  maxBodyKb: z.number().int().nonnegative().optional(),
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
  unclaimed: InboundUnclaimedSchema,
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
  unclaimed: InboundUnclaimedSchema,
  webhook: z.object({
    provider: z.enum(["postmark", "mailgun", "ses", "gmail-pubsub", "generic"]),
    signingSecret: SecretRefSchema.optional(),
    path: z.string().min(1),
  }),
});

export const EmailInboundConfigSchema = z.discriminatedUnion("mode", [ImapInboundSchema, WebhookInboundSchema]);

export const EmailOutboundConfigSchema = z.object({
  // Required for SMTP accounts (enforced on the account below); optional for
  // Google Workspace oauth2 accounts, which send through the Gmail HTTPS API.
  smtp: z
    .object({
      host: z.string().min(1),
      port: z.number().int().positive().default(465),
      secure: z.boolean().default(true),
      user: z.string().min(1),
      // Required in password mode (enforced on the account), unused in oauth2 mode.
      pass: SecretInputSchema.optional(),
    })
    .optional(),
  replyToMode: z.enum(["thread", "new", "inbound-from"]).default("thread"),
  from: z.string().min(1),
});

const PASSWORD_REQUIRED = "pass is required when auth.mode is password";
const SMTP_REQUIRED = "smtp is required unless auth uses a Google Workspace connection";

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
    const usesGmailApi = account.auth.mode === "oauth2" && account.auth.provider === "google-workspace";
    if (!usesGmailApi && account.outbound.smtp === undefined) {
      ctx.addIssue({ code: "custom", path: ["outbound", "smtp"], message: SMTP_REQUIRED });
    }
    if (account.auth.mode !== "password") {
      return;
    }
    if (account.inbound?.mode === "imap" && account.inbound.imap.pass === undefined) {
      ctx.addIssue({ code: "custom", path: ["inbound", "imap", "pass"], message: PASSWORD_REQUIRED });
    }
    if (account.outbound.smtp !== undefined && account.outbound.smtp.pass === undefined) {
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

export const PlayerOneConfigSliceSchema = z.object({
  channels: z
    .object({
      email: EmailChannelConfigSchema.optional(),
    })
    .passthrough(),
});
