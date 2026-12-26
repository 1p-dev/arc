/**
 * The account pool a self-hosted phone line pays from: its replies, its listening and its speech (the voice-call plugin:
 * Twilio, Telnyx, Plivo).
 *
 * A line pays from the pool its settings name, else from the pool of the project its call's chat is in
 * (`phone-line-project.ts`), which is the Default Pool where that project has no pools set. The pool is settled when the
 * call connects (`settlePhoneLinePool`) and a call is never moved to another. Settings that can't be read are read again
 * for a few seconds while the caller waits. A pool that still can't be read, or can't answer (deleted, chat turned off,
 * no account for calls), refuses the call: the caller hears `PHONE_LINE_FAILURE_TEXT` and the operator is told which
 * line, which pool and why, and for a line that names no pool, which project.
 *
 * What makes a pool unable to answer is the router's own rule (`formatPoolRefusalReason`) and the order the run picks
 * its account from (`resolveAuthProfileOrderForUse`), so a call and a chat are judged alike.
 */

import { ensureAuthProfileStore } from "../agents/auth-profiles.js";
import { resolveAuthProfileOrderForUse } from "../agents/auth-profiles/order.js";
import { fixtureProviderPassesPoolFence } from "../agents/fixture-pool-fence.js";
import { type ResolvedActivePool, resolveActivePoolForContext } from "../agents/routing/active-pool.js";
import { DEFAULT_ACCOUNT_POOL_ID, isHardPoolFenceId } from "../agents/routing/pools-store.js";
import { formatPoolRefusalReason } from "../agents/routing/router.js";
import { resetRoutingStoreFailure } from "../agents/routing/store.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { type PhoneLineProject, phoneLineProjectFix, readCallProjectPool } from "./phone-line-project.js";
import { CALLER_TURN_CONTEXT, type PhoneLineVoiceNeeds, phoneLineVoiceLack } from "./phone-line-voice.js";

const log = createSubsystemLogger("voice/phone-line");

/** All a caller hears when the line can't answer: nothing of the accounts or pools behind it. */
export const PHONE_LINE_FAILURE_TEXT = CONTACT_FAILURE_TEXT;

/** The same notice rings again after this long, so a fault that comes back is told again and one that stays is not spam. */
const NOTICE_REPEAT_MS = 60 * 60_000;

/** How long a caller waits for pools that can't be read, and how often they are read again meanwhile. */
const READ_AGAIN_FOR_MS = 3_000;
const READ_AGAIN_EVERY_MS = 500;

/**
 * The line's pool can't answer, and no other pays in its place. `project` is the name of the one that decided; while it
 * can't be read, there is no `pool` to name.
 */
export type PhoneLinePoolRefusal = { kind: "refused"; line: string; pool?: string; reason: string; project?: string };

/** The pool that pays; no id means neither the line nor its call's project names one, which is the Default Pool. */
export type PhoneLinePool = { kind: "pays"; poolId?: string } | PhoneLinePoolRefusal;

/** The pool a call pays from to its end, and the project that decided where the line names none. */
export type SettledPhoneLinePool = { poolId?: string; project?: PhoneLineProject };

/** A line, with the pool its settings name and the chat its call runs in. No key is a caller with no chat yet. */
type PhoneLineCall = { poolId?: string; sessionKey?: string };

/** A line with its call's settled pool. */
type PhoneLine = { line: string } & SettledPhoneLinePool;

const rungAt = new Map<string, number>();
const projectLogged = new Set<string>();

/** Test seam: forget the notices rung and the lines logged. */
export function resetPhoneLinePoolNotices(): void {
  rungAt.clear();
  projectLogged.clear();
}

/** The pool a call would pay from now, read once; undefined while its project can't be read. Never throws. */
export function phoneLinePoolNow(params: PhoneLineCall): SettledPhoneLinePool | undefined {
  const named = params.poolId?.trim();
  if (named) {
    return { poolId: named };
  }
  const { kind, ...settled } = readCallProjectPool(params.sessionKey);
  return kind === "read" ? settled : undefined;
}

/**
 * Settles which pool a call pays from, asked once, when it connects. The answer holds for the whole call, so whoever asks
 * keeps it. It says nothing yet about whether that pool can answer: `resolvePhoneLinePool` does.
 */
export async function settlePhoneLinePool(
  params: { line: string } & PhoneLineCall,
): Promise<({ kind: "settled" } & SettledPhoneLinePool) | PhoneLinePoolRefusal> {
  const { line } = params;
  const named = params.poolId?.trim();
  if (named) {
    return { kind: "settled", poolId: named };
  }
  const until = Date.now() + READ_AGAIN_FOR_MS;
  let read = readCallProjectPool(params.sessionKey);
  while (read.kind === "unreadable" && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_EVERY_MS));
    read = readCallProjectPool(params.sessionKey);
  }
  const { project } = read;
  if (read.kind === "unreadable") {
    return refuse({ line, project }, undefined, "The project's account pools couldn't be read.");
  }
  const from = `line=${line} project=${project.id} pool=${read.poolId ?? DEFAULT_ACCOUNT_POOL_ID}`;
  if (!projectLogged.has(from)) {
    projectLogged.add(from);
    log.info(`evt=voice-call.pool-from-project ${from}`);
  }
  return { kind: "settled", project, ...(read.poolId ? { poolId: read.poolId } : {}) };
}

/**
 * Whether the pool a call was settled on can pay for it now, asked when it connects and before each reply. With `voice`,
 * the pool must also be able to listen and speak on the call.
 */
