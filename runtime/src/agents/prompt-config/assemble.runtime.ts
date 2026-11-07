/**
 * The heavy half of `prompt-config.assemble`: a prompt dry run of a fresh web
 * chat with the agent, through the real embedded runner
 * (`pi-embedded-runner/run/prompt-dry-run.ts`). Loaded lazily by
 * `assemble.ts`, so the prompt-config methods do not pull the runner into
 * every importer of `rpc.ts`.
 *
 * The run is a first turn on a session nobody has seen: a new `aa` key (the
 * web chat's own shape, so the run classifies it exactly as it does a new
 * chat) and a transcript in a managed temporary folder that is removed when
 * the run returns. The model, the skills snapshot and the turn's identity are
 * resolved the way `agentCommand` resolves them for a new web chat turn.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { curatedTokenizerFamily } from "../../catalog/curated-models.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { createManagedTempDir } from "../../infra/managed-temp.js";
import { getRemoteSkillEligibility } from "../../infra/skills-remote.js";
import { resolveSessionProjectSkillsContext } from "../../projects/skill-context.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel.js";
import {
  isRegisteredAgentId,
  resolveAgentDir,
  resolveAgentSkillsFilter,
  resolveAgentWorkspaceDir,
} from "../agent-scope.js";
import { runEmbeddedPiAgent } from "../pi-embedded-runner/run.js";
import type { AssembledPromptInput } from "../pi-embedded-runner/run/prompt-dry-run.js";
import { deriveRoutingContextFromSessionKey } from "../routing/providers.js";
import { resolveRoute } from "../routing/router.js";
import { buildWorkspaceSkillSnapshot } from "../skills.js";
import { getSkillsSnapshotVersion } from "../skills/refresh.js";
import { resolveAgentSkillsSnapshotForRun } from "../skills/session-snapshot-policy.js";

/** The message the dry run's turn carries. Its words reach no model. */
export const PROMPT_DRY_RUN_MESSAGE = "Hello";

const PROMPT_DRY_RUN_TIMEOUT_MS = 60_000;

export type PromptDryRunModel = { provider: string; model: string };

/** A fresh web chat key for the agent; the `prompt-dry-run-` prefix keeps it apart from real chats in logs. */
export function promptDryRunSessionKey(agentId: string): string {
  return `agent:${agentId}:aa:prompt-dry-run-${randomUUID()}`;
}

/** The model a new web chat with this agent would start on: the router's primary for it. */
export function resolvePromptDryRunModel(params: {
  cfg: PlayerOneConfig;
  agentId: string;
  sessionKey: string;
}): PromptDryRunModel | undefined {
  const route = resolveRoute({
    cfg: params.cfg,
    context: {
      agentId: params.agentId,
      sessionId: params.sessionKey,
      messageChannel: INTERNAL_MESSAGE_CHANNEL,
      ...deriveRoutingContextFromSessionKey(params.sessionKey),
    },
  });
  return route.primary ? { provider: route.primary.provider, model: route.primary.model } : undefined;
}

/** An expected refusal; `code` is what `prompt-config.assemble` answers with. */
export class PromptDryRunError extends Error {
  constructor(
    readonly code: "unknown_agent" | "no_model" | "not_assembled",
    message: string,
  ) {
    super(message);
    this.name = "PromptDryRunError";
  }
}

export type PromptDryRunOutcome = {
  input: AssembledPromptInput;
  /** The model's tokenizer family, for counting (`sessions/tokenizer-calibration.ts`). */
  tokenizerFamily: string;
};

/** Assemble the agent's prompt for a new web chat without calling the model. */
export async function runPromptDryRun(params: {
  agentId: string;
  /** The live config unless given. */
  cfg?: PlayerOneConfig;
  /** Overrides the router's pick; for a caller that already knows the model. */
  model?: PromptDryRunModel;
}): Promise<PromptDryRunOutcome> {
  const cfg = params.cfg ?? loadConfig();
  // A registered id is a valid one, so it is safe in a session key and a path.
  if (!isRegisteredAgentId(cfg, params.agentId)) {
    throw new PromptDryRunError("unknown_agent", "No agent with that id on this instance.");
  }
  const agentId = normalizeAgentId(params.agentId);
  const sessionKey = promptDryRunSessionKey(agentId);
  const model = params.model ?? resolvePromptDryRunModel({ cfg, agentId, sessionKey });
  if (!model) {
    throw new PromptDryRunError("no_model", "No model is available for this agent: connect a provider first.");
  }
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const sessionId = randomUUID();
  const tempDir = await createManagedTempDir("prompt-dry-run");
  try {
    const result = await runEmbeddedPiAgent({
      sessionId,
      sessionKey,
      agentId,
      trigger: "user",
      messageChannel: INTERNAL_MESSAGE_CHANNEL,
      origin: { provider: INTERNAL_MESSAGE_CHANNEL },
      // The operator's own web chat: owner, attended, typed in the chat UI.
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      attended: true,
      inputProvenance: { kind: "external_user", sourceChannel: INTERNAL_MESSAGE_CHANNEL },
      sessionFile: path.join(tempDir, `${sessionId}.jsonl`),
      workspaceDir,
      agentDir: resolveAgentDir(cfg, agentId),
      config: cfg,
      skillsSnapshot: buildNewChatSkillsSnapshot({ cfg, agentId, sessionKey, workspaceDir }),
      prompt: PROMPT_DRY_RUN_MESSAGE,
      provider: model.provider,
      model: model.model,
      timeoutMs: PROMPT_DRY_RUN_TIMEOUT_MS,
      runId: `prompt-dry-run-${sessionId}`,
      // Not queued behind the agent's lanes: nothing here touches a real chat.
      enqueue: runNow,
      promptDryRun: true,
    });
    if (!result.promptDryRun) {
      throw new PromptDryRunError("not_assembled", "The run ended before it assembled a request.");
    }
    return {
      input: result.promptDryRun,
      tokenizerFamily: curatedTokenizerFamily(model.provider, model.model),
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function runNow<T>(task: () => Promise<T>): Promise<T> {
  return await task();
}

/** The snapshot `agentCommand` builds for a new chat (`resolveAgentSkillsSnapshotForRun`). */
function buildNewChatSkillsSnapshot(params: {
  cfg: PlayerOneConfig;
  agentId: string;
  sessionKey: string;
  workspaceDir: string;
}) {
  const { cfg, agentId, sessionKey, workspaceDir } = params;
  return resolveAgentSkillsSnapshotForRun({
    agentId,
    resolveOrdinarySnapshot: () => {
      const projectSkills = resolveSessionProjectSkillsContext({ cfg, sessionKey, agentId });
      return {
        skillsSnapshot: buildWorkspaceSkillSnapshot(workspaceDir, {
          config: cfg,
          eligibility: { remote: getRemoteSkillEligibility() },
          snapshotVersion: getSkillsSnapshotVersion(workspaceDir, projectSkills?.scope.ids),
          skillFilter: resolveAgentSkillsFilter(cfg, agentId),
          projectSkillsDirs: projectSkills?.skillsDirs,
          projectId: projectSkills?.scope.key,
        }),
        needsPersistence: false,
      };
    },
  }).skillsSnapshot;
}
