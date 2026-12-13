/**
 * Trigger matching: does an inbound channel event match a flow's declared
 * trigger, is a subscription covered by an issued ingress contract, and what
 * canonical payload does a channel message become.
 *
 * Split out of `plugin/src/flowTriggerRuntime.ts` on 2026-08-30. The half that
 * stayed behind is the half that needs the plugin api: `registerFlowTriggerGateway`
 * registers runtime methods, and `fireCompiledTrigger` threads `api` through to
 * `requestFlowRunHealing`. Everything here is decidable from its arguments plus
 * the build and trigger stores, which is why it can live in the runtime while
 * they cannot yet.
 *
 * `buildChannelMessageTriggerInput` is the single source of truth for the
 * trigger input payload -- real inbound, the two dispatch RPCs and the
 * flow_triggers_fire tool all canonicalise through it, so a flow's validator
 * sees one shape whatever fired it.
 */
import { isSamePath } from "../../canon/paths.js";
import { getEndpointByName } from "../../infra/webhook-endpoints.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { verifyIssuedFlowActivationReadinessReport } from "../builds/readiness-registry.js";
import { computeFlowSourceHash, getLatestSuccessfulFlowBuild } from "../builds/registry.js";
import { findChannelByAddress } from "../runtime/contacts.js";
import {
  flowTriggerRequiresStagedActivation,
  type FlowTriggerRuntimeState,
  type FlowTriggerSubscription,
} from "../store/trigger-registry.js";
import {
  isBotChannelMessage,
  isSelfEchoChannelMessage,
  subscriptionAllowsBotMessages,
} from "./channel-trigger-guards.js";
import {
  digestFlowdownIngressContract,
  isWildcardSenderSet,
  parseFlowdownIngressContract,
  type FlowdownIngressExpectation,
} from "./contract.js";
import {
  genericWebhookSubscriptionCanDispatch,
  webhookSubscriptionCoveredByIngressExpectation,
  webhookSubscriptionName,
} from "./webhook-scope.js";

export function normaliseMessageReceivedEvent(event: unknown, context: unknown): Record<string, unknown> | null {
  const eventObject = isPlainObject(event) ? event : {};
  const contextObject = isPlainObject(context) ? context : {};
  const metadata = isPlainObject(eventObject.metadata) ? eventObject.metadata : {};

  const channel = firstString(
    eventObject.channel,
    contextObject.channelId,
    metadata.originatingChannel,
    metadata.provider,
    metadata.surface,
    metadata.channel,
  );
  if (!channel) {
    return null;
  }

  const text = firstString(eventObject.content, eventObject.text, eventObject.body, eventObject.transcript);
  const conversationId = firstString(
    eventObject.conversationId,
    contextObject.conversationId,
    metadata.conversationId,
    metadata.chatId,
    metadata.originatingTo,
    metadata.to,
  );
  const senderId = firstString(eventObject.senderId, metadata.senderId, eventObject.from);
  // The address the message was delivered TO. Distinct from `conversationId` on
  // email, where it is our own mailbox; the email chatId compatibility path in
  // chatIdMatches needs it, and it was previously only reachable through `raw`.
  const to = firstString(eventObject.to, metadata.to, metadata.originatingTo);
  const messageId = firstString(eventObject.messageId, metadata.messageId);
  const accountId = firstString(eventObject.accountId, contextObject.accountId, metadata.accountId);
  const threadId = firstString(eventObject.threadId, metadata.threadId);
  const isGroup = asBoolean(eventObject.isGroup) ?? asBoolean(metadata.isGroup);
  const isFromBot =
    asBoolean(eventObject.isFromBot) ??
    asBoolean(metadata.isFromBot) ??
    asBoolean(eventObject.senderIsBot) ??
    asBoolean(metadata.senderIsBot);
  const fromMe = asBoolean(eventObject.fromMe) ?? asBoolean(metadata.fromMe);
  const timestamp = firstFiniteNumber(eventObject.timestamp, metadata.timestamp);

  return {
    channel,
    accountId,
    chatId: conversationId,
    conversationId,
    senderId,
    to,
    messageId,
    messageType: text ? "text" : "unknown",
    text,
    threadId,
    isGroup,
    ...(isFromBot !== undefined ? { isFromBot } : {}),
    ...(fromMe !== undefined ? { fromMe } : {}),
    timestamp,
    raw: eventObject,
  };
}

