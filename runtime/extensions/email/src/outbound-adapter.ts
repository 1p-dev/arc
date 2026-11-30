// Outbound send adapter for the email channel.
//
// This is the seam that lets the agent's `message` tool actually SEND email.
// The host's createPluginHandler (runtime infra/outbound/deliver.ts) returns
// null unless the channel's outbound adapter implements `sendText`; without it
// `message({ channel: "email" })` throws "Outbound not configured for channel:
// email" (which is why agents used to fall back to raw smtplib).
//
// sendText maps the host ChannelOutboundContext onto EmailChannelRuntime.send,
// which goes through the existing nodemailer SMTP transport. sendMedia does the
// same but first resolves the host media URL/path into bytes and attaches it,
// so "email me the report.pdf" works. Both paths cover the operator's own inbox
// AND any sending service's SMTP relay (Brevo/SendGrid/Mailgun/Postmark/SES)
// with no per-provider code.

import type { ChannelOutboundAdapter } from "player-one/plugin-sdk/channel-send-result";
import { createAttachedChannelResultAdapter } from "player-one/plugin-sdk/channel-send-result";
import { claimedPeerId } from "player-one/plugin-sdk/routing";
import { loadWebMedia } from "player-one/plugin-sdk/web-media";
import { getEmailChannelRuntime } from "./channel.js";

type Recipient = { address: string; name?: string; conversation?: string };
type Attachment = { filename: string; contentType: string; content: Buffer | string; cid?: string };

// Most providers cap a message (body + attachments) around 25 MB. Reject larger
// payloads at load time with a clear error rather than letting SMTP bounce them.
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Split a recipient string ("a@example.com, B <b@example.org>; c@example.net") into recipients. */
function parseRecipients(raw: string): Recipient[] {
  return raw
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((tok) => {
      const m = tok.match(/^(.*?)\s*<([^>]+)>$/);
      const recipient: Recipient = m ? { address: m[2]!.trim(), name: m[1]!.trim() || undefined } : { address: tok };
      // `unverified:<address>` is the conversation with a sender who could not
      // be verified (routing/unverified-peer.ts): mail goes to the address,
      // and is threaded and recorded under the unverified conversation.
      const claimed = claimedPeerId(recipient.address);
      return claimed ? { ...recipient, address: claimed, conversation: recipient.address } : recipient;
    });
}

