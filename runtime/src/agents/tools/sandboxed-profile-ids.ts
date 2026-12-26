/**
 * Stand-in account ids for sandboxed callers of main-only tools.
 *
 * A sandboxed caller (a trusted main agent whose exec runs in a Docker sandbox) needs ids to address accounts,
 * so it sees each id whose tail is not one Arc gives itself as a stand-in, `<provider>:acct-<10 hex>`, and its stand-ins are mapped back to the real
 * id on the way in. Ids whose tail names nobody (`default`, `account-<n>`, an opaque `acct-<8 hex>`, `api-key`,
 * `platform`, an Arc-named router account `a<n>` or `<provider>:via:<adapter>:a<n>`) are shown as they are.
 *
 * The stand-in is an HMAC-SHA256 of the real id under a key derived from the gateway device identity's private key.
 * That key lives in the gateway state directory, outside the sandbox's mounts, and no agent tool returns it, so a
 * sandboxed caller cannot recompute a stand-in from a guessed email. With no identity, a per-process random key is
 * used and stand-ins change on restart.
 *
 * The mapping is never logged.
 */

import { createHmac, randomBytes } from "node:crypto";
import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { MACHINE_SIGN_IN_PROVIDERS } from "../../canon/machine-sign-in.js";
import { parseVirtualAccountProfileId } from "../../canon/provider-account-subject.js";
import { loadConfig } from "../../config/config.js";
import { resolveCanonicalGatewayDeviceIdentity } from "../../infra/canonical-gateway-device.js";
import { loadAuthProfileStore, loadAuthProfileStoreForRuntime } from "../auth-profiles/store.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { KNOWN_PROVIDERS, USER_ADDRESS_PROVIDER_CARDS } from "../providers/known-providers.js";

const STAND_IN_KEY_DOMAIN = "player-one:sandboxed-profile-id:v1";
const STAND_IN_HEX_CHARS = 10;
const STAND_IN_RE = /^([^:\s]+):acct-([0-9a-f]{10,64})$/iu;

/** Arc's own router account names (`a1`, `a2`, ...), as `auth-profiles/adapter-naming.ts` gives them. */
const ARC_ROUTER_NAME_RE = /^a[1-9]\d{0,6}$/u;
const SAFE_TAIL_RES = [
  /^default$/u,
  /^account-\d{1,6}$/u,
  /^acct-[0-9a-f]{8}$/u,
  /^api-key$/u,
  /^platform$/u,
  ARC_ROUTER_NAME_RE,
] as const;

/** True for a router account name Arc gives itself; any other is the owner's own, which may name the person. */
export function isArcRouterAccountName(name: unknown): boolean {
  return typeof name === "string" && ARC_ROUTER_NAME_RE.test(name);
}

let cachedKey: Buffer | undefined;

function standInKey(): Buffer {
  if (cachedKey) {
    return cachedKey;
  }
  let secret: string | undefined;
  try {
    secret = resolveCanonicalGatewayDeviceIdentity().privateKeyPem;
  } catch {
    secret = undefined;
  }
  cachedKey = secret
    ? createHmac("sha256", secret).update(STAND_IN_KEY_DOMAIN).digest()
    : // No identity: stand-ins hold for this process only.
      randomBytes(32);
  return cachedKey;
}

/** Test seam: forget the derived key so the next call derives it again. */
export function resetSandboxedProfileIdKeyForTest(): void {
  cachedKey = undefined;
}

/**
 * True when an account id's tail (after the first ":") may name the person: anything not on the short list of tails
 * Arc gives itself. When in doubt it is treated as naming them.
 */
export function profileIdMayIdentifyPerson(profileId: string): boolean {
  const cut = profileId.indexOf(":");
  if (cut <= 0) {
    return false;
  }
  const tail = profileId.slice(cut + 1);
  if (SAFE_TAIL_RES.some((re) => re.test(tail))) {
    return false;
  }
  const via = parseVirtualAccountProfileId(profileId);
  if (via && /^[a-z0-9-]+$/u.test(via.adapter) && ARC_ROUTER_NAME_RE.test(via.prefix)) {
    return false;
  }
  return true;
}

