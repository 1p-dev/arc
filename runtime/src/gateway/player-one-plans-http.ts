/**
 * `POST /platform/ai-plans/check`: the platform's nudge that this install's AI plans changed (A-1201-11, Player One
 * AI; Frank, 1 Dec 17:42; contract 1p-platform-arc R-0504965d1260).
 *
 * The caller is the platform, holding the instance's gateway token, on the same channel as `/platform/public-url`
 * (`public-url-http.ts`): outside `/api`, never open, whatever the auth mode. The body `{id, revision, reason, at}`
 * carries no plan, key or model: Arc asks its plan source for those (`agents/providers/player-one-plans.ts`).
 *
 * - No plan source (a self-hosted install): 404 `no_plan_source`.
 * - A revision at or below the last one a check ended `ok` for: 200 `{duplicate: true}`, nothing asked.
 * - Otherwise one check (single-flight; nudges arriving meanwhile fold into one rerun at the highest revision), its
 *   marker written, and 200 `{outcome, revision}`. The answer waits at most 15 s: past that it is 202
 *   `{outcome: "pending", revision}` and the check finishes on its own. Arc never retries a nudge.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  isRevision,
  runNudgedPlayerOnePlanCheck,
  type PlayerOnePlanNudgeAnswer,
} from "../agents/providers/player-one-plans.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { AuthRateLimiter } from "./auth-rate-limit.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { authorizeGatewayBearerRequestOrReply } from "./http-auth-helpers.js";
import { readJsonBodyOrError, sendJson, sendMethodNotAllowed } from "./http-common.js";

export const PLAYER_ONE_PLANS_CHECK_HTTP_PATH = "/platform/ai-plans/check";

const MAX_BODY_BYTES = 4 * 1024;
/** How long the platform's request waits for the check's outcome. */
export const PLAYER_ONE_PLANS_NUDGE_ANSWER_MS = 15_000;
/** The longest nudge id kept (it is logged and stored on the marker). */
const MAX_NUDGE_ID = 128;

const log = createSubsystemLogger("player-one-plans");

export type PlayerOnePlansHttpDeps = {
  nudge: (nudge: { id: string; revision: number }) => Promise<PlayerOnePlanNudgeAnswer>;
  answerWithinMs: number;
};

const defaultDeps: PlayerOnePlansHttpDeps = {
  nudge: (nudge) => runNudgedPlayerOnePlanCheck(nudge),
  answerWithinMs: PLAYER_ONE_PLANS_NUDGE_ANSWER_MS,
};

function parseNudge(body: unknown): { id: string; revision: number } | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }
  const { id, revision } = body as { id?: unknown; revision?: unknown };
  if (typeof id !== "string" || !id.trim() || id.length > MAX_NUDGE_ID || !/^[\x21-\x7e]+$/.test(id.trim())) {
    return undefined;
  }
  // A whole number up to 2^40 (`isRevision`): past it, one bad revision would make every later nudge a duplicate.
  // Later the authoritative revision should come from the plan source's own answer, not this body alone.
  if (!isRevision(revision)) {
    return undefined;
  }
  return { id: id.trim(), revision };
}

export async function handlePlayerOnePlansHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: {
    auth: ResolvedGatewayAuth;
    trustedProxies?: string[];
    allowRealIpFallback?: boolean;
    rateLimiter?: AuthRateLimiter;
    deps?: PlayerOnePlansHttpDeps;
  },
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== PLAYER_ONE_PLANS_CHECK_HTTP_PATH) {
    return false;
  }
  if (req.method !== "POST") {
    sendMethodNotAllowed(res, "POST");
    return true;
  }
  const authorized = await authorizeGatewayBearerRequestOrReply({
    req,
    res,
    auth: opts.auth,
    trustedProxies: opts.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback,
    rateLimiter: opts.rateLimiter,
    // Asking the platform for keys is never open, whatever the auth mode.
    allowAuthModeNone: false,
  });
  if (!authorized) {
    return true;
  }
  const deps = opts.deps ?? defaultDeps;
  const body = await readJsonBodyOrError(req, res, MAX_BODY_BYTES);
  if (body === undefined) {
    return true;
  }
  const nudge = parseNudge(body);
  if (!nudge) {
    sendJson(res, 400, {
      error: "invalid_nudge",
      message: "the body needs id (a short string) and revision (a whole number from 0 to 2^40)",
    });
    return true;
  }

  const running = deps.nudge(nudge);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), deps.answerWithinMs);
    timer.unref?.();
  });
  let answer: PlayerOnePlanNudgeAnswer | "late";
  try {
    answer = await Promise.race([running, late]);
  } catch (error) {
    log.warn(
      `evt=plan_nudge_failed id=${nudge.id} revision=${nudge.revision} error=${error instanceof Error ? error.message : String(error)}`,
    );
    sendJson(res, 500, { error: "plan_check_failed", revision: nudge.revision });
    return true;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
  if (answer === "late") {
    running.catch((error: unknown) => {
      log.warn(
        `evt=plan_nudge_failed id=${nudge.id} revision=${nudge.revision} error=${error instanceof Error ? error.message : String(error)}`,
      );
    });
    sendJson(res, 202, { outcome: "pending", revision: nudge.revision });
    return true;
  }
  if (answer.status === "no-source") {
    sendJson(res, 404, { error: "no_plan_source" });
    return true;
  }
  if (answer.status === "duplicate") {
    sendJson(res, 200, { duplicate: true, revision: answer.revision });
    return true;
  }
  log.info(`evt=plan_nudge id=${nudge.id} revision=${answer.revision} outcome=${answer.outcome}`);
  sendJson(res, 200, { outcome: answer.outcome, revision: answer.revision });
  return true;
}
