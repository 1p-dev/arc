/**
 * What a harness session opens with, as its facts read now (`HarnessLiveSession`): the adapter's launch, the pool key
 * of a shared adapter, the `session/new` fields for what the adapter supports, the modes it is put in, and a hash of
 * the whole, which tells the session when its facts changed since it opened. For a session on a paired computer it
 * also holds what that computer cannot do (`computer-session.ts`).
 */

import { createHash } from "node:crypto";
import { installEndpointHome, removeEndpointHomePart } from "../../agents/harnesses/endpoint-home.js";
import { harnessRoutesThroughEndpoint } from "../../agents/harnesses/endpoint.js";
import { harnessRunsOnOwnSignIn } from "../../canon/harnesses/index.js";
import { AcpRuntimeError } from "../runtime/errors.js";
import type { ArcMcpOverAcp } from "./arc-mcp-over-acp.js";
import type { ComputerPlace, HarnessComputerSide } from "./computer-session.js";
import { deliverHarnessSession, harnessNeedsOwnProcess } from "./delivery.js";
import { harnessAdapterLaunch } from "./launch.js";
import type { HarnessSessionPlan, LiveSessionDeps } from "./live-session.js";
import { type HarnessSessionRead, harnessOptOutArgs, readHarnessSessionFacts } from "./session-facts.js";
import type { AcpLaunch } from "./transport.js";

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export type PreparedHarnessOpen = {
  launch: AcpLaunch;
  poolKey: string | undefined;
  /**
   * The `session/new` fields for what the adapter supports, with Arc's MCP named at the relay's socket (`relayPath`,
   * the channel's own on a paired computer).
   */
  deliverFor: (
    support: { additionalDirectories: boolean; systemPrompt: boolean },
    relayPath?: string,
  ) => Record<string, unknown>;
  readOnlyMode?: string;
  reachMode?: string;
  install?: () => Promise<void>;
  /** Removes this session's isolated per-session endpoint home when the session ends or fails to start. */
  cleanupSessionHome?: () => Promise<void>;
  routed: boolean;
  signature: string;
  /** For a session held to its folder on a paired computer: the folders its approval prompts may change. */
  folders?: string[];
};