export function findShadowingGatewayWebhookName(subscription: FlowTriggerSubscription): string | null {
  const name = webhookSubscriptionName(subscription);
  if (!name || !genericWebhookSubscriptionCanDispatch(subscription, name)) {
    return null;
  }
  if (name === "wake" || name === "agent") {
    return name;
  }
  try {
    return getEndpointByName(name) ? name : null;
  } catch {
    return null;
  }
}

export function assertFlowTriggerActivationReady(params: {
  subscription: FlowTriggerSubscription;
  state: FlowTriggerRuntimeState;
  readinessReportId: unknown;
  ingress: unknown;
  now?: number;
}): void {
  if (params.state !== "active") {
    return;
  }
  const shadowedWebhookName = findShadowingGatewayWebhookName(params.subscription);
  if (shadowedWebhookName) {
    throw new Error(
      `webhook_name_collision: webhook name '${shadowedWebhookName}' is already owned by the gateway webhook registry; choose a different webhook name so this flow trigger is not shadowed.`,
    );
  }
  // Activating a trigger whose flow has no accepted build arms a schedule
  // that fires into the void on every slot. Refuse up front, on every path,
  // naming the one next step; flow_build re-registers the flow's triggers
  // once a build is accepted.
  const build = getLatestSuccessfulFlowBuild({
    workspaceId: params.subscription.workspaceId,
    flowName: params.subscription.flowName,
  });
  if (!build) {
    throw new Error(
      `no_build: flow '${params.subscription.flowName}' has no accepted compiled build, so its triggers cannot run. Compile and accept the flow (flow_build); the accepted build registers its triggers.`,
    );
  }
  if (!build.artifactAvailable) {
    throw new Error(
      `artifact_missing: accepted build ${build.id} for flow '${params.subscription.flowName}' no longer has artifact files on disk. Recompile the flow (flow_build).`,
    );
  }
  if (!flowTriggerRequiresStagedActivation(params.subscription)) {
    return;
  }

  // #655. Staged activation readiness attests EXTERNAL admission: that a
  // channel account will let the sender through, that a webhook route exists
  // and authenticates. An internal event type -- `workspace.file_written`, a
  // flow provider's own `zendesk.ticket.created` -- has no such admission to
  // attest, and the ingress contract cannot even describe it (its parser admits
  // channel and webhook only), so demanding a report here left the trigger
  // permanently disabled with no valid input that could free it. What gates an
  // internal trigger is its accepted build, and the source freshness the
  // external arm demands applies just as much -- refused by its own name,
  // because no readiness report is involved in this one.
  if (flowTriggerDeclaresInternalEventIngress(params.subscription)) {
    const freshness = activationBuildFreshness(build, params.subscription);
    if (!freshness.ok) {
      throw new Error(
        "activation_build_stale: the accepted build does not match the trigger's current source and path. Recompile the flow (flow_build).",
      );
    }
    return;
  }

  if (typeof params.readinessReportId !== "string" || !params.readinessReportId.trim()) {
    throw new Error(
      "activation_readiness_required: external ingress stays disabled until flowdown_check_readiness phase=activation issues a ready report",
    );
  }

  const freshness = activationBuildFreshness(build, params.subscription);
  if (!freshness.ok) {
    throw new Error(
      freshness.reason === "no_build_source_hash"
        ? "activation_readiness_stale: the external trigger has no current accepted build with an available artifact"
        : "activation_readiness_stale: the accepted build does not match the trigger's current source and path",
    );
  }
  const currentSourceHash = freshness.sourceHash;

  let ingress: FlowdownIngressExpectation[];
  try {
    ingress = parseFlowdownIngressContract(params.ingress);
  } catch (error) {
    throw new Error(`activation_readiness_contract_invalid: ${(error as Error).message}`, { cause: error });
  }
  if (!ingress.some((expectation) => activationIngressMatchesSubscription(expectation, params.subscription))) {
    throw new Error(
      "activation_readiness_contract_mismatch: the supplied ingress contract does not cover this trigger subscription",
    );
  }

  const verification = verifyIssuedFlowActivationReadinessReport({
    reportId: params.readinessReportId,
    sourceHash: currentSourceHash,
    buildId: build.id,
    flowPath: params.subscription.flowPath,
    workspaceId: params.subscription.workspaceId,
    ingressContractDigest: digestFlowdownIngressContract(ingress),
    requireFresh: true,
    now: params.now,
  });
  if (!verification.ok) {
    throw new Error(`${verification.reason}: ${verification.message}`);
  }
}

