/**
 * Opening a chat with a harness agent (plan `harness-agents`, part 3): a person
 * writing into a new chat of its gives the chat its ACP metadata before
 * anything reads the session, as `initializeAcpSpawnRuntime` does for a start
 * (`agents/acp-spawn.ts`). From then on the chat routes into its harness
 * through both turn doors unchanged (`chat.send` and the `agent` RPC, which
 * read `entry.acp`).
 *
 * The chat's key is `agent:<agentId>:acp:<uuid>` and `acp.agent` is the
 * harness its row names (round contract 3); it starts in the agent's home.
 * Only a person's own words open one: a message relayed from another session,
 * a contact, a peer or a job carries provenance and is refused here, so
 * nothing but a person, or a `teammate` start with its own gates
 * (`team-chat/start-harness.ts`), starts a harness process for an agent. A
 * harness agent's key that is no ACP chat is refused with what its chats are,
 * since its turns never run on Arc's own runner (`session-agent-authority.ts`).
 */

import { isAcpEnabledByPolicy, resolveAcpAgentPolicyError } from "../../acp/policy.js";
import { harnessDefinition } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { isAcpSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveHarnessAgentTarget } from "./start-target.js";

const log = createSubsystemLogger("agent-harness");

export type HarnessChatOpening =
  | { kind: "none" }
  | { kind: "ready" }
  | { kind: "opened" }
  | { kind: "refused"; message: string };

export type OpenHarnessChatDeps = {
  initialize: (params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    agent: string;
    /** None on a paired computer, where the transport picks its folder. */
    cwd?: string;
    model?: string;
  }) => Promise<void>;
};

const DEFAULT_DEPS: OpenHarnessChatDeps = {
  initialize: async (params) => {
    const { getAcpSessionManager } = await import("../../acp/control-plane/manager.js");
    await getAcpSessionManager().initializeSession({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agent: params.agent,
      mode: "persistent",
      cwd: params.cwd,
      ...(params.model ? { model: params.model } : {}),
      backendId: params.cfg.acp?.backend,
    });
  },
};

/** One opening at a time per chat: two sends at once into a new chat start one harness session. */
const opening = new Map<string, Promise<HarnessChatOpening>>();

export async function openHarnessAgentChat(
  params: {
    cfg: PlayerOneConfig;
    sessionKey: string;
    readEntry: () => SessionEntry | undefined;
    /** The request is a person's own words in this chat, with no provenance of another sender. */
    byPerson: boolean;
  },
  deps: OpenHarnessChatDeps = DEFAULT_DEPS,
): Promise<HarnessChatOpening> {
  const agentId = parseAgentSessionKey(params.sessionKey)?.agentId;
  if (!agentId) {
    return { kind: "none" };
  }
  // On every send, so a row that cannot be read costs no chat its turn: the
  // session authority still refuses a harness agent's chat it cannot place.
  let resolved: ReturnType<typeof resolveHarnessAgentTarget>;
  try {
    resolved = resolveHarnessAgentTarget({ agentId });
  } catch (error) {
    log.warn(`evt=harness_agent_chat_unreadable agent=${agentId} error=${formatErrorMessage(error)}`);
    return { kind: "none" };
  }
  if (resolved.kind === "none") {
    return { kind: "none" };
  }
  if (!isAcpSessionKey(params.sessionKey)) {
    return {
      kind: "refused",
      message: `${agentId} runs on a coding harness, so its chats are harness chats (agent:${agentId}:acp:<id>), and this one is not. Open a new chat with it.`,
    };
  }
  if (params.readEntry()?.acp) {
    return { kind: "ready" };
  }
  if (resolved.kind === "refused") {
    return { kind: "refused", message: resolved.error };
  }
  if (!params.byPerson) {
    return {
      kind: "refused",
      message: `A chat with ${agentId} is opened by a person writing to it, or started with teammate start. Nothing was started.`,
    };
  }
  const { target } = resolved;
  if (!isAcpEnabledByPolicy(params.cfg)) {
    return { kind: "refused", message: "Harness chats are turned off on this installation (acp.enabled is false)." };
  }
  const policyError = resolveAcpAgentPolicyError(params.cfg, target.harness);
  if (policyError) {
    return { kind: "refused", message: policyError.message };
  }
  const key = params.sessionKey.trim().toLowerCase();
  const inFlight = opening.get(key);
  if (inFlight) {
    return await inFlight;
  }
  const run = (async (): Promise<HarnessChatOpening> => {
    try {
      await deps.initialize({
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        agent: target.harness,
        ...(target.machine === null ? { cwd: target.cwd } : {}),
        ...(target.row.model ? { model: target.row.model } : {}),
      });
      log.info(`evt=harness_agent_chat_opened agent=${agentId} harness=${target.harness} session=${params.sessionKey}`);
      return { kind: "opened" };
    } catch (error) {
      const reason = formatErrorMessage(error);
      log.warn(`evt=harness_agent_chat_open_failed agent=${agentId} session=${params.sessionKey} error=${reason}`);
      return {
        kind: "refused",
        message: `${harnessDefinition(target.harness).displayName} could not be started for this chat: ${reason}`,
      };
    }
  })();
  opening.set(key, run);
  try {
    return await run;
  } finally {
    opening.delete(key);
  }
}
