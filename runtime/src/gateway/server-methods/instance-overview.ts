/**
 * `instance.overview` -- one read of "what is this instance", for every shell
 * that has to draw an instance before it can draw anything else.
 *
 * The Sidekick companion's Connections page needs a gateway's version and
 * uptime, its agents with names and avatars, session counts and the signed-in
 * user, and so will the browser extension and the chat windows. Operator ruling
 * (2026-09-06, private-repo/1p/plans/sidekick/PLAN.md section 6): centralise that in one
 * gateway method rather than have each surface assemble it from four calls.
 *
 * It is callable by BOTH gateway roles -- the companion connects as a `node`,
 * the web client as an `operator` -- which is why the method is named in
 * `DUAL_ROLE_METHODS` (method-scopes.ts). That set exists so a node can be given
 * this one read without being handed the operator surface: the closed node set
 * is unchanged, so `agents.list` and the rest stay operator-only.
 *
 * Nothing here computes a fact of its own. The agent roster is the same slim
 * health snapshot the hello frame carries, the avatar URLs are the ones
 * `agents.list` returns, the counts are `status`'s (getStatusSessionTotals), and the site fields are the
 * ones `/__branding__` serves. A second implementation of any of those would be
 * a second answer to drift from.
 */
import { readBrandingIndex } from "../../branding/materialise.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import type { SlimHealthSummary } from "../../commands/health.js";
import { getStatusSessionTotals } from "../../commands/status.js";
import { loadConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneBuildInfo } from "../../platform/build-info.js";
import { readSiteSettings, toClientSettings } from "../../platform/site-settings.js";
import { resolveRuntimeServiceVersion } from "../../version.js";
import { peekProcessPlayerOneAuthService } from "../player-one-auth-process.js";
import { parseGatewayRole } from "../role-policy.js";
import { getGatewayBootedAtMs, getSlimHealthCache } from "../server/health-state.js";
import {
  listInstanceOverviewNodeWatchers,
  markInstanceOverviewNodeWatcher,
} from "../server/instance-overview-events.js";
import { listAgentsForGateway } from "../session-utils.js";
import type { GatewayClient, GatewayRequestHandlers } from "./types.js";

export const INSTANCE_OVERVIEW_METHOD = "instance.overview";
export const INSTANCE_OVERVIEW_CHANGED_EVENT = "instance.overview.changed";

const logInstanceOverview = createSubsystemLogger("gateway/instance-overview");

export type InstanceOverviewAgent = {
  id: string;
  name?: string;
  isDefault: boolean;
  /** Relative, exactly as `agents.list` gives it: `/__avatars__/<id>?v=<fingerprint>`. */
  avatarUrl?: string;
  sessions: { count: number };
  heartbeat?: { enabled: boolean; every: string; model?: string };
};

export type InstanceOverviewUser = { id: string; username: string };

export type InstanceOverview = {
  server: { version: string; commit?: string; builtAt?: string; uptimeMs: number; bootedAtMs: number };
  /**
   * `accentColor` was here until Branding's colours were retired
   * (private-repo/1p/plans/ui-shell/ B66, 2026-10-13). It is omitted now, exactly as it
   * always was for a tenant that never set one, which Sidekick's
   * `OverviewSite` reads as `accent_color: None`.
   */
  site: { name: string; hasLogo: boolean };
  agents: InstanceOverviewAgent[];
  sessions: { count: number };
  models?: { default?: string };
  user?: InstanceOverviewUser;
};

/**
 * Avatar URLs by agent id, from the builder `agents.list` uses. Only agents with
 * a configured avatar have one, which is why the field is optional here too --
 * a caller that draws a fallback face must be able to tell "no avatar" from
 * "avatar not resolved yet", and an invented URL would 404 instead.
 */
function avatarUrlsByAgentId(): Map<string, string> {
  const urls = new Map<string, string>();
  const { agents } = listAgentsForGateway(loadConfig());
  for (const agent of agents) {
    const url = agent.identity?.avatarUrl;
    if (url) {
      urls.set(agent.id, url);
    }
  }
  return urls;
}

/** One slim agent as this builder is willing to receive it: every field suspect. */
type SlimHealthAgent = SlimHealthSummary["agents"][number];
type LooseSlimHealthAgent = Partial<SlimHealthAgent>;

