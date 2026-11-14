import { randomUUID } from "node:crypto";
import { NODE_BROWSER_CDP_COMMAND } from "../../infra/node-commands.js";
import { sidekickChatToken } from "../../infra/sidekick-chat-token.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { cdpRelayProfileName, closeCdpRelayProfile, openCdpRelayProfile } from "../relay-profiles.js";
import {
  type CdpClientFrame,
  type CdpRelayAttachResult,
  type CdpServerFrame,
  parseCdpRelaySendResult,
} from "./contract.js";
import {
  CDP_RELAY_ATTACH_TIMEOUT_MS,
  CDP_RELAY_COMMAND_TIMEOUT_MS,
  CDP_RELAY_DETACH_TIMEOUT_MS,
  CdpRelayNodeError,
  type CdpRelayEndpoint,
  type CdpRelayTransport,
  startCdpRelayEndpoint,
} from "./endpoint.js";

const log = createSubsystemLogger("browser").child("cdp-relay");

/**
 * The relay's gateway side: one endpoint per attached browser, keyed by node.
 *
 * Kept here rather than in `endpoint.ts` so the endpoint itself knows nothing
 * about nodes, invokes or the registry -- which is what lets a test drive it
 * with a fake node and no gateway at all.
 */

/** `NodeRegistry.invoke`, narrowed to what the relay uses. */
export type CdpRelayNodeInvoke = (params: {
  command: string;
  params: unknown;
  timeoutMs?: number;
  idempotencyKey: string;
}) => Promise<{
  ok: boolean;
  payload?: unknown;
  payloadJSON?: string | null;
  error?: { code?: string; message?: string } | null;
}>;

/**
 * One attached browser: the endpoint, the profile that names it, and the chats
 * holding it open.
 *
 * The profile is here rather than beside the browser layer's own because it is
 * the attachment's, exactly: it is registered when the relay comes up and
 * dropped when it goes, and nothing else may outlive either
 * (`browser/relay-profiles.ts`).
 */
type CdpRelayAttachment = {
  endpoint: CdpRelayEndpoint;
  profile: string;
  /**
   * The agent chats that asked for this browser. One browser can be driven by
   * two chats, and the first of them ending must not take the tab from the
   * other, so the relay ends when the LAST owner lets go -- or when the person
   * ends it, which needs no owner's permission at all.
   */
  owners: Set<string>;
};

const attachmentsByNodeId = new Map<string, CdpRelayAttachment>();
const startingByNodeId = new Map<string, Promise<CdpRelayEndpoint>>();

function readInvokePayload(res: Awaited<ReturnType<CdpRelayNodeInvoke>>): unknown {
  if (typeof res.payloadJSON === "string" && res.payloadJSON.length > 0) {
    return JSON.parse(res.payloadJSON) as unknown;
  }
  return res.payload;
}

/**
 * One `browser.cdp` call, with the node's own refusal kept intact.
 *
 * A `SIDEKICK_` code from the extension's consent, never-capture or access gates
 * is not translated into a protocol error here: it is carried up as itself so
 * the caller can say what the person needs to do.
 */
async function invokeBrowserCdp(params: {
  invoke: CdpRelayNodeInvoke;
  action: Record<string, unknown>;
  timeoutMs: number;
}): Promise<unknown> {
  const res = await params.invoke({
    command: NODE_BROWSER_CDP_COMMAND,
    params: params.action,
    timeoutMs: params.timeoutMs,
    idempotencyKey: randomUUID(),
  });
  if (!res.ok) {
    const code = (res.error?.code ?? "").trim();
    const message = (res.error?.message ?? "").trim() || "browser.cdp failed";
    throw new CdpRelayNodeError(code || "UNAVAILABLE", message);
  }
  return readInvokePayload(res);
}