export async function prepareHarnessOpen(params: {
  plan: HarnessSessionPlan;
  deps: LiveSessionDeps;
  computerSide: HarnessComputerSide | undefined;
  /** Arc's MCP inside the connection, for a harness that takes it so. */
  arcMcp: ArcMcpOverAcp | undefined;
  /** The password of the adapter's own loopback server, for a harness that serves one (`acp.serverPasswordEnv`). */
  serverPassword?: string;
}): Promise<PreparedHarnessOpen> {
  const { plan, deps, computerSide, arcMcp } = params;
  const place: ComputerPlace | undefined = await computerSide?.place();
  const ownProcess = harnessNeedsOwnProcess(plan.definition);
  // Read with the rest of its facts, as it opens and before each turn: a change reopens a running session at its next
  // turn, with its environment fixed again from then on (`gateway/harness-pool/reporting.ts`).
  const reporting = deps.reporting?.(plan.definition.id) ?? { reporting: false, connectors: false };
  const read = readHarnessSessionFacts({
    reporting,
    sessionKey: plan.sessionKey,
    definition: plan.definition,
    cwd: place?.cwd ?? plan.cwd,
    // On a computer the folder is the agent's own there, and nothing of this installation's is open to it.
    additionalDirectories: place ? [] : plan.additionalDirectories,
    ...(plan.systemPrompt ? { systemPrompt: plan.systemPrompt } : {}),
    readOnly: plan.readOnly,
    mcpServers: plan.mcpServers,
    ...(computerSide && place
      ? {
          remote: {
            endpoints: deps.computer?.publicEndpoints(),
            // A process of its own took its environment when it started: its key files are told in words.
            keyFiles: ownProcess ? {} : computerSide.keyFileEnvironment(),
            harnessesRoot: place.harnessesRoot,
            paths: computerSide.where.paths,
          },
        }
      : {}),
  });
  if (computerSide) {
    refuseOnComputer(plan, deps, read);
  }
  refuseOwnSignInHere(plan, computerSide);
  refuseWithoutKey(plan, read);
  // Arc's own MCP as the harness's route says, beside the servers the agent selected (`arc-mcp.ts`), here and on a
  // computer alike.
  const arc = await deps.arcMcp({ plan, overAcp: arcMcp, computerSide });
  const passwordEnv = plan.definition.acp.serverPasswordEnv;
  const facts = {
    ...read.facts,
    env: {
      ...read.facts.env,
      ...arc.env,
      ...(passwordEnv && params.serverPassword ? { [passwordEnv]: params.serverPassword } : {}),
    },
    ...(place ? { reach: place.reach } : {}),
  };
  const deliver = (support: { additionalDirectories: boolean; systemPrompt: boolean }, relayPath?: string) => {
    const result = deliverHarnessSession({
      definition: plan.definition,
      facts: { ...facts, mcpServers: [...arc.servers(relayPath), ...read.facts.mcpServers] },
      support,
    });
    if (!result.ok) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", result.error);
    }
    return result.delivery;
  };
  // The process's own variables do not depend on what the adapter supports.
  const first = deliver({ additionalDirectories: false, systemPrompt: false });
  const homeEnv = plan.definition.settings.homeEnv;
  const poolKey = ownProcess
    ? undefined
    : [
        plan.definition.id,
        read.routed ? "endpoint" : "own",
        (homeEnv && read.facts.env[homeEnv]) || "default",
        computerSide && place ? computerSide.poolKeyPart(place.reach) : "local|instance",
      ].join("|");
  // A shared adapter's process is started in the session's settings home too, which its pool key keeps one process
  // per: the adapter reads that home itself (Claude Code's settings and session list, a load's transcript), not only
  // the CLI it starts for each session. A path, never a secret.
  const home = homeEnv ? read.facts.env[homeEnv] : undefined;
  // A harness on its own sign-in whose agent has a sign-in home of its own there runs its CLI in that home,
  // with git's and the XDG settings kept the account's own (`place/sign-in-home-env.ts`). In the launch, so it is in
  // the signature: a session opened in another home reopens in this one.
  const signInHome = place && ownProcess ? await computerSide?.signInHomeEnv() : undefined;
  // With no home of its own it runs on the coders' own sign-in store there when that holds a sign-in, the account Arc
  // shows for the computer; in the launch, and so in the signature, for the same reason.
  const signInEnv = signInHome ?? (place && ownProcess ? await computerSide?.signInStoreEnv() : undefined);
  const sessionProcessEnv = signInEnv ? { ...first.processEnv, ...signInEnv } : first.processEnv;
  const processEnv = ownProcess ? sessionProcessEnv : homeEnv && home ? { [homeEnv]: home } : undefined;
  // On a paired computer, the place supplies the adapter's command (and resolves any CLI path it finds there)
  // and any computer-side launch environment (such as PATH with ~/.local/bin on a POSIX computer).
  const adapter = place ? await computerSide?.adapterCommand() : undefined;
  const placeEnv = place ? await computerSide?.launchEnv() : undefined;
  const launch = harnessAdapterLaunch({
    definition: plan.definition,
    cwd: place ? (ownProcess ? place.cwd : place.processCwd) : ownProcess ? plan.cwd : deps.sharedProcessCwd(),
    ...(processEnv ? { sessionEnv: processEnv } : {}),
    ...(placeEnv && Object.keys(placeEnv).length > 0 ? { placeEnv } : {}),
    ...(place ? { onComputer: true } : {}),
    ...(adapter ? { adapter } : {}),
  });
  // Arc's bridge on the command line, for a harness that takes stdio servers only at launch, and its reporting
  // switches for one that takes them there (Copilot's): the process is the session's.
  const launchArgs = ownProcess
    ? [...(arc.launchArgs ?? []), ...harnessOptOutArgs(plan.definition, reporting.reporting)]
    : [];
  const launched = launchArgs.length > 0 ? { ...launch, args: [...launch.args, ...launchArgs] } : launch;
  const openKeysEnv =
    computerSide && ownProcess && computerSide.supportsOpenKeys()
      ? Object.keys(computerSide.keyFileEnvironment()).toSorted()
      : undefined;
  const computerConnId = openKeysEnv && openKeysEnv.length > 0 ? computerSide?.connectionId() : undefined;
  return {
    // The relay is the session's because the process is (a `stdio-bridge` harness runs one per session).
    launch: ownProcess && arc.relay ? { ...launched, relay: arc.relay } : launched,
    poolKey,
    deliverFor: (support, relayPath) => deliver(support, relayPath).params,
    ...(first.readOnlyMode ? { readOnlyMode: first.readOnlyMode } : {}),
    ...(first.reachMode ? { reachMode: first.reachMode } : {}),
    ...(read.endpointSettings ? { install: endpointSettingsInstaller(plan, read.endpointSettings, computerSide) } : {}),
    ...(read.endpointSettings?.perSession && read.endpointSettings.part
      ? {
          cleanupSessionHome: endpointSessionHomeCleaner(plan.definition.id, read.endpointSettings.part, computerSide),
        }
      : {}),
    routed: read.routed,
    ...(place?.reach === "folder" ? { folders: [place.cwd] } : {}),
    // The whole of what it would open with, secrets included, as a hash only: never logged, never kept as text.
    signature: hash({
      launch: ownProcess ? launched : undefined,
      poolKey,
      params: first.params,
      ...(first.configFileOverrides ? { configFileOverrides: first.configFileOverrides } : {}),
      ...(openKeysEnv !== undefined ? { openKeysEnv } : {}),
      ...(computerConnId !== undefined ? { computerConnId } : {}),
    }),
  };
}

