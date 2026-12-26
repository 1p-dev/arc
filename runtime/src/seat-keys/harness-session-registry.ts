/**
 * The endpoint keys of the harness sessions this gateway runs on its own machine, in memory: which key a session
 * holds, and where its harness reaches the model endpoint with it (`harness-session.ts` makes and ends them).
 *
 * The token lives here and in the environment of the processes the acpx plugin spawns for the session
 * (`readHarnessSessionEndpointAccess`), and nowhere else: not in a file, a backup, a log or a session record. A
 * gateway restart forgets every one, and the boot sweep ends their rows (`boot.ts`), since no harness process
 * outlives the gateway that started it.
 *
 * Kept on a global singleton because the acpx plugin reads it through the plugin SDK, which a build may bundle apart
 * from the gateway's copy of this module, as it does the harness's MCP credential. Light on purpose: the SDK subpath
 * that exports the reader is loaded by every ACP backend.
 */

import type { EffortLevel } from "../catalog/catalogue-format.js";
import type { ProtocolProxyId } from "../gateway/protocol-proxy-endpoints.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** One model the endpoint serves the harness: the id it serves it by, and its names in the harnesses' vocabularies. */
export type HarnessEndpointModel = {
  /** As the endpoint serves it, without its provider: what the harness sends. */
  id: string;
  /** The provider it is served from, when the session's profile spans several (`HarnessEndpointModels.provider` else). */
  provider?: string;
  /** The model's name in a harness's own vocabulary, by harness (the catalogue's `harnessNames`: `claude-cli`, ...). */
  names: Partial<Record<string, string>>;
  /** Its context window and output limit in tokens, as the endpoint serves it: a harness that is told its models' sizes. */
  contextWindow?: number;
  maxTokens?: number;
  /**
   * Its reasoning effort as the catalogue gives it (the row's levels, in its order, and the level a fresh session starts
   * on): a harness that is told which efforts its models take (Codex's model catalogue).
   */
  effort?: { levels: string[]; default?: string };
  /**
   * A row that took its provider's default in this build and that not every account of the session's list is known to
   * offer yet (`served-models.ts`): its harness names are held by the rows that held them, so a pick of it is sent by
   * its id.
   */
  waiting?: true;
  /** The wire the endpoint serves it on (`anthropic-messages`, ...), when its row states one. */
  api?: string;
};

/** The models a harness behind the endpoint may name (`gateway/harness-pool/served-models.ts`). */
export type HarnessEndpointModels = {
  /**
   * The session's model: its pin, else the first of its routing profile's that the endpoint serves and its harness's
   * list can serve now, when there is one.
   */
  main?: string;
  /**
   * `main`'s provider (or, with no `main`, the provider its models would come from), so nothing has to guess it: a
   * harness that names models by their qualified ids qualifies a model with no provider of its own with it.
   */
  provider?: string;
  /**
   * The thinking level written on the profile chain entry that `main` landed on (`provider/model[level]`), when that
   * entry named one (`gateway/harness-pool/served-models.ts`).
   */
  thinking?: EffortLevel;
  /** Every model the endpoint serves from the providers of the session's profile, each with its provider. */
  served: HarnessEndpointModel[];
  /** The routing profile the session reads (`agents/routing/profiles.ts`), bound to its key and named in its address. */
  profile?: string;
  /** Optional payer-affinity allowlist per normalized provider from `@<viaProfileId>` candidates. */
  profilePins?: Readonly<Record<string, readonly string[]>>;
  /** The accounts of `profilePins` a person named: only these may be ones used only when picked. */
  personNamedAccounts?: readonly string[];
  /**
   * The entries of the session's profile, in order, each with the account it names; none for a session on a model of its
   * own. The entry a request is on says which account goes first (`gateway/harness-pool/entry-account.ts`).
   */
  entryAccounts?: readonly {
    model: string;
    profileId?: string;
    /** A later entry whose account was removed: a start leaves it out, a chat that had it keeps it. */
    removed?: true;
  }[];
  /** The first entry the start left because the account it names was at its limit, when `main` is a later one's. */
  leftAtLimit?: { model: string; profileId: string };
  /** With no `main`: every entry of the session's profile is written for another harness. */
  onlyForOtherHarnesses?: true;
  /** With no `main`: the entry the start stopped at, whose named account can't be used for it. */
  stoppedAtEntry?: string;
  /** Why, in words that fit after "it". */
  stoppedBecause?: string;
  /**
   * The endpoint surface the session is pointed at, when it is not its harness's own: the translating surface of the
   * same wire for a model outside the own surface's family (Claude Code on a GPT model: `anthropic-any`).
   */
  surface?: ProtocolProxyId;
  /** Set when the session's model is one its harness's wire cannot reach through any surface (Gemini CLI on a GPT model). */
  offWire?: string;
  /**
   * The profile's models the session may move along at a limit, qualified, in its order, when there are more than one
   * (`gateway/harness-pool/translated.ts`).
   */
  chain?: string[];
  /**
   * The profile's models, qualified, that the start passed over for `main` because each waits for the operator's yes
   * (`gateway/harness-pool/model-yes.ts`): asked about once the session's first request is answered.
   */
  waitForYes?: string[];
};