/** Email requires a subject; derive a short, clean one from the body when none is given. */
function defaultSubject(body: string): string {
  const firstLine = (body ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const cleaned = (firstLine ?? "")
    .replace(/^[#>\-*+\s]+/, "")
    .replace(/^\d+[.)]\s+/, "")
    .replace(/[*_`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return "(no subject)";
  }
  const maxLength = 78;
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1).trimEnd()}…` : cleaned;
}

/** Last path/URL segment, used to name an attachment when the loader can't. */
function deriveFilename(mediaUrl: string): string {
  const noQuery = mediaUrl.split(/[?#]/)[0] ?? mediaUrl;
  const base = noQuery.split(/[\\/]/).pop()?.trim();
  return base && base.length > 0 ? base : "attachment";
}

const MB = 1024 * 1024;

/**
 * Every file of one email, loaded under the host's roots and agent file policy
 * (`ctx.mediaLocalRoots`), and refused as a whole, before anything is sent,
 * when together they are over what one message can carry (#93). Loading stops
 * at the first file past the cap, so at most one file over is ever held.
 */
async function loadAttachments(
  mediaUrls: readonly string[],
  localRoots: readonly string[] | undefined,
): Promise<Attachment[]> {
  const attachments: Attachment[] = [];
  let total = 0;
  for (const mediaUrl of mediaUrls) {
    const media = await loadWebMedia(mediaUrl, MAX_ATTACHMENT_BYTES, { localRoots });
    total += media.buffer.length;
    if (total > MAX_ATTACHMENT_BYTES) {
      throw new Error(
        `email: the attachments come to more than the ${MAX_ATTACHMENT_BYTES / MB} MB one email can carry; nothing was sent. Send fewer or smaller files, or a link.`,
      );
    }
    attachments.push({
      filename: media.fileName?.trim() || deriveFilename(mediaUrl),
      contentType: media.contentType || "application/octet-stream",
      content: media.buffer,
    });
  }
  return attachments;
}

/** `![alt](src)` or `![alt](<src>)` with an optional title, as the host writes a workspace picture: an absolute path. */
const BODY_PICTURE = /!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?((?:\s+"[^"\n]*")?)\s*\)/g;

/**
 * The workspace pictures the body names, embedded where they stand: each is read under the same roots and agent file
 * policy as an attachment (a path outside them is refused, and nothing is sent), joins the message as a part with a
 * Content-ID, and the body names it `cid:` so mail apps draw it inline. A plain attachment of the same file is dropped,
 * so it does not arrive twice. Web, `data:` and `cid:` pictures are left as written.
 */
async function embedBodyPictures(
  body: string,
  attachments: Attachment[],
  localRoots: readonly string[] | undefined,
): Promise<{ body: string; attachments: Attachment[] }> {
  const sources = [
    ...new Set(
      [...body.matchAll(BODY_PICTURE)]
        .map((m) => m[2]!)
        .filter((src) => src.startsWith("/") || src.startsWith("file:")),
    ),
  ];
  if (sources.length === 0) return { body, attachments };
  const cids = new Map<string, string>();
  const embedded: Attachment[] = [];
  let total = attachments.reduce(
    (sum, a) => sum + (typeof a.content === "string" ? a.content.length : a.content.length),
    0,
  );
  for (const [index, src] of sources.entries()) {
    const media = await loadWebMedia(src, MAX_ATTACHMENT_BYTES, { localRoots });
    total += media.buffer.length;
    if (total > MAX_ATTACHMENT_BYTES) {
      throw new Error(
        `email: the pictures and attachments come to more than the ${MAX_ATTACHMENT_BYTES / MB} MB one email can carry; nothing was sent. Send fewer or smaller pictures, or a link.`,
      );
    }
    const cid = `picture-${index + 1}@player-one`;
    cids.set(src, cid);
    embedded.push({
      filename: media.fileName?.trim() || deriveFilename(src),
      contentType: media.contentType || "application/octet-stream",
      content: media.buffer,
      cid,
    });
  }
  const sameFile = (a: Attachment, b: Attachment) =>
    a.filename === b.filename &&
    Buffer.isBuffer(a.content) &&
    Buffer.isBuffer(b.content) &&
    a.content.equals(b.content);
  const kept = attachments.filter((a) => !embedded.some((e) => sameFile(a, e)));
  const rewritten = body.replace(BODY_PICTURE, (whole, alt: string, src: string, title: string) =>
    cids.has(src) ? `![${alt}](cid:${cids.get(src)}${title})` : whole,
  );
  return { body: rewritten, attachments: [...kept, ...embedded] };
}

// to/text/accountId are part of the pinned ChannelOutboundContext shape. The
// host also populates subject/cc/bcc at runtime, but the plugin compiles against
// the pinned Player One dist which predates them, so they are read as optional.
type CommonCtx = {
  to: string;
  text: string;
  accountId?: string | null;
  subject?: string;
  cc?: string;
  bcc?: string;
};

/** Shared recipient + subject + cc/bcc resolution for sendText and sendMedia. */
function resolveCommon(ctx: CommonCtx, label: string) {
  const to = parseRecipients(ctx.to);
  if (to.length === 0) throw new Error(`email ${label}: no recipients in \`to\``);
  const accountId = ctx.accountId ?? getEmailChannelRuntime()?.defaultAccountId();
  if (!accountId) throw new Error(`email ${label}: no account id and no default account`);
  const subject = ctx.subject?.trim() || defaultSubject(ctx.text);
  const cc = ctx.cc ? parseRecipients(ctx.cc) : undefined;
  const bcc = ctx.bcc ? parseRecipients(ctx.bcc) : undefined;
  return { to, accountId, subject, cc, bcc };
}

async function sendViaRuntime(input: {
  accountId: string;
  to: Recipient[];
  cc?: Recipient[];
  bcc?: Recipient[];
  subject: string;
  body: string;
  attachments?: Attachment[];
}): Promise<{ messageId: string }> {
  const runtime = getEmailChannelRuntime();
  if (!runtime) throw new Error("email channel runtime not initialised");
  const primary = input.to[0].conversation ?? input.to[0].address;
  // Derive the session key + build the message on each attempt so the lazy
  // start-then-retry below re-derives against a freshly started account.
  const build = () => ({
    sessionKey: runtime.sessionKeyForOutbound(input.accountId, primary),
    to: input.to.map(({ address, name }) => ({ address, ...(name ? { name } : {}) })),
    cc: input.cc && input.cc.length ? input.cc : undefined,
    bcc: input.bcc && input.bcc.length ? input.bcc : undefined,
    subject: input.subject,
    body: input.body,
    attachments: input.attachments && input.attachments.length ? input.attachments : undefined,
  });
  try {
    return await runtime.send(input.accountId, build());
  } catch (err) {
    if (/account not started/.test((err as Error).message)) {
      await runtime.startAccount(input.accountId);
      return await runtime.send(input.accountId, build());
    }
    throw err;
  }
}

export const emailOutbound: ChannelOutboundAdapter = {
  deliveryMode: "direct",
  chunkerMode: "markdown",
  textChunkLimit: 100_000,
  ...createAttachedChannelResultAdapter({
    channel: "email",
    sendText: async (ctx) => {
      const { to, accountId, subject, cc, bcc } = resolveCommon(ctx, "sendText");
      const mail = await embedBodyPictures(ctx.text, [], ctx.mediaLocalRoots);
      const outcome = await sendViaRuntime({ accountId, to, cc, bcc, subject, ...mail });
      return { messageId: outcome.messageId };
    },
    // Resolve the host media URL/path into bytes and send it as an SMTP
    // attachment. loadWebMedia enforces localRoots, so an agent can only attach
    // files under its own scoped roots -- never arbitrary host files (e.g.
    // 1p.json). The caption (ctx.text) becomes the body. We import the
    // exposed `web-media` subpath, not `outbound-media`, because only subpaths
    // listed in the host package's exports resolve for an external plugin.
    sendMedia: async (ctx) => {
      const mediaUrl = ctx.mediaUrl;
      if (!mediaUrl) throw new Error("email sendMedia: no media url to attach");
      const { to, accountId, subject, cc, bcc } = resolveCommon(ctx, "sendMedia");
      const attachments = await loadAttachments([mediaUrl], ctx.mediaLocalRoots);
      const mail = await embedBodyPictures(ctx.text, attachments, ctx.mediaLocalRoots);
      const outcome = await sendViaRuntime({ accountId, to, cc, bcc, subject, ...mail });
      return { messageId: outcome.messageId };
    },
    // Several files are one email with every one attached and the body once
    // (#93); one call per file sent the body with the first and an empty email
    // for each of the rest.
    sendMediaList: async (ctx) => {
      if (ctx.mediaUrls.length === 0) {
        throw new Error("email sendMediaList: no media urls to attach");
      }
      const { to, accountId, subject, cc, bcc } = resolveCommon(ctx, "sendMediaList");
      const attachments = await loadAttachments(ctx.mediaUrls, ctx.mediaLocalRoots);
      const mail = await embedBodyPictures(ctx.text, attachments, ctx.mediaLocalRoots);
      const outcome = await sendViaRuntime({ accountId, to, cc, bcc, subject, ...mail });
      return { messageId: outcome.messageId };
    },
  }),
};