export type SandboxedProfileIds = {
  /** The stand-in shown for an id that may name the person, whether or not such an account exists. */
  standInOf(realId: string): string | undefined;
  /** The real id a stand-in names, only when that account is in the store now. */
  realOf(standIn: string): string | undefined;
  /**
   * A copy of `value` with every token `<provider>:<tail>` of a provider Arc knows whose tail may name the person (a
   * whole string, a key, or a token inside text) as its stand-in. It does not depend on which accounts exist, so an
   * echoed guess reads the same whether or not it is an account.
   */
  rewrite<T>(value: T): T;
};

/** The account ids one read knows: those in the store now, and every id it mentions anywhere. */
export type KnownProfileIds = { current: readonly string[]; mentioned: readonly string[] };

function looksLikeProfileId(value: unknown): value is string {
  return typeof value === "string" && value.indexOf(":") > 0 && !/\s/u.test(value);
}

/**
 * Every account id the store holds now, and every id it still mentions: the keys of its per-account records (usage,
 * holds, places, switches) and the ids in its per-provider lists (order, last good). Read wide on purpose, so an id
 * a record still names after its account went is shown as a stand-in too.
 */
export function knownProfileIdsOfStore(store: AuthProfileStore): KnownProfileIds {
  const current = Object.keys(store.profiles ?? {});
  const mentioned = new Set<string>(current);
  for (const field of Object.values(store as Record<string, unknown>)) {
    if (!field || typeof field !== "object" || Array.isArray(field)) {
      continue;
    }
    for (const [key, inner] of Object.entries(field)) {
      if (looksLikeProfileId(key)) {
        mentioned.add(key);
      }
      for (const item of Array.isArray(inner) ? inner : [inner]) {
        if (looksLikeProfileId(item)) {
          mentioned.add(item);
        }
      }
    }
  }
  return { current, mentioned: [...mentioned] };
}

/**
 * A token that may be an account id: `<provider>:<tail>`, not inside a longer token or a URL. An `@` before it is let
 * in: a model pin reads `<provider>/<model>@<profileId>`, and its account id must be stood in too. So is a 1p.json
 * path's account key, `auth.profiles.<profileId>`, which a disconnect lists among the entries it removes.
 *
 * An id made from an address may hold any character an address may (`o'neil@...`, a letter with an accent), so a tail
 * that runs to an `@` is taken whole up to and past it; the run is bounded, and stops at a space or a delimiter.
 */
