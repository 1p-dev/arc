import path from "node:path";
import { HARNESSES, type HarnessDefinition, type HarnessId, harnessIdOf } from "../../canon/harnesses/index.js";
import { ROUTING_PROFILE_PATH_SEGMENT } from "../../gateway/protocol-proxy-endpoints.js";
import type { HarnessSessionEndpointAccess } from "../../seat-keys/harness-session-registry.js";
import { isRoutingProfileId } from "../routing/profile-id.js";
import { harnessBehaviour } from "./behaviour.js";
import { harnessEndpointHome } from "./endpoint-home.js";
import { type EndpointModelNaming, qualifiedModelNaming } from "./endpoint-models.js";
import type { EndpointSettingsHome, EndpointSettingsInput, HarnessBehaviour } from "./types.js";

/**
 * How each harness is pointed at Arc's model endpoint when its session goes through it, with the session's own
 * endpoint key (`seat-keys/harness-session.ts`; the gateway decides which sessions do,
 * `acp/control-plane/harness-endpoint.ts`). The surface a harness speaks and how it names models are facts of its
 * definition (`canon/harnesses/<id>.ts`); the environment and settings files it reads them from are its behaviour
 * (`agents/harnesses/<id>.ts`).
 *
 * - Claude Code speaks Anthropic Messages to the strict surface, which forwards its requests untouched, and is handed
 *   the ids the endpoint serves in the variables it reads its model and aliases from. The model Arc sets is
 *   translated into Claude Code's alias for it behind a gateway (`harnessEndpointModelValue`), and what it lists is
 *   read back into Arc's names; its own `default` is the session's model (`slots.mainAlias`, A-1125-17). Proven on a runner with the real Claude Code against a stand-in that serves only the 5.x ids
 *   (2026-11-17). Any id it still names that the endpoint does not serve is served there as the session's model
 *   (`gateway/harness-pool/model-id.ts`).
 * - Codex speaks the Responses API to the OpenAI surface, from a Codex home of Arc's with that provider, the session's
 *   model and a catalogue of the served models, and names models by the bare ids the endpoint lists.
 * - Kimi Code and OpenCode bring no model list of their own for a provider they are given: each speaks chat
 *   completions to the OpenAI surface, from settings of Arc's listing only the models the endpoint serves from the
 *   session model's provider, by the qualified ids that surface takes (`endpoint-models.ts`).
 * - Gemini CLI speaks the Gemini API's own wire to the `google` surface, which forwards its requests to Google, from a
 *   home of Arc's whose settings name Gemini CLI's gateway sign-in, and names models by the bare ids the endpoint lists.
 */

type HarnessEndpoint = NonNullable<HarnessDefinition["endpoint"]>;

/** The harness a session's agent names, when it goes through the endpoint: the surface it speaks and its settings. */
function routedHarness(agent: string | undefined):
  | {
      id: HarnessId;
      endpoint: HarnessEndpoint;
      names?: EndpointModelNaming;
      settings: NonNullable<HarnessBehaviour["endpoint"]>;
    }
  | undefined {
  const id = harnessIdOf(agent);
  const endpoint = id ? HARNESSES[id].endpoint : undefined;
  const settings = id ? harnessBehaviour(id).endpoint : undefined;
  if (!id || !endpoint || !settings) {
    return undefined;
  }
  const names = modelNamingOf(endpoint, HARNESSES[id].models.control);
  return { id, endpoint, settings, ...(names ? { names } : {}) };
}

/**
 * How Arc names a served model and how the harness does, for a harness that knows models behind the endpoint by other
 * names than the ones Arc's model control sends; undefined for one whose names do not change.
 */
function modelNamingOf(
  endpoint: HarnessEndpoint,
  control: HarnessDefinition["models"]["control"],
): EndpointModelNaming | undefined {
  const naming = endpoint.models;
  if (naming.kind === "catalogue-names") {
    return {
      arc: (model) => (control.kind === "catalogue-name" ? model.names[control.key] : model.id),
      harness: (model) => model.names[naming.key],
    };
  }
  if (naming.kind === "qualified") {
    return qualifiedModelNaming(naming.prefixed && endpoint.settingsProvider ? `${endpoint.settingsProvider}/` : "");
  }
  return undefined;
}

export function harnessRoutesThroughEndpoint(agent: string | undefined): boolean {
  return routedHarness(agent) !== undefined;
}

/**
 * What one spawn of a routed session's harness is given: its environment, and the settings to write first into its
 * settings home, on whichever machine it runs (the caller writes them: here, or through its computer).
 */
export type HarnessEndpointSpawn = {
  environment: Record<string, string>;
  /** Settings for this session alone, for a harness that takes them per session (`HarnessBehaviour`). */
  sessionSettings?: Record<string, unknown>;
  settings?: {
    /** The folder in the harness's root of settings homes they go in, when it keeps them apart. */
    part?: string;
    /** True when `part` is an isolated per-session folder that should be removed when the session ends. */
    perSession?: true;
    home: EndpointSettingsHome;
    files: () => Promise<Record<string, string>>;
  };
};

export type HarnessEndpointSessionOptions = {
  /** Short stable tag for the session (`harnessSessionTag`), used when a per-session home is needed. */
  tag?: string;
  /** Config overrides that travel in the session's settings file instead of an environment variable. */
  configOverrides?: Readonly<Record<string, string>>;
  /** Path joiner for the target machine (POSIX or Win32); inferred from `root` when omitted. */
  joinPath?: (...parts: string[]) => string;
};

/**
 * The session's endpoint settings for the harness about to be spawned, or undefined when it goes through no endpoint:
 * a harness with no route there, a session with no endpoint key, or a surface the gateway did not hand over.
 */