function activationIngressMatchesSubscription(
  expectation: FlowdownIngressExpectation,
  subscription: FlowTriggerSubscription,
): boolean {
  return flowTriggerSubscriptionCoveredByIngressContract(subscription, expectation);
}

/**
 * Is the accepted build still the build for the source on disk?
 *
 * One owner for the question both activation arms ask, so they cannot drift;
 * each keeps its own sentence, because "stale readiness report" and "stale
 * build" are different things to tell an agent.
 */
function activationBuildFreshness(
  build: { sourceHash: string | null; flowPath: string },
  subscription: FlowTriggerSubscription,
): { ok: true; sourceHash: string } | { ok: false; reason: "no_build_source_hash" | "source_moved" } {
  if (!build.sourceHash) {
    return { ok: false, reason: "no_build_source_hash" };
  }
  const currentSourceHash = computeFlowSourceHash(subscription.flowPath);
  if (
    !currentSourceHash ||
    build.sourceHash !== currentSourceHash ||
    !samePath(build.flowPath, subscription.flowPath)
  ) {
    return { ok: false, reason: "source_moved" };
  }
  return { ok: true, sourceHash: currentSourceHash };
}

/**
 * Does this subscription's declaration name an INTERNAL event type -- one no
 * channel adapter delivers and no webhook route receives, so there is no
 * external admission for `flowdown_check_readiness` to attest?
 *
 * Positive and narrow on purpose (#655). It answers true only for a row that
 * actually names an event type which is neither of the two the ingress contract
 * can cover, and carries no channel or webhook marker anywhere. Everything else
 * -- a prose-only row whose sentence describes an inbound email, a poller, an
 * unrecognised shape -- stays on the external arm and keeps needing a report,
 * because a row we cannot read is not a row we can call internal.
 *
 * What still gates an internal trigger is where it comes from: a flow provider
 * must be approved and active before `emitProviderEvent` dispatches to it, and
 * nothing else in the runtime publishes onto that path at all.
 */
export function flowTriggerDeclaresInternalEventIngress(subscription: FlowTriggerSubscription): boolean {
  const declaration = isPlainObject(subscription.declaration) ? subscription.declaration : {};
  const filter = isPlainObject(declaration.filter) ? declaration.filter : {};
  const type = firstString(subscription.type, declaration.type)?.toLowerCase();
  const kind = firstString(declaration.kind)?.toLowerCase();
  if (type !== "event") {
    return false;
  }
  if (kind === "webhook" || kind === "poller" || kind === "channel") {
    return false;
  }
  const eventType = firstString(declaration.eventType)?.toLowerCase();
  if (!eventType || eventType === "channel.message" || eventType === "webhook.fired") {
    return false;
  }
  const ingressSource = firstString(declaration.source, filter.source)?.toLowerCase();
  if (ingressSource === "channel" || ingressSource === "webhook") {
    return false;
  }
  return !firstString(declaration.channel, filter.channel);
}