/**
 * No harness runs on a login of its own (Frank, 22 Nov 2026), and a process opened with no endpoint key would start on
 * its harness's default home and whatever sign-in sits there (`~/.claude`, where the toolbox keeps the operator's).
 * A turn makes its key first; whatever else would open one keyless (a cut turn's cancel or status after its key went, a
 * kept handle's probe) is refused, before anything starts (re-review of lane W, A).
 */
function refuseWithoutKey(plan: HarnessSessionPlan, read: HarnessSessionRead): void {
  if (!read.keyed && harnessRoutesThroughEndpoint(plan.definition.id)) {
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      `${plan.definition.displayName} runs only through Arc's endpoint, and this session holds no key for it now, so no process was started for it. Its next message makes one.`,
    );
  }
}

/**
 * A harness on the person's own sign-in runs only on its paired computer (Frank, 26 Nov 2026): on this installation it
 * would start on whatever sign-in sits in the gateway's home, so it is refused before anything starts, whatever the
 * control plane decided (`acp/control-plane/harness-endpoint.ts` refuses it there first).
 */
function refuseOwnSignInHere(plan: HarnessSessionPlan, computerSide: HarnessComputerSide | undefined): void {
  if (!computerSide && harnessRunsOnOwnSignIn(plan.definition.id)) {
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      `${plan.definition.displayName} runs only on the paired computer where its own sign-in was made, never on this installation, so no process was started for it here.`,
    );
  }
}

/** What a session on a paired computer cannot do there, refused before anything starts. */
function refuseOnComputer(
  plan: HarnessSessionPlan,
  deps: LiveSessionDeps,
  read: ReturnType<typeof readHarnessSessionFacts>,
): void {
  const { definition } = plan;
  const where = plan.computer?.name ?? "that computer";
  if (read.routed && !deps.computer?.publicEndpoints()) {
    throw new AcpRuntimeError(
      "ACP_SESSION_INIT_FAILED",
      `${definition.displayName} on ${where} calls its models at this installation's public address, and this installation has none set, so it was not started there.`,
    );
  }
}

/**
 * Writes the harness's settings for Arc's endpoint into its settings home before it starts: in this installation's
 * state dir, or in Arc's folder for it on the paired computer it runs on (`remote-folder.ts`), the same files either way.
 */
function endpointSettingsInstaller(
  plan: HarnessSessionPlan,
  settings: NonNullable<HarnessSessionRead["endpointSettings"]>,
  computerSide: HarnessComputerSide | undefined,
): () => Promise<void> {
  const harness = plan.definition.id;
  return async () => {
    const files = await settings.files();
    if (computerSide) {
      await computerSide.writeEndpointFolder({ harness, part: settings.part, files, expected: settings.home.dir });
      return;
    }
    await installEndpointHome({ harness, ...(settings.part ? { part: settings.part } : {}), files });
  };
}

/** Removes an isolated per-session endpoint settings folder when the session ends or fails before opening. */
function endpointSessionHomeCleaner(
  harness: string,
  part: string,
  computerSide: HarnessComputerSide | undefined,
): () => Promise<void> {
  return async () => {
    if (computerSide) {
      await computerSide.removeEndpointFolder({ harness, part });
      return;
    }
    await removeEndpointHomePart({ harness, part });
  };
}