const ID_TOKEN_RE =
  /(?:(?<=(?<![A-Za-z0-9_.])auth\.profiles\.)|(?<![A-Za-z0-9_+~:.\-/]))([a-z0-9][a-z0-9-]*):([^\s"<>()[\],;\\]{1,128}@[\p{L}\p{N}_@+~:.-]+|[A-Za-z0-9_@+~:.-]+)/gu;
/** What a token's end gives back: a sentence's period, a list's colon. */
const TOKEN_TRAILER_RE = /[.:-]+$/u;
/** A stand-in already: left as it is. */
const STAND_IN_TAIL_RE = /^acct-[0-9a-f]{10}$/u;

/** The stand-in of `id` under `key`: the first 10 hex of its HMAC-SHA256, whether or not such an account exists. */
function standInUnder(key: Buffer, id: string): string {
  const provider = id.slice(0, id.indexOf(":"));
  return `${provider}:acct-${createHmac("sha256", key).update(id).digest("hex").slice(0, STAND_IN_HEX_CHARS)}`;
}

/**
 * Build the mapping from one or more reads of the known ids. Only two things come from the reads: which providers a token may belong to (with
 * the providers Arc ships, `extraProviders`), and which stand-ins map back to an account in the store now. Stand-ins
 * are a fixed 10 hex (40 bits), with no lengthening on a clash: two of one install's ids sharing one is not a real
 * risk, and lengthening would make the answer depend on which accounts exist.
 */
export function buildSandboxedProfileIds(
  reads: readonly KnownProfileIds[],
  key: Buffer,
  extraProviders: Iterable<string> = [],
): SandboxedProfileIds {
  const providers = new Set<string>();
  for (const provider of extraProviders) {
    providers.add(provider.toLowerCase());
  }
  const realOfStandIn = new Map<string, string>();
  for (const ids of reads) {
    for (const id of ids.mentioned) {
      providers.add(id.slice(0, id.indexOf(":")).toLowerCase());
    }
    for (const id of ids.current) {
      if (profileIdMayIdentifyPerson(id)) {
        realOfStandIn.set(standInUnder(key, id).toLowerCase(), id);
      }
    }
  }
  const standInOf = (id: string): string | undefined =>
    providers.has(id.slice(0, Math.max(0, id.indexOf(":")))) && profileIdMayIdentifyPerson(id)
      ? standInUnder(key, id)
      : undefined;
  const rewriteText = (text: string): string =>
    text.includes(":")
      ? text.replace(ID_TOKEN_RE, (match: string, provider: string, rawTail: string) => {
          const trailer = TOKEN_TRAILER_RE.exec(rawTail)?.[0] ?? "";
          const tail = trailer ? rawTail.slice(0, -trailer.length) : rawTail;
          if (!tail || STAND_IN_TAIL_RE.test(tail)) {
            return match;
          }
          const standIn = standInOf(`${provider}:${tail}`);
          return standIn ? `${standIn}${trailer}` : match;
        })
      : text;
  const rewriteValue = (value: unknown): unknown => {
    if (typeof value === "string") {
      return rewriteText(value);
    }
    if (Array.isArray(value)) {
      return value.map(rewriteValue);
    }
    if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      const out: Record<string, unknown> = {};
      for (const [field, inner] of Object.entries(value)) {
        out[rewriteText(field)] = rewriteValue(inner);
      }
      return out;
    }
    return value;
  };
  return {
    standInOf,
    realOf: (standIn) => realOfStandIn.get(standIn.trim().toLowerCase()),
    rewrite: <T>(value: T): T => rewriteValue(value) as T,
  };
}

/**
 * How a sandboxed caller is shown an account in text it reads outside any answer's rewrite (a note sent to its chat
 * later, a confirm's record in the chat): the account's stand-in, as its answers show it, or the id itself when the id
 * names nobody. The operator's own card keeps the account's real name.
 */
export function sandboxedAccountRef(profileId: string, key: () => Buffer = standInKey): string {
  const id = profileId.trim();
  return id.indexOf(":") > 0 && profileIdMayIdentifyPerson(id) ? standInUnder(key(), id) : id;
}

/**
 * `text` with its account ids as their stand-ins. Never throws: when the accounts can't be read, the provider of every
 * token in `text` counts as known, so no id is left as it is.
 */
export function standInsInText(text: string, opts?: { store?: AuthProfileStore | null; agentDir?: string }): string {
  const reads: KnownProfileIds[] = opts?.store ? [knownProfileIdsOfStore(opts.store)] : [];
  const providers = shippedProviderIds();
  try {
    reads.push(readKnownProfileIds(opts?.agentDir));
  } catch {
    for (const [token] of text.matchAll(ID_TOKEN_RE)) {
      providers.push(token.slice(0, token.indexOf(":")));
    }
  }
  return buildSandboxedProfileIds(reads, standInKey(), providers).rewrite(text);
}

/**
 * Runs `run`, with the account ids in a thrown error's message shown as their stand-ins: for a sandboxed session's call
 * whose failure comes back as text. The error keeps its class and fields, also when the accounts can't be read by then:
 * its code decides whether another account may answer. Nothing is read unless the call fails.
 * Passing `store` or `agentDir` lets custom providers in that store be stood in too.
 */
export async function withStandInsInErrors<R>(
  run: () => Promise<R>,
  opts?: { store?: AuthProfileStore | null; agentDir?: string },
): Promise<R> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error) {
      const message = standInsInText(error.message, opts);
      // Some errors (an abort's) have a read-only message, so it is set only when it changes.
      if (message !== error.message) {
        try {
          error.message = message;
        } catch {
          throw new Error(message, { cause: error });
        }
      }
    } else if (typeof error === "string") {
      throw standInsInText(error, opts);
    }
    throw error;
  }
}