/**
 * The slim health cache's agent roster, or null when there is no cache at all.
 *
 * A cache that EXISTS is the roster even when it carries no agents: the roster
 * and the hello frame must agree, and falling back to config for a primed cache
 * would make them disagree. Only the absent cache (the boot window, before the
 * first refresh) hands the question to config.
 *
 * The shape is checked rather than trusted. `agents` is typed as an array but
 * the cache is a plain object built elsewhere, and a cache without it turned
 * `slim.agents.map` into a TypeError on a path that runs for every change
 * event -- an unhandled rejection per event rather than a missing row.
 */
function readSlimHealthRoster(): Array<LooseSlimHealthAgent | null> | null {
  const slim: Partial<SlimHealthSummary> | null = getSlimHealthCache();
  if (!slim) {
    return null;
  }
  const agents: unknown = slim.agents;
  return Array.isArray(agents) ? (agents as Array<LooseSlimHealthAgent | null>) : [];
}

/**
 * The agent rows. The slim health cache is the roster whenever it exists, so
 * this method and the hello frame never disagree about which agents there are.
 * Before the first refresh primes it (the boot window) the config roster stands
 * in, with the counts it cannot know left at zero rather than guessed.
 */
function buildAgentRows(): InstanceOverviewAgent[] {
  const avatarUrls = avatarUrlsByAgentId();
  const slimAgents = readSlimHealthRoster();
  if (slimAgents) {
    const rows: InstanceOverviewAgent[] = [];
    for (const entry of slimAgents) {
      const agent: LooseSlimHealthAgent = entry ?? {};
      const agentId = typeof agent.agentId === "string" ? agent.agentId : "";
      if (!agentId) {
        // A row with no id is not addressable by any consumer -- it would draw
        // as a blank card and match no session. Dropping it beats inventing one.
        continue;
      }
      const row: InstanceOverviewAgent = {
        id: agentId,
        isDefault: agent.isDefault === true,
        sessions: { count: agent.sessions?.count ?? 0 },
        heartbeat: agent.heartbeat,
      };
      if (agent.name !== undefined) {
        row.name = agent.name;
      }
      const avatarUrl = avatarUrls.get(agentId);
      if (avatarUrl) {
        row.avatarUrl = avatarUrl;
      }
      rows.push(row);
    }
    return rows;
  }
  const { defaultId, agents } = listAgentsForGateway(loadConfig());
  return agents.map((agent) => {
    const row: InstanceOverviewAgent = {
      id: agent.id,
      isDefault: agent.id === defaultId,
      sessions: { count: 0 },
    };
    if (agent.name !== undefined) {
      row.name = agent.name;
    }
    const avatarUrl = avatarUrls.get(agent.id);
    if (avatarUrl) {
      row.avatarUrl = avatarUrl;
    }
    return row;
  });
}

/** The site fields `/__branding__` serves, read the same way it reads them. */
async function buildSite(): Promise<InstanceOverview["site"]> {
  const stateDir = resolvePlayerOneStateDir();
  try {
    const settings = await readSiteSettings(stateDir);
    const client = toClientSettings(settings, await readBrandingIndex(stateDir), { includeHelpUrl: false });
    return { name: settings.siteName, hasLogo: client.hasSiteLogo };
  } catch {
    // Branding is decoration. An unreadable settings file must not deny a
    // companion the version and agent roster it connected for.
    return { name: "", hasLogo: false };
  }
}

/**
 * The user behind an operator connection, or undefined. Node connections never
 * get one: a companion is a computer, not a person, and its pairing names a
 * device rather than a session. Undefined is a normal answer for an operator
 * too -- direct-mode and CLI clients carry a token, not a sign-in.
 */
function resolveConnectionUser(client: GatewayClient | null): InstanceOverviewUser | undefined {
  const deviceId = client?.connect?.device?.id?.trim();
  if (!deviceId) {
    return undefined;
  }
  const user = peekProcessPlayerOneAuthService()?.getUserByDeviceId(deviceId);
  return user ? { id: user.id, username: user.username } : undefined;
}

/**
 * Build the payload. `client` is omitted by the event path, which fans one
 * payload out to many connections and so cannot carry a per-connection `user`.
 */