export function harnessEndpointSpawn(
  agent: string | undefined,
  access: HarnessSessionEndpointAccess | undefined,
  /** The harness's root of settings homes where it runs; this installation's (`harnessEndpointHome`) when absent. */
  root?: string,
  /** The agent whose session it is, for a harness that keeps its settings home per agent. */
  agentId?: string,
  /** The session reports to the harness's maker (`EndpointSettingsInput.reporting`); off when absent. */
  reporting?: boolean,
  /** Session-scoped options (such as per-session config overrides that do not fit in an env var). */
  session?: HarnessEndpointSessionOptions,
): HarnessEndpointSpawn | undefined {
  const routed = routedHarness(agent);
  const baseUrl = routed && access ? endpointAddress(access, routed.endpoint.surface) : undefined;
  if (!routed || !access || !baseUrl) {
    return undefined;
  }
  const { environment, part, sessionPart, files, sessionSettings } = routed.settings;
  const input: EndpointSettingsInput = {
    baseUrl,
    token: access.token, // secret-scan-ok: hands the session's key on, no literal
    ...(access.models ? { models: access.models } : {}),
    ...(agentId ? { agentId } : {}),
    ...(reporting ? { reporting } : {}),
    ...(session?.tag ? { sessionTag: session.tag } : {}),
    ...(session?.configOverrides ? { configOverrides: session.configOverrides } : {}),
  };
  const ownedFolder = sessionPart?.(input);
  const folder = ownedFolder ?? part?.(input);
  const rootDir = root ?? harnessEndpointHome(routed.id);
  const join = session?.joinPath ?? (rootDir.includes("\\") ? path.win32.join : path.posix.join);
  const home: EndpointSettingsHome = { root: rootDir, dir: folder ? join(rootDir, folder) : rootDir };
  const perSession = sessionSettings?.(input);
  return {
    environment: environment(input, home),
    ...(perSession ? { sessionSettings: perSession } : {}),
    ...(files
      ? {
          settings: {
            ...(folder ? { part: folder } : {}),
            ...(ownedFolder ? { perSession: true as const } : {}),
            home,
            files: () => files(input, home),
          },
        }
      : {}),
  };
}

/**
 * The address a routed session's harness calls: the surface its start chose (its own, or its wire's translating one
 * for a model outside the own surface's family), with the session's routing profile in it (`<surface>/p/<profile>`),
 * which the endpoint holds to the profile the session's key is bound to (`gateway/protocol-proxy-profile-path.ts`).
 * Undefined when the gateway handed over no such surface.
 */
export function endpointAddress(
  access: HarnessSessionEndpointAccess,
  own: HarnessEndpoint["surface"],
): string | undefined {
  const base = access.endpoints[access.models?.surface ?? own];
  const profile = access.models?.profile;
  return base && profile && isRoutingProfileId(profile) ? `${base}${ROUTING_PROFILE_PATH_SEGMENT}${profile}` : base;
}

/**
 * The model value to set on a routed session's harness: Arc's name for a model (`value`, in the catalogue's `arc`
 * vocabulary for the harness, or the bare id) as the harness knows it behind the endpoint. Unchanged for a session that
 * goes through no endpoint, a harness whose names do not change, and a model the catalogue has no such name for.
 */
export function harnessEndpointModelValue(
  agent: string | undefined,
  access: HarnessSessionEndpointAccess | undefined,
  value: string,
): string {
  const routed = routedHarness(agent);
  const names = routed?.names;
  const served = access?.models?.served;
  if (!names || !served) {
    return value;
  }
  const model = served.find((candidate) => names.arc(candidate) === value || candidate.id === value);
  if (!model) {
    return value;
  }
  const provider = model.provider ?? access?.models?.provider;
  // A model the harness has no name of its own for, on its wire's translating surface, by the qualified id it takes.
  return names.harness(model, provider) ?? (access?.models?.surface && provider ? `${provider}/${model.id}` : value);
}

/** Claude Code marks the 1M-context variant of a model it lists behind a gateway with this suffix (`opus[1m]`). */
const CONTEXT_VARIANT_SUFFIX = /\[1m\]$/u;

/**
 * The reverse of `harnessEndpointModelValue`, for what a routed session's harness lists: its name for a model behind
 * the endpoint (`sonnet`, `opus[1m]`) as Arc names it (`sonnet`, `opus`). The harness's name for its own main slot
 * (`slots.mainAlias`, Claude Code's `default`) is the session's model, whatever that is. Unchanged when there is no
 * such name.
 */
export function harnessEndpointArcModelName(
  agent: string | undefined,
  access: HarnessSessionEndpointAccess | undefined,
  listed: string,
): string {
  const routed = routedHarness(agent);
  const names = routed?.names;
  const served = access?.models?.served;
  if (!names || !served) {
    return listed;
  }
  const base = listed.replace(CONTEXT_VARIANT_SUFFIX, "");
  const provider = access?.models?.provider;
  const main = access?.models?.main;
  const mainAlias = routed?.endpoint.slots?.mainAlias;
  if (mainAlias !== undefined && base === mainAlias) {
    // Never left as the name it is: in Arc's vocabulary the same word may be another model.
    const runs = served.find(
      (candidate) => candidate.id === main && (candidate.provider === undefined || candidate.provider === provider),
    );
    return (runs && names.arc(runs)) ?? main ?? listed;
  }
  const model = served.find(
    (candidate) => names.harness(candidate, candidate.provider ?? provider) === base || candidate.id === base,
  );
  return (model && names.arc(model)) ?? listed;
}