/** Which of a tool's params carry account ids. */
export type ProfileIdParams = {
  /** Params holding one account id. */
  single?: readonly string[];
  /** Params holding an array of account ids. */
  list?: readonly string[];
  /** Params holding a provider id or, when it has a ":", an account id. */
  providerOrAccount?: readonly string[];
  /** Params holding an array of model refs, each of which may pin an account (`<model>@<id>[level]`, as the router reads it). */
  modelRefLists?: readonly string[];
  /** Params holding one such model ref. */
  modelRefs?: readonly string[];
};

type Translated = { ok: true; params: Record<string, unknown> } | { ok: false; given: string };

/**
 * Map a sandboxed caller's account ids to the real ones. A stand-in for an account in the store now becomes its real
 * id; an unknown stand-in, or a real id of the kind that may name the person, is refused (the caller never sees those,
 * so it only has one by guessing); any other id passes as given.
 */
export function translateSandboxedProfileIdParams(
  params: Record<string, unknown>,
  fields: ProfileIdParams,
  ids: SandboxedProfileIds,
): Translated {
  const out: Record<string, unknown> = { ...params };
  let refused: string | undefined;
  const refuseValue = (raw: unknown) => {
    refused ??= typeof raw === "string" ? raw : (JSON.stringify(raw) ?? String(raw)).slice(0, 200);
  };
  const translate = (raw: unknown): unknown => {
    if (refused !== undefined) {
      return raw;
    }
    if (typeof raw !== "string") {
      // Only ids are taken here: anything else in an id param is refused rather than passed on unread.
      refuseValue(raw);
      return raw;
    }
    const value = raw.trim();
    if (!value.includes(":")) {
      return raw;
    }
    if (STAND_IN_RE.test(value)) {
      const real = ids.realOf(value);
      if (real) {
        return real;
      }
      refused = value;
      return raw;
    }
    if (profileIdMayIdentifyPerson(value)) {
      refused = value;
    }
    return raw;
  };
  for (const name of [...(fields.single ?? []), ...(fields.providerOrAccount ?? [])]) {
    if (out[name] !== undefined && out[name] !== null) {
      out[name] = translate(out[name]);
    }
  }
  for (const name of fields.list ?? []) {
    const list = out[name];
    if (Array.isArray(list)) {
      out[name] = list.map(translate);
    } else if (list !== undefined && list !== null) {
      refuseValue(list);
    }
  }
  // A pinned chain entry is stored as sent, so its stand-in is mapped back here or the entry refused: a stand-in that
  // reached a saved route would name no account and break it. Anything that is not a pinned ref is left to the tool.
  const translateModelRef = (entry: unknown): unknown => {
    if (refused !== undefined || typeof entry !== "string") {
      return entry;
    }
    // Read the pin as the router reads it: the trailing `[level]` bracket off first, then the account after the
    // model's `@` (an alias, a bare model or a dated model id included, the pin trimmed).
    const trimmed = entry.trim();
    const { ref } = splitTrailingThinkingLevel(trimmed);
    const bracket = trimmed.startsWith(ref) ? trimmed.slice(ref.length) : "";
    const { model, profile } = splitTrailingAuthProfile(ref);
    if (!profile) {
      return entry;
    }
    if (STAND_IN_RE.test(profile)) {
      const real = ids.realOf(profile);
      if (real) {
        return `${model}@${real}${bracket}`;
      }
      refused = profile;
      return entry;
    }
    if (profileIdMayIdentifyPerson(profile)) {
      refused = profile;
    }
    return entry;
  };
  for (const name of fields.modelRefLists ?? []) {
    const list = out[name];
    if (Array.isArray(list)) {
      out[name] = list.map(translateModelRef);
    }
  }
  for (const name of fields.modelRefs ?? []) {
    if (out[name] !== undefined) {
      out[name] = translateModelRef(out[name]);
    }
  }
  return refused === undefined ? { ok: true, params: out } : { ok: false, given: refused };
}