export async function buildInstanceOverview(client?: GatewayClient | null): Promise<InstanceOverview> {
  const build = getPlayerOneBuildInfo();
  // The two scalars this payload takes from `status` -- `sessions.count` and
  // `sessions.defaults.model` -- read by the helpers that compute them there,
  // without the rest of the summary. The full summary resolved a model for every
  // recent session row; on a 10k-session instance that held the event loop
  // for 4-6 s on every health refresh, since this builder runs on each one.
  // Neither field is what the redacting projection protects (the store paths
  // and the recent-session detail are, and neither is read here): a default
  // model name is already a READ through `models.list`.
  const totals = await getStatusSessionTotals();
  const overview: InstanceOverview = {
    server: {
      version: resolveRuntimeServiceVersion(process.env),
      uptimeMs: Math.round(process.uptime() * 1000),
      bootedAtMs: getGatewayBootedAtMs(),
    },
    site: await buildSite(),
    agents: buildAgentRows(),
    sessions: { count: totals.count },
  };
  if (build.commit) {
    overview.server.commit = build.commit;
  }
  if (build.builtAt) {
    overview.server.builtAt = build.builtAt;
  }
  const defaultModel = totals.defaultModel;
  if (defaultModel) {
    overview.models = { default: defaultModel };
  }
  const role = parseGatewayRole(client?.connect?.role ?? "operator");
  if (role === "operator") {
    const user = resolveConnectionUser(client ?? null);
    if (user) {
      overview.user = user;
    }
  }
  return overview;
}

/**
 * Build the function that sends `instance.overview.changed`. It refuses to send
 * an event whose material fields match the last one, so a trigger may fire on
 * any suspicion -- a health refresh, a config reload -- without having to work
 * out whether the change was visible here.
 *
 * `uptimeMs` is deliberately outside the fingerprint. It moves on every build,
 * so including it would make every refresh "a change" and turn the trigger into
 * a 30-second timer that coalesced nothing.
 *
 * The event carries no `user`: one payload fans out to many connections, and
 * that field differs per connection. It stays on the method's reply.
 *
 * It never throws. The event fires on every health refresh and every config
 * reload, so a build that fails once fails on every trigger for as long as the
 * cause lasts, and the caller is a fire-and-forget `void` with nowhere to put a
 * rejection: the whole failure reached the operator as a wall of unhandled
 * rejections and no event. A failed build now costs one warn line and one
 * skipped event, and the next trigger tries again. The line is emitted once per
 * distinct message so a persistent cause does not become the log.
 */
export function createInstanceOverviewEmitter(deps: {
  broadcast: (event: string, payload: unknown) => void;
  nodeSendEvent: (opts: { nodeId: string; event: string; payloadJSON?: string | null }) => void;
}): () => Promise<void> {
  let lastFingerprint: string | null = null;
  const warnedMessages = new Set<string>();
  return async () => {
    let overview: InstanceOverview;
    try {
      overview = await buildInstanceOverview();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!warnedMessages.has(message)) {
        warnedMessages.add(message);
        logInstanceOverview.warn(`skipped ${INSTANCE_OVERVIEW_CHANGED_EVENT}: ${message}`);
      }
      return;
    }
    const fingerprint = JSON.stringify([
      overview.server.version,
      overview.server.commit ?? null,
      overview.site,
      overview.agents,
      overview.sessions.count,
      overview.models?.default ?? null,
    ]);
    if (fingerprint === lastFingerprint) {
      return;
    }
    lastFingerprint = fingerprint;
    deps.broadcast(INSTANCE_OVERVIEW_CHANGED_EVENT, overview);
    const watchers = listInstanceOverviewNodeWatchers();
    if (watchers.length === 0) {
      return;
    }
    const payloadJSON = JSON.stringify(overview);
    for (const nodeId of watchers) {
      deps.nodeSendEvent({ nodeId, event: INSTANCE_OVERVIEW_CHANGED_EVENT, payloadJSON });
    }
  };
}

export const instanceOverviewHandlers: GatewayRequestHandlers = {
  [INSTANCE_OVERVIEW_METHOD]: async ({ client, respond }) => {
    // A node that has asked once is pushed to for the rest of its connection.
    // Registering here rather than through a separate subscribe call is the
    // point: one method call is the whole contract, so a companion cannot end
    // up reading a snapshot it never learns has gone stale.
    if (parseGatewayRole(client?.connect?.role ?? "operator") === "node") {
      const nodeId = client?.connect?.device?.id ?? client?.connect?.client?.id ?? "";
      markInstanceOverviewNodeWatcher(nodeId);
    }
    respond(true, await buildInstanceOverview(client), undefined);
  },
};