export function createCdpRelayTransport(params: {
  nodeId: string;
  label: string;
  invoke: CdpRelayNodeInvoke;
}): CdpRelayTransport {
  const { invoke } = params;
  return {
    label: params.label,
    async attach(attachParams: { tabId?: number; chat?: string }): Promise<CdpRelayAttachResult> {
      // Generous, because attaching is what raises the person's prompt and puts
      // Chrome's banner up: the clock here is a person deciding, not a browser
      // answering.
      const payload = await invokeBrowserCdp({
        invoke,
        action: {
          action: "attach",
          ...(attachParams.tabId === undefined ? {} : { tabId: attachParams.tabId }),
          ...(attachParams.chat ? { chat: attachParams.chat } : {}),
        },
        timeoutMs: CDP_RELAY_ATTACH_TIMEOUT_MS,
      });
      return payload as CdpRelayAttachResult;
    },
    async send(message: CdpClientFrame): Promise<CdpServerFrame> {
      const payload = await invokeBrowserCdp({
        invoke,
        action: { action: "send", message },
        timeoutMs: CDP_RELAY_COMMAND_TIMEOUT_MS,
      });
      return parseCdpRelaySendResult(payload);
    },
    async detach(): Promise<void> {
      await invokeBrowserCdp({
        invoke,
        action: { action: "detach" },
        timeoutMs: CDP_RELAY_DETACH_TIMEOUT_MS,
      });
    },
  };
}

/**
 * The endpoint for one node, started if it is not up already.
 *
 * One endpoint per attached browser at most: two would mean two attachments,
 * two banners and two sets of consent for one browser. A concurrent second
 * caller waits for the first start rather than racing it.
 *
 * `ownerSessionKey` is the chat asking. It is what ties the attachment to a
 * conversation's life, so a chat that is reset or deleted lets the person's
 * browser go instead of leaving its banner up until they notice.
 */
export async function ensureCdpRelayEndpointForNode(params: {
  nodeId: string;
  label: string;
  invoke: CdpRelayNodeInvoke;
  tabId?: number;
  ownerSessionKey?: string;
}): Promise<CdpRelayEndpoint> {
  const owner = params.ownerSessionKey?.trim();
  let existing = attachmentsByNodeId.get(params.nodeId);
  if (existing && !existing.endpoint.closed && owner && existing.owners.size > 0 && !existing.owners.has(owner)) {
    // Another chat is holding this browser, and an attachment is to ONE tab:
    // handing it over as it stands is how a new chat came to click in the tab
    // the last chat was working in (operator, 2026-09-21). So it is let go and
    // attached afresh, and the node picks the tab for THIS chat. One tab at a
    // time is unchanged; the chat that lost it attaches again on its next call
    // and is told so by its own refusal in the meantime.
    await stopCdpRelayEndpointForNode(params.nodeId, "another chat began working in this browser");
    existing = undefined;
  }
  if (existing && !existing.endpoint.closed && params.tabId !== undefined && existing.endpoint.tabId !== params.tabId) {
    // The caller named one of the person's tabs and this attachment is to
    // another, or to one the node picked. Joining it would run the request
    // against the wrong page, or answer "tab not found" for a tab that is
    // open, so the attachment moves, as the extension's own does when a
    // request names a tab.
    await stopCdpRelayEndpointForNode(params.nodeId, "this chat named another of the person's tabs");
    existing = undefined;
  }
  if (existing && !existing.endpoint.closed) {
    if (owner) {
      existing.owners.add(owner);
    }
    return existing.endpoint;
  }
  const starting = startingByNodeId.get(params.nodeId);
  if (starting) {
    const endpoint = await starting;
    if (params.tabId !== undefined && endpoint.tabId !== params.tabId) {
      // Started for another tab while this caller waited: settle it as above.
      return await ensureCdpRelayEndpointForNode(params);
    }
    if (owner) {
      attachmentsByNodeId.get(params.nodeId)?.owners.add(owner);
    }
    return endpoint;
  }
  const profile = cdpRelayProfileName(params.nodeId);
  const pending = startCdpRelayEndpoint({
    transport: createCdpRelayTransport({
      nodeId: params.nodeId,
      label: params.label,
      invoke: params.invoke,
    }),
    ...(params.tabId === undefined ? {} : { tabId: params.tabId }),
    ...(owner ? { chat: sidekickChatToken(owner) } : {}),
  })
    .then((endpoint) => {
      attachmentsByNodeId.set(params.nodeId, {
        endpoint,
        profile,
        owners: new Set(owner ? [owner] : []),
      });
      // The profile is registered only once the endpoint is listening, so the
      // name never resolves to a URL nothing is serving.
      openCdpRelayProfile({ name: profile, cdpUrl: endpoint.cdpUrl });
      endpoint.onClosed(() => {
        // The profile's name is the node's, so it is the NEXT attachment's too: an endpoint that closes after
        // its successor registered (a re-attach after the extension took the tab back) must not drop the name.
        const current = attachmentsByNodeId.get(params.nodeId)?.endpoint;
        if (current === endpoint) {
          attachmentsByNodeId.delete(params.nodeId);
        }
        if (current === undefined || current === endpoint) {
          closeCdpRelayProfile(profile);
        }
      });
      return endpoint;
    })
    .finally(() => {
      startingByNodeId.delete(params.nodeId);
    });
  startingByNodeId.set(params.nodeId, pending);
  return await pending;
}