export function flowTriggerSubscriptionCoveredByIngressContract(
  subscription: FlowTriggerSubscription,
  expectation: FlowdownIngressExpectation,
): boolean {
  if (expectation.kind === "channel") {
    const eventType = firstString(subscription.declaration.eventType)?.toLowerCase();
    const filter = isPlainObject(subscription.declaration.filter) ? subscription.declaration.filter : {};
    if (eventType !== "channel.message" || firstString(filter.source)?.toLowerCase() !== "channel") {
      return false;
    }
    if (!exactConstraint(filter.channel, expectation.channel, true)) {
      return false;
    }
    if (!exactConstraint(filter.accountId, expectation.accountId, false)) {
      return false;
    }

    const allowedSenders = stringValues(filter.from);
    if (isWildcardSenderSet(expectation.senderIds)) {
      // A sealed wildcard contract defers sender policy to the adapter: it
      // covers `from: ["*"]` and any narrower explicit list. The manifest must
      // still declare its execution allowlist — an omitted `from` stays
      // uncoverable.
      if (allowedSenders.length === 0) {
        return false;
      }
    } else if (allowedSenders.length === 0 || allowedSenders.includes("*")) {
      return false;
    } else {
      const expectedSenders = new Set(expectation.senderIds.map(canonicalAddressToken));
      if (allowedSenders.some((senderId) => !expectedSenders.has(canonicalAddressToken(senderId)))) {
        return false;
      }
    }
    if (
      !optionalConstraintIsSubset(
        firstString(filter.chatId, filter.conversationId),
        expectation.conversationId,
        canonicalAddressToken,
      )
    ) {
      return false;
    }
    return optionalConstraintIsSubset(firstString(filter.messageType), expectation.messageType, (value) =>
      value.toLowerCase(),
    );
  }

  return webhookSubscriptionCoveredByIngressExpectation(subscription, expectation);
}

function stringValues(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
    : [];
}

function exactConstraint(value: unknown, expected: string, lowerCase: boolean): boolean {
  const actual = firstString(value);
  if (!actual || actual === "*") {
    return false;
  }
  return lowerCase ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
}

function optionalConstraintIsSubset(
  actualValue: string | undefined,
  expectedValue: string | undefined,
  normalise: (value: string) => string,
): boolean {
  if (actualValue === "*") {
    return false;
  }
  if (!expectedValue) {
    return true;
  }
  if (!actualValue) {
    return false;
  }
  return normalise(actualValue) === normalise(expectedValue);
}

/**
 * One accepted build's path against one trigger row's path.
 *
 * Both are PERSISTED and they are written by different writers at different
 * times: since 2026-09-14 the build row stores the flow's real location, while
 * a trigger row registered earlier still carries the spelling it was given. On
 * an alias-rooted host a byte comparison reads those as two flows, and
 * `flow_triggers_set_state {state:"active"}` refuses an entirely healthy build
 * with activation_readiness_stale. The canon API answers where the paths land.
 */
function samePath(left: string, right: string): boolean {
  return isSamePath(left, right);
}

