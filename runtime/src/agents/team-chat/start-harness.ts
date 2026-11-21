import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { isSubagentSessionKey, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readArcTeamEntryFromStore, writeArcTeam } from "../../sessions/arc-team-store.js";
import { decideArcStartTeam, parseArcStart, readArcTeamPlace } from "../../sessions/arc-team.js";
import { writeHarnessKeys } from "../../sessions/harness-keys-store.js";
import { isManagerRole } from "../../sessions/session-role.js";
import { spawnAcpDirect } from "../acp-spawn.js";
import { resolveHarnessAgentTarget } from "../agent-harness/start-target.js";
import { modelKey } from "../model-key.js";
import {
  formatNotRoutablePinRefusal,
  resolveAgentNotRoutablePinRefusal,
  resolveRefFromTool,
  spendAgentNotRoutablePinGrant,
} from "../model-pin-approval.js";
import { resolveSubagentToolPolicyForSession } from "../pi-tools.policy.js";
import { isTurnFromInside } from "../pins/turn-from-inside.js";
import { isToolAllowedByPolicyName } from "../tool-policy-match.js";
import { TOOLS_ACP_HARNESS } from "../tools/policy/agent-tool-groups.js";
import { readAgentToolAllowlist } from "../tools/policy/allowlist.js";
import { startOutsideRouting } from "../tools/teammate-outside-routing.js";
import {
  recordHarnessKeyStart,
  resolveHarnessStartKeys,
  type HarnessKeyStartRecord,
  type HarnessStartKeys,
} from "./start-harness-keys.js";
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
 * include coding harnesses. A model named for it is a pin on the harness, so
 * it is allowed as a teammate start's is: the manager's arc brief counts as
 * being told (`tools/teammate-outside-routing.ts`, through the one gate,
 * `agents/agent-model-choice.ts`), and the pin writer's own check decides
 * (`agents/model-pin-approval.ts`).
 *
 * A HARNESS AGENT is started by naming it (`agentId`; plan `harness-agents`,
 * decision 2): its harness is configured on the agent, so `harness` does not
 * go with it, and it starts in its home, or in the folder `cwd` names inside
 * it (`agent-harness/start-target.ts`). Every gate above holds for it.
 */

/** What a start beside `harness` cannot take, and why, in the sentence the refusal gives. */
const NOT_FOR_A_HARNESS: Record<string, string> = {
  agentId: "harness names the program it runs",
  skills: "a harness loads no Arc skills; name what it must read in message",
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
  startOutsideRouting: typeof startOutsideRouting;
  arcTeams: {
    read: typeof readArcTeamEntryFromStore;
    write: typeof writeArcTeam;
  };
  /** The `keys` check and the record of them on the new session; the real ones when left out. */
  harnessKeys?: { resolve: HarnessStartKeys; write: typeof writeHarnessKeys; record?: HarnessKeyStartRecord };
};

const DEFAULT_DEPS: StartHarnessDeps = {
  spawn: spawnAcpDirect,
  isTurnFromInside,
  mayStartHarness: sessionMayStartHarness,
  startOutsideRouting,
  arcTeams: {
    read: readArcTeamEntryFromStore,
    write: writeArcTeam,
  },
};

type Answer = { status: string; error?: string } & Record<string, unknown>;

const refuse = (error: string, status = "error"): Answer => ({ status, error });

function readText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const no = (answer: Answer) => ({ ok: false as const, answer });

/** What the start names: a harness agent by its id, or a harness by its name with the folder it works in. */
type HarnessStartSubject =
  | { kind: "agent"; agentId: string; harness: string; cwd: string | undefined }
  | { kind: "harness"; harness: string; cwd: string };

function readSubject(
  args: Record<string, unknown>,
): { ok: true; subject: HarnessStartSubject } | { ok: false; answer: Answer } {
  const agentId = readText(args.agentId);
  const harness = readText(args.harness);
  const cwd = readText(args.cwd);
  if (agentId) {
    const target = resolveHarnessAgentTarget({ agentId, folder: cwd || undefined });
    if (target.kind === "none") {
      // An ordinary agent beside a harness: the harness names the program, as before harness agents.
      return no(
        refuse(
          args.harness !== undefined
            ? `agentId does not go with harness: ${NOT_FOR_A_HARNESS.agentId}. Nothing was started.`
            : `${agentId} runs on no coding harness, so start it without cwd or keys. Nothing was started.`,
        ),
      );
    }
    if (args.harness !== undefined) {
      return no(
        refuse(
          `harness does not go with agentId: ${agentId}'s harness is configured on the agent, so name the agent alone. Nothing was started.`,
        ),
      );
    }
    if (target.kind === "refused") {
      return no(refuse(target.error));
    }
    return {
      ok: true,
      subject: { kind: "agent", agentId: target.target.agentId, harness: target.target.harness, cwd },
    };
  }
  if (!harness) {
    return no(refuse("harness names the coding harness to start, such as claude or codex."));
  }
  if (!cwd) {
    return no(
      refuse("cwd is required with harness: the absolute path of the folder it works in, such as its worktree."),
    );
  }
  return { ok: true, subject: { kind: "harness", harness, cwd } };
}