export function getCdpRelayEndpointForNode(nodeId: string): CdpRelayEndpoint | undefined {
  const attachment = attachmentsByNodeId.get(nodeId);
  return attachment && !attachment.endpoint.closed ? attachment.endpoint : undefined;
}

/**
 * How a relay's URL must be dialled, for the one connector that has a URL and
 * no endpoint object.
 *
 * `pw-session` connects from a `cdpUrl` string, so it cannot be handed the
 * endpoint's own `playwrightConnectOptions`. It asks here instead, and the
 * answer is still the endpoint's: without `noDefaults` Playwright sends
 * `Browser.setDownloadBehavior` at connect, the relay refuses it honestly, and
 * `connectOverCDP` fails naming the flag (`shims.ts`).
 */
export function cdpRelayConnectOptionsForUrl(cdpUrl: string): { noDefaults: true } | undefined {
  const wanted = cdpUrl.replace(/\/$/, "");
  for (const attachment of attachmentsByNodeId.values()) {
    if (attachment.endpoint.cdpUrl.replace(/\/$/, "") === wanted) {
      return attachment.endpoint.playwrightConnectOptions;
    }
  }
  return undefined;
}

/**
 * One event frame from a node, handed to its endpoint.
 *
 * A frame for a node with no endpoint is dropped: that is what a `sidekick.cdp.
 * event` arriving after the relay closed looks like, and it is ordinary.
 */
export function deliverCdpRelayEventForNode(nodeId: string, frame: CdpServerFrame): void {
  const attachment = attachmentsByNodeId.get(nodeId);
  if (!attachment || attachment.endpoint.closed) {
    return;
  }
  attachment.endpoint.deliverEvent(frame);
}

/** The node went, or its access did: end the endpoint without detaching it. */
export async function failCdpRelayEndpointForNode(nodeId: string, reason: string): Promise<void> {
  const attachment = attachmentsByNodeId.get(nodeId);
  if (!attachment) {
    return;
  }
  attachmentsByNodeId.delete(nodeId);
  await attachment.endpoint.fail(reason).catch((err) => {
    log.warn(`evt=cdp-relay.fail_failed node=${nodeId} error=${String(err)}`);
  });
}

/** The caller is finished with the browser: detach it and close the endpoint. */
export async function stopCdpRelayEndpointForNode(nodeId: string, reason: string): Promise<void> {
  const attachment = attachmentsByNodeId.get(nodeId);
  if (!attachment) {
    return;
  }
  attachmentsByNodeId.delete(nodeId);
  await attachment.endpoint.close(reason).catch((err) => {
    log.warn(`evt=cdp-relay.close_failed node=${nodeId} error=${String(err)}`);
  });
}

/**
 * Those chats are over: let go of every browser they were holding.
 *
 * Called from the gateway's session cleanup beside the tracked-tab close, and
 * it detaches rather than fails, because the browser is still there: the person
 * gets their banner down, which is the visible half of the chat having ended.
 * A relay another live chat is also holding stays up.
 */
export async function releaseCdpRelayEndpointsForSessions(params: {
  sessionKeys: readonly string[];
  reason: string;
}): Promise<number> {
  const keys = new Set(params.sessionKeys.map((key) => key.trim()).filter(Boolean));
  if (keys.size === 0) {
    return 0;
  }
  const ending: string[] = [];
  for (const [nodeId, attachment] of attachmentsByNodeId) {
    let held = false;
    for (const key of keys) {
      held = attachment.owners.delete(key) || held;
    }
    if (held && attachment.owners.size === 0) {
      ending.push(nodeId);
    }
  }
  await Promise.all(ending.map((nodeId) => stopCdpRelayEndpointForNode(nodeId, params.reason)));
  return ending.length;
}

/** Shutdown, and the reset a test needs between cases. */
export async function stopAllCdpRelayEndpoints(reason: string): Promise<void> {
  const nodeIds = [...attachmentsByNodeId.keys()];
  await Promise.all(nodeIds.map((nodeId) => stopCdpRelayEndpointForNode(nodeId, reason)));
}