// Exported for unit tests (platform-tests/unit/flowdown-channel-jid-match.test.ts).
// It is otherwise an internal of dispatchChannelEvent.
export function channelEventMatches(subscription: FlowTriggerSubscription, message: Record<string, unknown>): boolean {
  if (isSelfEchoChannelMessage(message)) {
    return false;
  }
  if (isBotChannelMessage(message) && !subscriptionAllowsBotMessages(subscription.declaration)) {
    return false;
  }
  const filter = isPlainObject(subscription.declaration.filter)
    ? subscription.declaration.filter
    : inferChannelFilterFromTriggerText(subscription.declaration);
  if (!hasUsableChannelFilter(filter)) {
    return false;
  }
  const source = typeof filter.source === "string" ? filter.source.trim().toLowerCase() : "";
  if (source && source !== "channel") {
    return false;
  }
  const expectedChannel = typeof filter.channel === "string" ? filter.channel : null;
  const expectedAccountId = typeof filter.accountId === "string" ? filter.accountId : null;
  const expectedChatId = firstString(filter.chatId, filter.conversationId) ?? null;
  const expectedType = typeof filter.messageType === "string" ? filter.messageType : null;
  if (expectedChannel && expectedChannel !== "*" && message.channel !== expectedChannel) {
    return false;
  }
  if (expectedAccountId && expectedAccountId !== "*" && message.accountId !== expectedAccountId) {
    return false;
  }
  if (expectedChatId && expectedChatId !== "*" && !chatIdMatches(expectedChatId, message)) {
    return false;
  }
  if (expectedType && expectedType !== "*" && message.messageType !== expectedType) {
    return false;
  }
  if (Array.isArray(filter.from) && filter.from.length > 0 && !filter.from.includes("*")) {
    const allowedRaw = filter.from.filter((entry): entry is string => typeof entry === "string");
    const sender = textFromUnknown(message.senderId ?? "");
    const allowed = new Set(allowedRaw);
    if (!allowed.has(sender)) {
      // WhatsApp (and similar) deliver senderId as a JID (`<e164>@s.whatsapp.net`,
      // no leading "+"), but operators author `from` allowlists as bare E.164
      // numbers, usually with a "+". Fall back to a canonicalised compare so the
      // allowlist actually gates the JID on the wire. See #140.
      const senderCanon = canonicalAddressToken(sender);
      const allowedCanon = new Set(allowedRaw.map(canonicalAddressToken));
      if (!senderCanon || !allowedCanon.has(senderCanon)) {
        return false;
      }
    }
  }
  const text = typeof message.text === "string" ? message.text : "";
  const exactText = typeof filter.text === "string" ? filter.text : null;
  if (exactText && !matchesTextFilter(exactText, text)) {
    return false;
  }
  const regex = typeof filter.textRegex === "string" ? filter.textRegex : null;
  if (regex) {
    try {
      if (!new RegExp(regex, "i").test(text)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function inferChannelFilterFromTriggerText(declaration: Record<string, unknown>): Record<string, unknown> {
  const text = firstString(declaration.eventText, declaration.description, declaration.triggerText) ?? "";
  const lower = text.toLowerCase();
  const channel = inferChannelName(lower);
  if (channel) {
    return {
      source: "channel",
      channel,
      messageType: lower.includes("message") || lower.includes("text") ? "text" : undefined,
    };
  }
  if (/\b(any|all)\s+(inbound\s+)?(channel|conversation|chat)\s+messages?\b/.test(lower)) {
    return { source: "channel", channel: "*" };
  }
  const mentionsMessageReceipt =
    /\b(incoming|inbound|new|received|receive[sd]?)\b/.test(lower) &&
    /\b(messages?|texts?|chat|conversation)\b/.test(lower);
  const mentionsExternalChannel =
    /\b(external\s+channel|channel|chat|conversation|person|people|user|customer|sender)\b/.test(lower);
  if (mentionsMessageReceipt && mentionsExternalChannel) {
    return { source: "channel", channel: "*", messageType: "text" };
  }
  return {};
}

function inferChannelName(text: string): string | undefined {
  if (/\btelegram\b/.test(text)) {
    return "telegram";
  }
  if (/\bslack\b/.test(text)) {
    return "slack";
  }
  if (/\bwhats\s*app\b|\bwhatsapp\b/.test(text)) {
    return "whatsapp";
  }
  if (/\bweb\s*chat\b|\bwebchat\b/.test(text)) {
    return "webchat";
  }
  if (/\bemail\b|\be-mail\b/.test(text)) {
    return "email";
  }
  return undefined;
}

/**
 * Address-domain suffixes used by messaging channels that carry the routing
 * address inline (WhatsApp JIDs and friends). We only collapse the `@…` suffix
 * for these known domains so that e-mail addresses — where the domain is
 * significant — never get stripped (two distinct mailboxes at the same
 * domain must not collapse into one).
 */
const MESSAGING_ADDRESS_DOMAINS = new Set(["s.whatsapp.net", "g.us", "c.us", "lid", "broadcast", "newsletter"]);

/**
 * Reduce a channel address (chatId, conversationId or a `from` allowlist entry)
 * to a comparable token so the same participant matches regardless of the form
 * each side happens to hold:
 *   - strip a `<channel>:` routing prefix (`telegram:555000123` -> `555000123`)
 *   - strip a WhatsApp/JID address domain (`3569…@s.whatsapp.net` -> `3569…`)
 *   - drop a leading `+` so E.164 written with or without it reconciles
 * WhatsApp is the motivating case (#140): the bridge delivers `<e164>@s.whatsapp.net`
 * with no `+`, while operators author filters as `+<e164>`.
 */
function canonicalAddressToken(address: string): string {
  let addr = address.trim();
  if (!addr) {
    return addr;
  }
  const colon = addr.indexOf(":");
  if (colon > 0 && /^[a-z0-9_-]+$/i.test(addr.slice(0, colon))) {
    addr = addr.slice(colon + 1);
  }
  const at = addr.lastIndexOf("@");
  if (at > 0 && MESSAGING_ADDRESS_DOMAINS.has(addr.slice(at + 1).toLowerCase())) {
    addr = addr.slice(0, at);
  }
  if (addr.startsWith("+")) {
    addr = addr.slice(1);
  }
  return addr;
}

/**
 * Match an expected chatId against a normalised inbound message.
 *
 * Channel adapters deliver `chatId`/`conversationId` as `<channel>:<id>`
 * (e.g. `telegram:555000123`), but flow manifest filters often store the
 * bare id (`555000123`). Accept any of: exact match, prefix-stripped
 * match, or expected-prefix-added match — so the dispatcher matches in
 * either direction regardless of which form the compiler wrote. WhatsApp
 * additionally delivers a JID (`<e164>@s.whatsapp.net`); the canonical-token
 * compare reconciles that against a bare-E.164 filter (#140).
 */
function chatIdMatches(expected: string, message: Record<string, unknown>): boolean {
  const candidates = [message.chatId, message.conversationId]
    .map((v) => (typeof v === "string" ? v : ""))
    .filter(Boolean);
  // Email compatibility. Its `conversationId` used to be the mailbox the mail
  // was delivered to (ours) rather than the correspondent, so a filter authored
  // against the old payload holds our own address and would stop matching once
  // the payload started reporting the sender. Accept the account address as
  // well, which keeps both generations of filter working. Email only: on every
  // other channel `to` is a genuinely different conversation, and accepting it
  // would quietly widen unrelated filters.
  if (typeof message.channel === "string" && message.channel.toLowerCase() === "email") {
    const accountAddress = typeof message.to === "string" ? message.to.trim() : "";
    if (accountAddress) {
      candidates.push(accountAddress);
    }
  }
  if (candidates.length === 0) {
    return false;
  }

  const channelPrefix = typeof message.channel === "string" && message.channel ? `${message.channel}:` : null;
  const expectedBare = expected.includes(":") ? expected.slice(expected.indexOf(":") + 1) : expected;
  const expectedWithPrefix = channelPrefix ? `${channelPrefix}${expectedBare}` : expected;
  const expectedCanon = canonicalAddressToken(expected);

  for (const candidate of candidates) {
    if (candidate === expected) {
      return true;
    }
    if (candidate === expectedBare) {
      return true;
    }
    if (candidate === expectedWithPrefix) {
      return true;
    }
    const candidateBare = candidate.includes(":") ? candidate.slice(candidate.indexOf(":") + 1) : candidate;
    if (candidateBare === expectedBare) {
      return true;
    }
    if (expectedCanon && canonicalAddressToken(candidate) === expectedCanon) {
      return true;
    }
  }
  return false;
}

function hasUsableChannelFilter(filter: Record<string, unknown>): boolean {
  if (typeof filter.channel === "string" && filter.channel.trim()) {
    return true;
  }
  if (typeof filter.accountId === "string" && filter.accountId.trim()) {
    return true;
  }
  if (typeof filter.chatId === "string" && filter.chatId.trim()) {
    return true;
  }
  if (Array.isArray(filter.from) && filter.from.some((entry) => typeof entry === "string" && entry.trim())) {
    return true;
  }
  if (typeof filter.text === "string" && filter.text.trim()) {
    return true;
  }
  if (typeof filter.textRegex === "string" && filter.textRegex.trim()) {
    return true;
  }
  return false;
}

function matchesTextFilter(filterText: string, text: string): boolean {
  if (!filterText.includes("*") && !filterText.includes("?")) {
    return text === filterText;
  }
  const escaped = filterText
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(text);
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return undefined;
}

/**
 * Lift email-style header lines out of the inbound message text into
 * structured envelope fields. The email channel adapter prepends a
 * "Subject: ... / From: ... / Auth: ..." block to the body so chat-
 * style consumers can see those fields; flow triggers want them as
 * structured payload.message.{subject,from,auth} instead of having
 * to parse text. Idempotent and harmless for channels that don't use
 * the convention — non-matching messages pass through unchanged.
 */
function enrichInboundEnvelope(message: Record<string, unknown>): Record<string, unknown> {
  const text = typeof message.text === "string" ? message.text : null;
  if (!text) {
    return message;
  }

  // Match leading "Header: value\n" lines until a blank line. Only the
  // three canonical email headers (Subject, From, Auth) are recognised;
  // anything else stays in the body so we don't silently drop content.
  const HEADER_RE = /^(Subject|From|Auth):\s*(.+)$/;
  const lines = text.split("\n");
  const headers: Record<string, string> = {};
  let bodyStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === "") {
      // Blank line: end of header block IF we saw at least one header.
      if (Object.keys(headers).length > 0) {
        bodyStart = i + 1;
      }
      break;
    }
    const m = line.match(HEADER_RE);
    if (!m) {
      break;
    } // First non-blank, non-header line ends parsing — no enrichment for this message.
    headers[m[1].toLowerCase()] = m[2].trim();
  }
  if (Object.keys(headers).length === 0) {
    return message;
  }

  const cleanText = lines.slice(bodyStart).join("\n");
  const enriched: Record<string, unknown> = { ...message, text: cleanText, rawText: text };

  if (headers.subject) {
    enriched.subject = headers.subject;
  }
  if (headers.from) {
    // "Jane <jane@example.com>" or "jane@example.com"
    const nameAddr = headers.from.match(/^(.+?)\s*<([^>]+)>$/);
    if (nameAddr) {
      enriched.from = { name: nameAddr[1].trim(), address: nameAddr[2].trim() };
    } else {
      enriched.from = { address: headers.from };
    }
  }
  if (headers.auth) {
    // "dmarc=none spf=none dkim=none"
    const auth: Record<string, string> = {};
    for (const part of headers.auth.split(/\s+/)) {
      const eq = part.indexOf("=");
      if (eq > 0) {
        auth[part.slice(0, eq).toLowerCase()] = part.slice(eq + 1);
      }
    }
    if (Object.keys(auth).length > 0) {
      enriched.auth = auth;
    }
  }
  return enriched;
}

/**
 * Single source of truth for building the trigger input payload from a
 * raw channel-message inbound. Used by:
 *   1. dispatchChannelEvent (real inbound via message_received hook)
 *   2. flowdown.dispatch_channel_event RPC (synthetic dispatch)
 *   3. flowdown.triggers.testFire RPC (agent-fired trigger)
 *   4. flow_triggers_fire tool (agent-fired trigger via tool)
 *
 * Returns the canonical trigger payload: `{message, contactId}` where
 * `message` carries the channel envelope + enriched headers, and
 * `contactId` is the resolved contact for the sender (null if no
 * registered contact matches).
 */
export function buildChannelMessageTriggerInput(rawMessage: Record<string, unknown>): {
  message: Record<string, unknown>;
  contactId: string | null;
} {
  const message = enrichInboundEnvelope(rawMessage);
  return { message, contactId: resolveContactId(message) };
}

function resolveContactId(message: Record<string, unknown>): string | null {
  const channel = typeof message.channel === "string" ? message.channel : null;
  const senderId = typeof message.senderId === "string" ? message.senderId : null;
  if (!channel || !senderId) {
    return null;
  }
  const account = typeof message.accountId === "string" ? message.accountId : undefined;
  try {
    const hit = findChannelByAddress({ channel, address: senderId, account });
    return hit?.contact.id ?? null;
  } catch {
    return null;
  }
}

function firstFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  return undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