/** `teammate` start with `harness`, or naming a harness agent; the tool has already required `message` and `title`. */
export async function startHarnessTeammate(
  args: Record<string, unknown>,
  options: AgentChatRuntimeOptions,
  deps: StartHarnessDeps = DEFAULT_DEPS,
): Promise<Answer> {
  const read = readSubject(args);
  if (!read.ok) {
    return read.answer;
  }
  const { subject } = read;
  const harness = subject.harness;
  const cwd = subject.cwd;
  const starterKey = readText(options.agentSessionKey);
  for (const [field, why] of Object.entries(NOT_FOR_A_HARNESS)) {
    if (field === "agentId" && subject.kind === "agent") {
      continue;
    }
    if (args[field] !== undefined) {
      return refuse(
        `${field} does not go with ${subject.kind === "agent" ? "a harness agent" : "harness"}: ${why}. Nothing was started.`,
      );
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
  // A new id founds a division that the session started for it leads, and a
  // harness leads nothing (`decideArcStartTeam`).
  if (founds) {
    return refuse(
      `${placed.team} is neither your division nor the one you lead, so naming it founds a division, led by the session started for it as its manager, which a harness cannot be. Name your division, or leave arcDivision out. Nothing was started.`,
    );
  }

  // The keys it reads as files, checked against the harness's own grants before anything exists.
  let keys: Awaited<ReturnType<HarnessStartKeys>> = { ok: true, keys: [] };
  const keyDeps = deps.harnessKeys ?? {
    resolve: resolveHarnessStartKeys,
    write: writeHarnessKeys,
    record: recordHarnessKeyStart,
  };
  if (args.keys !== undefined) {
    // A harness agent is its own Vault recipient, by its id (lane D); a bare harness by its name.
    keys = await keyDeps.resolve({
      keys: args.keys,
      harness: subject.kind === "agent" ? subject.agentId : harness,
      starterKey,
      config: cfg,
    });
    if (!keys.ok) {
      return refuse(keys.error);
    }
  }
  const harnessKeys = keys.ok ? keys.keys : [];

  const namedModel = readText(args.model);
  const label = readText(args.label);
  const start = async (): Promise<Answer> => {
    const model = namedModel ? takeHarnessModel(namedModel, cfg) : undefined;
    if (model && !model.ok) {
      return refuse(model.error);
    }
    const spawned = await deps.spawn(
      {
        task: readText(args.message),
        agentId: subject.kind === "agent" ? subject.agentId : harness,
        ...(cwd ? { cwd } : {}),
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
          if (harnessKeys.length > 0 && !(await keyDeps.write({ sessionKey, keys: harnessKeys }))) {
            throw new Error("The harness's keys could not be recorded: the session store has no row for it.");
          }
        },
      },
    );
    if (spawned.status !== "accepted" || !spawned.childSessionKey) {
      return refuse(spawned.error ?? "The harness could not be started.", spawned.status);
    }
    if (harnessKeys.length > 0) {
      // The durable audit row of the start, once the harness is on its way.
      await keyDeps.record?.({ keys: harnessKeys, harness, cwd: cwd ?? "", starterKey }).catch(() => undefined);
    }
    return {
      status: "accepted",
      sessionKey: spawned.childSessionKey,
      ...(subject.kind === "agent" ? { agentId: subject.agentId } : {}),
      harness,
      ...(label ? { label } : {}),
      ...(placed.team ? { arcDivision: placed.team } : {}),
      ...(placed.role ? { role: placed.role } : {}),
      ...(harnessKeys.length > 0
        ? { keys: harnessKeys.map(({ itemId, env }) => ({ item: `vault:{${itemId}}`, env })) }
        : {}),
      ...(spawned.note ? { note: spawned.note } : {}),
    };
  };
  if (!namedModel) {
    return await start();
  }
  const { result, warning } = await deps.startOutsideRouting(
    { action: "start", model: namedModel },
    { ...options, agentSessionKey: starterKey, config: cfg },
    start,
  );
  // A model outside routing the manager's brief names may bill per use.
  return warning && result.status === "accepted" ? { ...result, warning } : result;
}

/**
 * The model a harness is started on, read and allowed as the pin writer
 * allows an agent's pin: one the one rule lets run by itself, or one the
 * operator said yes to (a card, or the told start's grant). The yes is spent
 * before the start, so two starts at once cannot share it.
 */
export function takeHarnessModel(
  raw: string,
  cfg?: PlayerOneConfig,
): { ok: true; model: string } | { ok: false; error: string } {
  const ref = resolveRefFromTool(raw, cfg);
  if (!ref) {
    return { ok: false, error: `model "${raw}" names no model: write it as provider/model.` };
  }
  const refusal = resolveAgentNotRoutablePinRefusal(ref);
  if (refusal) {
    return { ok: false, error: refusal.message };
  }
  const model = modelKey(ref.provider, ref.model);
  if (!spendAgentNotRoutablePinGrant(ref)) {
    return { ok: false, error: formatNotRoutablePinRefusal(model) };
  }
  return { ok: true, model };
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