export async function resolvePhoneLinePool(
  params: PhoneLine & { voice?: { cfg: PlayerOneConfig } & PhoneLineVoiceNeeds },
): Promise<PhoneLinePool> {
  const named = params.poolId?.trim();
  const pool = named || DEFAULT_ACCOUNT_POOL_ID;
  let reason: string | undefined;
  try {
    reason =
      poolRefusal(await readLinePoolPatiently(pool)) ??
      (params.voice ? phoneLineVoiceLack({ ...params.voice, ...(named ? { poolId: named } : {}) }) : undefined);
  } catch (error) {
    log.warn(`evt=voice-call.pool-check-failed line=${params.line} pool=${pool} error=${errorText(error)}`);
    reason = "The pool couldn't be checked.";
  }
  if (reason) {
    return refuse(params, pool, reason);
  }
  return named ? { kind: "pays", poolId: named } : { kind: "pays" };
}

/**
 * Why a reply that gave no answer was refused by the line's own pool, or undefined when the pool isn't the reason. Asked
 * after the run, which may have chosen another model than the one it was given.
 */
export function phoneLinePoolRefusalAfterNoAnswer(
  params: PhoneLine & { cfg: PlayerOneConfig; agentDir: string; provider: string; model: string },
): PhoneLinePoolRefusal | undefined {
  const pool = params.poolId?.trim() || DEFAULT_ACCOUNT_POOL_ID;
  try {
    const resolved = readLinePool(pool);
    const reason = poolRefusal(resolved) ?? noAccountReason(params, resolved);
    return reason ? refuse(params, pool, reason) : undefined;
  } catch (error) {
    log.warn(`evt=voice-call.pool-check-failed line=${params.line} pool=${pool} error=${errorText(error)}`);
    return undefined;
  }
}

function readLinePool(poolId: string): ResolvedActivePool {
  return resolveActivePoolForContext({ resolvedPool: { poolId, source: "project" } });
}

async function readLinePoolPatiently(poolId: string): Promise<ResolvedActivePool> {
  // Counted from the start: on a locked file the first read already keeps trying for seconds by itself
  // (`ROUTING_DB_BUSY_TIMEOUT_MS`), and the caller has waited long enough then.
  const until = Date.now() + READ_AGAIN_FOR_MS;
  let resolved = readLinePool(poolId);
  while (resolved.storeUnavailableFenced && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_EVERY_MS));
    // A failed open is remembered: without this the pools would never be read again.
    resetRoutingStoreFailure();
    resolved = readLinePool(poolId);
  }
  return resolved;
}

/** The pool's own refusal. Which harnesses a pool allows is not asked: the run a call makes doesn't ask it either. */
function poolRefusal(resolved: ResolvedActivePool): string | undefined {
  return resolved.storeUnavailableFenced
    ? "The account pools couldn't be read."
    : formatPoolRefusalReason(resolved, null);
}

function noAccountReason(
  params: { cfg: PlayerOneConfig; agentDir: string; provider: string; model: string },
  resolved: ResolvedActivePool,
): string | undefined {
  // The Default Pool may also answer with a provider that needs no account, so an empty order there proves nothing.
  if (!isHardPoolFenceId(resolved.poolId) || fixtureProviderPassesPoolFence(params.provider, params.cfg)) {
    return undefined;
  }
  const { order } = resolveAuthProfileOrderForUse({
    cfg: params.cfg,
    store: ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false }),
    provider: params.provider,
    modelId: params.model,
    poolId: resolved.poolId,
    routableFor: "chat",
    turnContext: CALLER_TURN_CONTEXT,
  });
  if (order.length > 0) {
    return undefined;
  }
  const name = resolved.pool?.name ?? resolved.poolId;
  return `Account pool "${name}" has no account that calls may use for ${params.provider}/${params.model}. Add one to that pool, or turn on other people's use for one it has.`;
}

/** `pool` is undefined when the project that names it can't be read. */
function refuse({ line, project }: PhoneLine, pool: string | undefined, reason: string): PhoneLinePoolRefusal {
  log.warn(
    `evt=voice-call.pool-refused line=${line} pool=${pool ?? "unread"}${project ? ` project=${project.id}` : ""}`,
  );
  const what = pool ? `can't use its account pool "${pool}"` : "can't tell which account pool pays";
  const fix = project
    ? phoneLineProjectFix(project)
    : "The line's pool is responsePoolId in the voice-call plugin's config.";
  ring(
    `${line}\u0000${project?.id ?? ""}\u0000${pool ?? ""}\u0000${reason}`,
    `The phone line ${line} ${what}: callers are told to try again later, and no conversation is dialled. ${reason} ${fix}`,
  );
  return {
    kind: "refused",
    line,
    ...(pool ? { pool } : {}),
    reason,
    ...(project ? { project: project.name } : {}),
  };
}

function ring(key: string, message: string): void {
  const now = Date.now();
  const last = rungAt.get(key);
  if (last !== undefined && now - last < NOTICE_REPEAT_MS) {
    return;
  }
  rungAt.set(key, now);
  notify(message).catch((error: unknown) => {
    // Rung again on the next call.
    rungAt.delete(key);
    log.warn(`evt=voice-call.pool-notice-failed error=${errorText(error)}`);
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function notify(message: string): Promise<void> {
  const { notifyOperator } = await import("../channels/operator/registry.js");
  await notifyOperator({ message, source: { kind: "agent", agentId: "system" }, urgency: "normal" });
}