/** The providers Arc ships cards for: their tokens are stood in even on an install with no account of them. */
function shippedProviderIds(): string[] {
  return [...Object.keys(KNOWN_PROVIDERS), ...Object.keys(USER_ADDRESS_PROVIDER_CARDS), ...MACHINE_SIGN_IN_PROVIDERS];
}

/** The account ids the auth store and the config's `auth` section know, for building a mapping. */
export function readKnownProfileIds(agentDir?: string): KnownProfileIds {
  const store = agentDir
    ? loadAuthProfileStoreForRuntime(agentDir, {
        readOnly: true,
        allowKeychainPrompt: false,
        mode: "canonical-no-external-sync",
      })
    : loadAuthProfileStore({ mode: "canonical-no-external-sync" });
  const fromStore = knownProfileIdsOfStore(store);
  const mentioned = new Set(fromStore.mentioned);
  try {
    const auth = loadConfig().auth;
    for (const id of Object.keys(auth?.profiles ?? {})) {
      mentioned.add(id);
    }
    for (const ids of Object.values(auth?.order ?? {})) {
      for (const id of Array.isArray(ids) ? ids : []) {
        if (looksLikeProfileId(id)) {
          mentioned.add(id);
        }
      }
    }
  } catch {
    // A config that cannot be read adds nothing; the store's ids still map.
  }
  return { current: fromStore.current, mentioned: [...mentioned] };
}

/**
 * Run a tool call for a sandboxed caller: its account-id params mapped in, its result (and a thrown error's message)
 * mapped out. A refused id answers with `refuse(given)` and nothing runs; that answer is not rewritten, so it says
 * back only what the caller sent.
 */
export async function runWithSandboxedProfileIds<R, F>(
  params: Record<string, unknown>,
  fields: ProfileIdParams,
  run: (params: Record<string, unknown>) => Promise<R>,
  refuse: (given: string) => F,
  deps: { readIds: () => KnownProfileIds; key: () => Buffer } = {
    readIds: readKnownProfileIds,
    key: standInKey,
  },
): Promise<R | F> {
  // One read: the rewrite depends only on the providers Arc knows, not on which accounts exist, so an account the
  // call adds needs no second read to be stood in.
  const ids = buildSandboxedProfileIds([deps.readIds()], deps.key(), shippedProviderIds());
  const translated = translateSandboxedProfileIdParams(params, fields, ids);
  if (!translated.ok) {
    return refuse(translated.given);
  }
  let result: R;
  try {
    result = await run(translated.params);
  } catch (error) {
    if (error instanceof Error) {
      // Rewritten in place: the error keeps its class, and no cause carries the real ids on.
      error.message = ids.rewrite(error.message);
      throw error;
    }
    throw ids.rewrite(error);
  }
  return ids.rewrite(result);
}

/**
 * A tool whose answers a sandboxed caller reads with stand-ins: `execute` runs through `runWithSandboxedProfileIds`,
 * with `fields` mapped in and refused by `refuse`. Any other caller gets the tool as it came.
 */
export function withSandboxedProfileIds<T extends { execute: (...args: never[]) => Promise<unknown> }>(
  tool: T,
  sandboxed: boolean,
  fields: ProfileIdParams,
  refuse: (given: string) => unknown,
): T {
  if (!sandboxed) {
    return tool;
  }
  const run = tool.execute as unknown as (
    toolCallId: string,
    params: Record<string, unknown>,
    ...rest: unknown[]
  ) => Promise<unknown>;
  const execute = async (toolCallId: string, params: Record<string, unknown>, ...rest: unknown[]) =>
    await runWithSandboxedProfileIds(
      params ?? {},
      fields,
      async (mapped) => await run(toolCallId, mapped, ...rest),
      refuse,
    );
  return { ...tool, execute } as T;
}

/** The answer to a sandboxed caller's account id that names no account it was shown, in the tools' error shape. */
export function unknownSandboxedAccount(given: string) {
  return {
    status: "error",
    error: "not_found",
    message: `No account "${given}". Use action=list to see the account ids.`,
  };
}
