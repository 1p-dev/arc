import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { isSubagentSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import {
  findArcTeamLeadInTree,
  readArcTeamEntryFromStore,
  recordArcTeamLed,
  writeArcTeam,
} from "../../sessions/arc-team-store.js";
import { decideArcStartTeam, parseArcStart, readArcTeamPlace } from "../../sessions/arc-team.js";
import { isManagerRole } from "../../sessions/session-role.js";
import { spawnAcpDirect } from "../acp-spawn.js";
import { resolveAgentModelChoice } from "../agent-model-choice.js";
import { modelKey } from "../model-key.js";
import { formatNotRoutablePinRefusal, MODEL_PIN_GRANT_TTL_MS, resolveRefFromTool } from "../model-pin-approval.js";
import { resolveSubagentToolPolicyForSession } from "../pi-tools.policy.js";
import { isTurnFromInside } from "../pins/turn-from-inside.js";
import { readChatRowJudge } from "../routing/chat-row-routability.js";
import { grantModelPin, redeemModelPinGrant } from "../routing/store.js";
import { isToolAllowedByPolicyName } from "../tool-policy-match.js";
import { TOOLS_ACP_HARNESS } from "../tools/policy/agent-tool-groups.js";
import { readAgentToolAllowlist } from "../tools/policy/allowlist.js";
import { outsideRoutingSwitchOffRefusal } from "../tools/routing-row-words.js";
import type { AgentChatRuntimeOptions } from "./target.js";

/**
 * `teammate` start with `harness`: a coding harness (Claude Code, Codex and
 * the others acpx runs) started as a worker in the tree, given a workspace
 * (`cwd`) and a directive (`message`), and judged by its result (private-repo
 * coding-harness section 05, "Started in the tree"; Arc for coding, "Harness
 * workers").
 *
 * It is the same door as `sessions_spawn` with `runtime: "acp"`
 * (`acp-spawn.ts`), never a second one: the harness is a persistent chat under
 * its starter, with the starter's project, reached by its label with
 * `teammate` send, reporting with `manager_respond` and returning its last
 * message to the starter when its turn ends, and stopped by `oc_subagents`
 * kill like any session below. What this adds is the arc's: its place in a
 * team, recorded inside the spawn's rollback.
 *
 * A harness runs on this machine with full access to its folder, so only a
 * turn from inside the installation starts one, and only an agent whose tools
 * include coding harnesses. A model named for it goes through the one gate
 * for an agent's choice outside routing (`agents/agent-model-choice.ts`).
 */

/** What a start beside `harness` cannot take, and why, in the sentence the refusal gives. */
const NOT_FOR_A_HARNESS: Record<string, string> = {
  agentId: "harness names the program it runs",
  skills: "a harness loads no Player One skills; name what it must read in message",
  tools: "a harness brings its own tools",
  auto: "a harness's model is its harness route's, or the one you name with model",
  effort: "a harness's effort is the level on its harness route",
  pinnedFiles: "a harness cannot hold pins; name the files it must read in message, by absolute path",
  pinnedText: "a harness cannot hold pins; put the text in message",
  compaction: "a harness compacts its own context",
  team: "a harness works in no core team",
  among: "a harness is named, never placed",
  sessionKey: "a harness session's key is made for it",
};

export type StartHarnessDeps = {
  spawn: typeof spawnAcpDirect;
  isTurnFromInside: (runId: string | undefined) => boolean;
  mayStartHarness: typeof sessionMayStartHarness;
  chooseModel: typeof chooseHarnessStartModel;
  arcTeams: {
    read: typeof readArcTeamEntryFromStore;
    write: typeof writeArcTeam;
    recordLed: typeof recordArcTeamLed;
    findLead: typeof findArcTeamLeadInTree;
  };
};

const DEFAULT_DEPS: StartHarnessDeps = {
  spawn: spawnAcpDirect,
  isTurnFromInside,
  mayStartHarness: sessionMayStartHarness,
  chooseModel: chooseHarnessStartModel,
  arcTeams: {
    read: readArcTeamEntryFromStore,
    write: writeArcTeam,
    recordLed: recordArcTeamLed,
    findLead: findArcTeamLeadInTree,
  },
};

type Answer = { status: string; error?: string } & Record<string, unknown>;

const refuse = (error: string, status = "error"): Answer => ({ status, error });

function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** `teammate` start with `harness`; the tool has already required `message` and `title`. */
export async function startHarnessTeammate(
  args: Record<string, unknown>,
  options: AgentChatRuntimeOptions,
  deps: StartHarnessDeps = DEFAULT_DEPS,
): Promise<Answer> {
  const harness = readText(args.harness);
  const cwd = readText(args.cwd);
  const starterKey = readText(options.agentSessionKey);
  if (!harness) {
    return refuse("harness names the coding harness to start, such as claude or codex.");
  }
  if (!cwd) {
    return refuse("cwd is required with harness: the absolute path of the folder it works in, such as its worktree.");
  }
  for (const [field, why] of Object.entries(NOT_FOR_A_HARNESS)) {
    if (args[field] !== undefined) {
      return refuse(`${field} does not go with harness: ${why}. Nothing was started.`);
    }
  }
  if (!starterKey) {
    return refuse("A harness is started from a session, as its worker.");
  }
  const runId = options.operatorDeviceTurn?.runId ?? options.runId;
  if (!deps.isTurnFromInside(runId)) {
    return refuse(
      "A harness runs on this machine with full access to its folder, so only a turn from inside this installation starts one. Nothing was started.",
      "forbidden",
    );
  }
  const cfg = options.loadConfig?.() ?? options.config ?? loadConfig();
  if (!(await deps.mayStartHarness(starterKey, cfg))) {
    return refuse(
      "Your tools do not include coding harnesses, so you cannot start one. Nothing was started.",
      "forbidden",
    );
  }

  // Its place in the arc, refused by shape and by the founding rule before anything exists.
  const arcStart = parseArcStart(args);
  if (!arcStart.ok) {
    return refuse(arcStart.message);
  }
  if (isManagerRole(arcStart.value.role)) {
    return refuse("A harness is a worker: it cannot start sessions, so it cannot lead. Leave role out.");
  }
  const decided = decideArcStartTeam({
    team: arcStart.value.team,
    role: arcStart.value.role,
    manager: deps.arcTeams.read(starterKey) ?? undefined,
    managerInATeam: () => Boolean(readArcTeamPlace(starterKey, deps.arcTeams.read)?.team),
  });
  if (!decided.ok) {
    return refuse(decided.message);
  }
  const { founds, ...placed } = decided.value;
  const lead = founds && placed.team ? deps.arcTeams.findLead({ sessionKey: starterKey, team: placed.team }) : null;
  if (lead && lead !== starterKey) {
    return refuse(
      `${placed.team} is already the id of a team in this tree, led by ${lead}. Mint another id for your team. No session was created.`,
    );
  }

  const namedModel = readText(args.model);
  const model = namedModel
    ? await deps.chooseModel({ raw: namedModel, runId, sessionKey: starterKey, cfg })
    : undefined;
  if (model && !model.ok) {
    return refuse(model.error);
  }

  const label = readText(args.label);
  const spawned = await deps.spawn(
    {
      task: readText(args.message),
      agentId: harness,
      cwd,
      inTree: true,
      ...(label ? { label } : {}),
      ...(readText(args.title) ? { title: readText(args.title) } : {}),
      ...(readText(args.description) ? { description: readText(args.description) } : {}),
      ...(model?.ok ? { model: model.model } : {}),
    },
    {
      agentSessionKey: starterKey,
      sandboxed: options.sandboxed,
      operatorDeviceTurn: options.operatorDeviceTurn,
      afterCreate: async (sessionKey) => {
        if ((placed.team || placed.role) && !(await deps.arcTeams.write({ sessionKey, ...placed }))) {
          throw new Error("The harness's team could not be recorded: the session store has no row for it.");
        }
      },
    },
  );
  if (spawned.status !== "accepted" || !spawned.childSessionKey) {
    if (model?.ok && model.grantSpent) {
      // Nothing was started on it, so the operator's yes is given back.
      grantModelPin(model.model, Date.now() + MODEL_PIN_GRANT_TTL_MS);
    }
    return refuse(spawned.error ?? "The harness could not be started.", spawned.status);
  }
  // The first start into a team not the manager's own founds the team it leads; best effort, as a teammate start's.
  if (founds && placed.team) {
    await deps.arcTeams.recordLed({ sessionKey: starterKey, team: placed.team }).catch(() => undefined);
  }
  return {
    status: "accepted",
    sessionKey: spawned.childSessionKey,
    harness,
    ...(label ? { label } : {}),
    ...(placed.team ? { arcTeam: placed.team } : {}),
    ...(placed.role ? { role: placed.role } : {}),
    ...(spawned.note ? { note: spawned.note } : {}),
  };
}

/**
 * Whether this session may start a harness, as it may call `sessions_spawn`:
 * its agent's tools include coding harnesses, and it is not a session the
 * spawn loop guard or the subagent policy keeps from spawning.
 */
export async function sessionMayStartHarness(sessionKey: string, cfg: PlayerOneConfig): Promise<boolean> {
  const allowlist = await readAgentToolAllowlist(resolveAgentIdFromSessionKey(sessionKey));
  if (allowlist && !TOOLS_ACP_HARNESS.some((tool) => allowlist.has(tool))) {
    return false;
  }
  return (
    !isSubagentSessionKey(sessionKey) ||
    isToolAllowedByPolicyName("sessions_spawn", resolveSubagentToolPolicyForSession(cfg, sessionKey))
  );
}

/**
 * The model named for a harness, through the one gate an agent's choice
 * outside routing goes through: free when the one rule lets it run by itself;
 * refused while the operator does not let agents ask; with the switch on,
 * taken when the operator's recorded words name it, or by spending the
 * operator's yes to one pin (`models(action=ask_pin)`), else refused with the
 * way on. A yes is spent before the start, so two starts cannot both use it;
 * a start that fails gives it back.
 */
export async function chooseHarnessStartModel(params: {
  raw: string;
  runId?: string;
  sessionKey: string;
  cfg?: PlayerOneConfig;
}): Promise<{ ok: true; model: string; grantSpent: boolean } | { ok: false; error: string }> {
  const row = resolveRefFromTool(params.raw, params.cfg);
  if (!row) {
    return { ok: false, error: `model "${params.raw}" names no model: write it as provider/model.` };
  }
  const key = modelKey(row.provider, row.model);
  const verdict = readChatRowJudge()(row);
  if (verdict.routable) {
    return { ok: true, model: key, grantSpent: false };
  }
  const choice = await resolveAgentModelChoice({
    ...row,
    routable: false,
    caller: { runId: params.runId, sessionKey: params.sessionKey },
  });
  if (choice.outcome === "refused") {
    return { ok: false, error: outsideRoutingSwitchOffRefusal(`Model "${key}"`) };
  }
  if (choice.outcome === "told") {
    return { ok: true, model: key, grantSpent: false };
  }
  if (redeemModelPinGrant(key)) {
    return { ok: true, model: key, grantSpent: true };
  }
  return { ok: false, error: formatNotRoutablePinRefusal(key, verdict.level, choice.agentsMayAsk) };
}