/** What a harness session's processes are handed: the key, and the base URL of each endpoint surface on this machine. */
export type HarnessSessionEndpointAccess = {
  token: string;
  /** By endpoint id (`PROTOCOL_PROXY_ENDPOINTS`): the base URL a harness speaking that wire is configured with. */
  endpoints: Partial<Record<ProtocolProxyId, string>>;
  /**
   * The models it may name, as the endpoint serves them, read at each start and turn: a harness behind the endpoint is
   * pointed at these, so it never asks for a model the endpoint does not serve (roll 120).
   */
  models?: HarnessEndpointModels;
};

export type HeldHarnessSessionKey = {
  keyId: string;
  sessionKey: string;
  harness: string;
  /** Absent while the key is being made: its row exists before its token does. */
  access?: HarnessSessionEndpointAccess;
};

const registry = resolveGlobalSingleton<Map<string, HeldHarnessSessionKey>>(
  Symbol.for("player-one.seat-keys.harness-session-keys"),
  () => new Map(),
);

/**
 * The sessions whose route the manager last decided goes through the endpoint (`routeHarnessSession`), kept apart from
 * their keys. A key can end before the last process spawned for its session: a Trashed chat's cut turn sends acpx's
 * cancel and asks its status after its key went, and the next turn probes a kept handle before it makes a new key.
 * Such a process is still a routed session's, and is spawned as one (roll 126 on mai).
 * Memory only: a restart forgets it with the keys, and a session's next start decides its route again before it spawns.
 */
const routedSessions = resolveGlobalSingleton<Set<string>>(
  Symbol.for("player-one.seat-keys.harness-session-routed"),
  () => new Set(),
);

/** The registry's key for a session: the manager's runtime cache folds case and spaces the same way. */
function slot(sessionKey: string): string {
  return sessionKey.trim().toLowerCase();
}

export function heldHarnessSessionKey(sessionKey: string): HeldHarnessSessionKey | undefined {
  return registry.get(slot(sessionKey));
}

export function holdHarnessSessionKey(held: HeldHarnessSessionKey): void {
  registry.set(slot(held.sessionKey), held);
}

/**
 * Takes the session's key out of the registry and answers it, at once and before anything else runs, so no process
 * spawned from here on is handed it and no start that comes after is given it again.
 */
export function takeHeldHarnessSessionKey(sessionKey: string): HeldHarnessSessionKey | undefined {
  const held = registry.get(slot(sessionKey));
  if (held) {
    registry.delete(slot(sessionKey));
  }
  return held;
}

/** Forgets the key `keyId`, whichever session holds it: it ended, and its token must not be handed out again. */
export function releaseHarnessSessionKeyById(keyId: string): void {
  for (const [key, held] of registry) {
    if (held.keyId === keyId) {
      registry.delete(key);
    }
  }
}

/** Forgets the session's key, only when it is still the one the caller means. */
export function releaseHeldHarnessSessionKey(sessionKey: string, keyId: string): void {
  if (registry.get(slot(sessionKey))?.keyId === keyId) {
    registry.delete(slot(sessionKey));
  }
}

/** Whether this gateway holds key `keyId` for a session: a key it does not hold has no token anywhere. */
export function holdsHarnessSessionKey(keyId: string): boolean {
  for (const held of registry.values()) {
    if (held.keyId === keyId) {
      return true;
    }
  }
  return false;
}

/**
 * The model the session holding key `keyId` was started on, as the endpoint serves it (`models.main`), or undefined
 * when this gateway holds no such key or knows no served model for it. The endpoint's safety net for a harness's key.
 */
export function harnessSessionModelOfKey(keyId: string): { provider?: string; id: string } | undefined {
  for (const held of registry.values()) {
    if (held.keyId === keyId) {
      const models = held.access?.models;
      return models?.main ? { id: models.main, ...(models.provider ? { provider: models.provider } : {}) } : undefined;
    }
  }
  return undefined;
}

/**
 * The models the session holding key `keyId` was given at its start and last turn, with its routing profile: what the
 * endpoint serves that key (`gateway/harness-pool/session-serving.ts`). Undefined when this gateway holds no such key.
 */
export function harnessSessionModelsOfKey(keyId: string): HarnessEndpointModels | undefined {
  for (const held of registry.values()) {
    if (held.keyId === keyId) {
      return held.access?.models;
    }
  }
  return undefined;
}

/**
 * Where and with what the session's harness reaches the model endpoint, or undefined when the session holds no endpoint
 * key now (its key is made at its first turn, or was let go).
 */
export function readHarnessSessionEndpointAccess(sessionKey: string): HarnessSessionEndpointAccess | undefined {
  return registry.get(slot(sessionKey))?.access;
}

/** The manager's route for the session, as it last decided it: through the endpoint, or none (its start was refused). */
export function recordHarnessSessionRoute(sessionKey: string, routed: boolean): void {
  if (routed) {
    routedSessions.add(slot(sessionKey));
  } else {
    routedSessions.delete(slot(sessionKey));
  }
}

/**
 * Whether the session goes through the endpoint, whether or not it holds a key at this moment: a process spawned for it
 * is spawned as a routed session's.
 */
export function harnessSessionGoesThroughEndpoint(sessionKey: string): boolean {
  return routedSessions.has(slot(sessionKey));
}

export function resetHarnessSessionKeysForTests(): void {
  registry.clear();
  routedSessions.clear();
}
