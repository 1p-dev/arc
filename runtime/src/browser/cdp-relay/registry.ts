import { randomUUID } from "node:crypto";
import { NODE_BROWSER_CDP_COMMAND } from "../../infra/node-commands.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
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

const endpointsByNodeId = new Map<string, CdpRelayEndpoint>();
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
 * A `RIDER_` code from the extension's consent, never-capture or access gates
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
    async attach(attachParams: { tabId?: number }): Promise<CdpRelayAttachResult> {
      // Generous, because attaching is what raises the person's prompt and puts
      // Chrome's banner up: the clock here is a person deciding, not a browser
      // answering.
      const payload = await invokeBrowserCdp({
        invoke,
        action: { action: "attach", ...(attachParams.tabId === undefined ? {} : { tabId: attachParams.tabId }) },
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
 */
export async function ensureCdpRelayEndpointForNode(params: {
  nodeId: string;
  label: string;
  invoke: CdpRelayNodeInvoke;
  tabId?: number;
}): Promise<CdpRelayEndpoint> {
  const existing = endpointsByNodeId.get(params.nodeId);
  if (existing && !existing.closed) {
    return existing;
  }
  const starting = startingByNodeId.get(params.nodeId);
  if (starting) {
    return await starting;
  }
  const pending = startCdpRelayEndpoint({
    transport: createCdpRelayTransport({
      nodeId: params.nodeId,
      label: params.label,
      invoke: params.invoke,
    }),
    ...(params.tabId === undefined ? {} : { tabId: params.tabId }),
  })
    .then((endpoint) => {
      endpointsByNodeId.set(params.nodeId, endpoint);
      endpoint.onClosed(() => {
        if (endpointsByNodeId.get(params.nodeId) === endpoint) {
          endpointsByNodeId.delete(params.nodeId);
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
  const endpoint = endpointsByNodeId.get(nodeId);
  return endpoint && !endpoint.closed ? endpoint : undefined;
}

/**
 * One event frame from a node, handed to its endpoint.
 *
 * A frame for a node with no endpoint is dropped: that is what a `rider.cdp.
 * event` arriving after the relay closed looks like, and it is ordinary.
 */
export function deliverCdpRelayEventForNode(nodeId: string, frame: CdpServerFrame): void {
  const endpoint = endpointsByNodeId.get(nodeId);
  if (!endpoint || endpoint.closed) {
    return;
  }
  endpoint.deliverEvent(frame);
}

/** The node went, or its access did: end the endpoint without detaching it. */
export async function failCdpRelayEndpointForNode(nodeId: string, reason: string): Promise<void> {
  const endpoint = endpointsByNodeId.get(nodeId);
  if (!endpoint) {
    return;
  }
  endpointsByNodeId.delete(nodeId);
  await endpoint.fail(reason).catch((err) => {
    log.warn(`evt=cdp-relay.fail_failed node=${nodeId} error=${String(err)}`);
  });
}

/** The caller is finished with the browser: detach it and close the endpoint. */
export async function stopCdpRelayEndpointForNode(nodeId: string, reason: string): Promise<void> {
  const endpoint = endpointsByNodeId.get(nodeId);
  if (!endpoint) {
    return;
  }
  endpointsByNodeId.delete(nodeId);
  await endpoint.close(reason).catch((err) => {
    log.warn(`evt=cdp-relay.close_failed node=${nodeId} error=${String(err)}`);
  });
}

/** Shutdown, and the reset a test needs between cases. */
export async function stopAllCdpRelayEndpoints(reason: string): Promise<void> {
  const nodeIds = [...endpointsByNodeId.keys()];
  await Promise.all(nodeIds.map((nodeId) => stopCdpRelayEndpointForNode(nodeId, reason)));
}
