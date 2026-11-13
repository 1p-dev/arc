/**
 * The `share` tool's `ask` with a chat invite's link (private-repo/1p/plans/shared-documents/
 * Q19, fold's C3): it raises the operator's card like any ask, and only the
 * approved card joins, through fold's arm, FROM the chat that asked and with
 * its agent. Over the real store, the real permission registry and host, and
 * a transport that records what it was handed, as fold's joiner tests do.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type A2aTestEnvironment, createA2aTestEnvironment, createA2aTestKeys } from "../../../a2a/a2a.test-helpers.js";
import { a2aProtocolUrl } from "../../../a2a/pairing/peer-client.js";
import { ensureSelfA2aPeer } from "../../../a2a/service.js";
import { listA2aContextsForSession } from "../../../a2a/store/contexts.js";
import { createA2aGrant, registerA2aImportedAgent } from "../../../a2a/store/grants.js";
import { upsertA2aPeer } from "../../../a2a/store/peers.js";
import { upsertA2aPublishedAgent } from "../../../a2a/store/publications.js";
import {
  setA2aTransport,
  type A2aOutboundMessage,
  type A2aSendResult,
  type A2aTransport,
} from "../../../a2a/transport/types.js";
import { createPermissionRequestHost } from "../../../permission-requests/host.js";
import {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} from "../../../permission-requests/registry.js";
import { resetShareAskLinksForTests } from "../../../permission-requests/share-ask-links.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../policy/local-resource-principal.js";
import { createShareTool } from "./index.js";

const HOST_ORIGIN = "https://host.example";
const HOST_AGENT = "advisor";
const IMPORTED = "acme-advisor";
const ASKER = "wanda";
const JAILED = "shopbot";
const TOKEN = "t".repeat(43);
const LINK = `${HOST_ORIGIN}/__a2a__/join/${TOKEN}?agent=${HOST_AGENT}`;
const CHAT = `agent:${ASKER}:dashboard:join-from-here`;

let env: A2aTestEnvironment;
let sent: A2aOutboundMessage[];
let answer: A2aSendResult;
const delivered: Array<{ input: { text: string; data: Record<string, unknown> } }> = [];

function transport(): A2aTransport {
  return {
    send: async (message) => {
      sent.push(message);
      return answer;
    },
    stream: async () => {
      throw new Error("a join is one request, never a stream");
    },
    resubscribe: async () => ({ status: "refused", reason: "peer_unreachable" }),
    cancel: async () => ({ status: "refused", reason: "peer_unreachable" }),
    fetchTask: async () => ({ status: "absent" as const }),
  };
}

beforeEach(async () => {
  env = createA2aTestEnvironment("share-chat-join-");
  sent = [];
  answer = { status: "accepted", peerMessageId: "ack-1" };
  delivered.length = 0;
  const self = await ensureSelfA2aPeer();
  if (!self.ok) {
    throw new Error("self peer unavailable");
  }
  // This installation imported the host's advisor over a live grant: what a join travels on.
  const peer = await upsertA2aPeer({ publicKey: createA2aTestKeys().publicKey, label: "acme" });
  const publication = await upsertA2aPublishedAgent({
    hostPeerId: peer.peerId,
    hostAgentId: HOST_AGENT,
    displayName: "Acme advisor",
    cardUrl: a2aProtocolUrl({ origin: HOST_ORIGIN, hostAgentId: HOST_AGENT }),
  });
  const grant = await createA2aGrant({
    direction: "import",
    granteePeerId: self.peer.peerId,
    publicationId: publication.publicationId,
    state: "active",
  });
  await registerA2aImportedAgent({ localAgentId: IMPORTED, grantId: grant.grantId });
  env.writeAgentsConfig([
    { id: ASKER },
    { id: JAILED, sandbox: { mode: "all" } },
    { id: IMPORTED, runtime: { type: "a2a" } },
  ]);
  invalidateAgentLocalResourcePrincipalCache();
  setA2aTransport(transport());
  configurePermissionRequests(
    createPermissionRequestHost({
      appendSystemEntry: async () => undefined,
      deliverSystemSessionInput: async (params) => {
        delivered.push(params as unknown as (typeof delivered)[number]);
        return undefined;
      },
      log: { info: () => {}, warn: () => {} },
    }),
  );
});

afterEach(() => {
  resetPermissionRequestsForTests();
  resetShareAskLinksForTests();
  setA2aTransport(null);
  env.dispose();
  invalidateAgentLocalResourcePrincipalCache();
});

async function ask(agentId: string = ASKER) {
  const tool = createShareTool({
    agentId,
    sessionKey: CHAT,
    operatorDeviceTurn: { sessionKey: CHAT, agentId, origin: { origin: "operator", passedOn: false } },
  });
  const result = await tool.execute("call-1", {
    action: "ask",
    link: LINK,
    reason: "the operator pasted Acme's invite",
  });
  return JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;
}

const clientContexts = () => listA2aContextsForSession(CHAT).filter((context) => context.role === "client");

describe("share ask with a chat invite's link", () => {
  it("raises a chat ask that carries neither the link nor its token, and sends nothing until approved", async () => {
    const answered = await ask();
    expect(answered).toMatchObject({ status: "waiting_for_operator" });
    expect(String(answered.note)).toContain("host.example");
    const pending = listPermissionRequests({ status: "pending" });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.change).toMatchObject({
      kind: "share",
      action: "ask",
      linkKind: "chat",
      linkHost: "host.example",
    });
    expect(JSON.stringify(pending)).not.toContain(TOKEN);
    expect(JSON.stringify(answered)).not.toContain(TOKEN);
    expect(sent).toEqual([]);
    expect(clientContexts()).toEqual([]);
  });

  it("approving joins their chat from this chat with this chat's agent, and tells the agent whom to send to", async () => {
    const answered = await ask();
    const resolved = await resolvePermissionRequest({
      id: String(answered.requestId),
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(resolved.ok).toBe(true);
    // One wordless join over the import's own grant, the token in the envelope only.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ text: "", join: TOKEN });
    expect(clientContexts()).toHaveLength(1);
    expect(clientContexts()[0]).toMatchObject({ localAgentId: ASKER });
    const approved = delivered.find((entry) => entry.input.data.event === "approved");
    expect(approved?.input.data.joined).toEqual({ importedAgentId: IMPORTED, agentName: "Acme advisor" });
    expect(approved?.input.text).toContain(`send to it with teammate to agentId "${IMPORTED}"`);
    expect(approved?.input.text).not.toContain(TOKEN);
  });

  it("a join the host refuses leaves the card standing and this chat as it was", async () => {
    answer = { status: "refused", reason: "peer_refused", detail: "UnsupportedOperationError: join_revoked" };
    const answered = await ask();
    const resolved = await resolvePermissionRequest({
      id: String(answered.requestId),
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(resolved.ok).toBe(false);
    expect(listPermissionRequests({ status: "pending" })).toHaveLength(1);
    expect(clientContexts()).toEqual([]);
  });

  it("a jailed agent is refused a chat join before any card", async () => {
    expect(await ask(JAILED)).toMatchObject({ error: "share_refused" });
    expect(listPermissionRequests()).toEqual([]);
    expect(sent).toEqual([]);
  });
});
