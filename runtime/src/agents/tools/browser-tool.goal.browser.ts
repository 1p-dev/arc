/**
 * The goal loop's hands: the browser's snapshot, fill and click as the loop
 * wants them, and the browser's refusals read by their `SIDEKICK_*` code and
 * details (never their wording) into what the loop does about each
 * (private-repo/1p/plans/browser-locate/sections/05-goal.md, "When the
 * browser drops the connection").
 */

import type { BrowserActRequest } from "../../browser/client-actions-core.js";
import { browserCover, browserSecretFields } from "../../browser/client-actions-core.js";
import type { GoalCover } from "../../browser/goal/cover.js";
import type { GoalDeps } from "../../browser/goal/loop.js";
import { GoalBrowserError, type GoalRefusalKind } from "../../browser/goal/refusal.js";
import { executeActAction } from "./browser-tool.actions.js";
import { takeSnapshot, type SnapshotPlace } from "./browser-tool.locate.js";
import { sidekickCodeInMessage, sidekickDetailInMessage, sidekickRefusalCode } from "./nodes-screen-capture.js";

/** How long to wait before looking again at a page that showed no elements (a tab not yet attached). */
export const GOAL_EMPTY_PAGE_WAIT_MS = 800;
/** After an action, before the next look: Playwright and the extension both settle in the act itself. */
export const GOAL_SETTLE_MS = 250;

const KIND_BY_CODE: Record<string, GoalRefusalKind> = {
  SIDEKICK_PAUSED_BY_USER: "paused",
  SIDEKICK_PAGE_NOT_ATTACHABLE: "not-attachable",
  SIDEKICK_STALE_ELEMENT: "stale",
};

/** A value for a key in an object or the `details` and `nodeError` objects under it, a few levels down. */
function detailValue(error: unknown, key: string, depth = 0): unknown {
  if (depth > 3 || typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  if (record[key] !== undefined) {
    return record[key];
  }
  for (const next of [record.details, record.nodeError]) {
    const found = detailValue(next, key, depth + 1);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function codeOf(error: unknown): { code?: string; reason: string } {
  const text = error instanceof Error ? error.message : String(error);
  const structured = detailValue(error, "code");
  const fromMessage = sidekickCodeInMessage(text);
  const code =
    sidekickRefusalCode(typeof structured === "string" ? structured : undefined) ??
    sidekickRefusalCode(fromMessage?.[0]);
  const reason = fromMessage ? (sidekickDetailInMessage(text, fromMessage) ?? text) : text;
  return { ...(code ? { code } : {}), reason };
}

/**
 * The loop's own error for a Sidekick refusal; anything else comes back as it
 * was. `SIDEKICK_REOBSERVE_REQUIRED` with `details.tabId` is the browser cutting
 * Player One off during the request; with none, the person took control and
 * handed back. The extension is to send an explicit `details.cause: "cut-off"`
 * in its next release, and both are read until then.
 */
export function toGoalError(error: unknown): unknown {
  const { code, reason } = codeOf(error);
  if (!code) {
    return error;
  }
  if (code === "SIDEKICK_REOBSERVE_REQUIRED") {
    // Under `details` only: an Error's own `cause` is its chain, not the extension's.
    const details = (error as { details?: unknown } | null)?.details;
    const cause = detailValue(details, "cause");
    const cutOff = cause === "cut-off" || (cause === undefined && detailValue(details, "tabId") !== undefined);
    return new GoalBrowserError(cutOff ? "cut-off" : "handed-back", reason);
  }
  return new GoalBrowserError(KIND_BY_CODE[code] ?? "other", `${code}: ${reason}`);
}

type Place = Omit<SnapshotPlace, "targetId"> & {
  targetId?: string;
  /** Whether the browser behind the proxy masks secret fields in the snapshot it serves (the person's own, through the extension). */
  maskedByExtension?: () => boolean;
  /** The node this call goes to, to remember that its extension does not serve a route. */
  nodeId?: string;
  /** Whether an error is the browser answering that it serves no such route (`SIDEKICK_UNKNOWN_COMMAND`). */
  isUnknownCommand?: (error: unknown) => boolean;
};

/**
 * Nodes whose extension answered that it serves no `/cover`, until when: the next calls go straight to
 * pressing. It is a few minutes, not for good, so an extension that was updated is asked again.
 */
const nodesWithoutCover = new Map<string, number>();
export const COVER_UNSERVED_MS = 10 * 60_000;

const coverUnserved = (nodeId: string | undefined): boolean => {
  const until = nodeId ? nodesWithoutCover.get(nodeId) : undefined;
  if (nodeId && until !== undefined && until <= Date.now()) {
    nodesWithoutCover.delete(nodeId);
    return false;
  }
  return until !== undefined;
};

/** Forget which nodes cannot say what covers a control (tests). */
export function forgetNodesWithoutCover(): void {
  nodesWithoutCover.clear();
}

/** The error is the browser's "no such route", whether it arrived raw or already read as one of the loop's refusals. */
function isUnserved(error: unknown, place: { isUnknownCommand?: (error: unknown) => boolean }): boolean {
  if (place.isUnknownCommand?.(error)) {
    return true;
  }
  const text = error instanceof Error ? error.message : String(error);
  return /SIDEKICK_UNKNOWN_COMMAND/.test(text);
}

export type GoalBrowser = Pick<GoalDeps, "look" | "fill" | "click" | "probe" | "settle" | "cover"> & {
  targetId: () => string | undefined;
};

type BrowserEffects = {
  takeSnapshot: typeof takeSnapshot;
  executeActAction: typeof executeActAction;
  browserSecretFields: typeof browserSecretFields;
  browserCover: typeof browserCover;
  pause: (ms: number) => Promise<void>;
};

export const goalBrowserDeps: BrowserEffects = {
  takeSnapshot,
  executeActAction,
  browserSecretFields,
  browserCover,
  pause: (ms) => new Promise((done) => setTimeout(done, ms)),
};

export function createGoalBrowser(place: Place, effects: BrowserEffects = goalBrowserDeps): GoalBrowser {
  let targetId = place.targetId;
  const guarded = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw toGoalError(error);
    }
  };
  const act = (request: BrowserActRequest) =>
    guarded(() =>
      effects.executeActAction({
        request: { ...request, ...(targetId ? { targetId } : {}) } as BrowserActRequest,
        baseUrl: place.baseUrl,
        profile: place.profile,
        proxyRequest: place.proxyRequest,
      }),
    );
  const look = async () => {
    const take = async () => {
      const taken = await effects.takeSnapshot({ ...place, targetId });
      targetId = taken.targetId ?? targetId;
      return taken;
    };
    let taken = await guarded(take);
    if (!taken.snapshot.includes("[ref=")) {
      await effects.pause(GOAL_EMPTY_PAGE_WAIT_MS);
      taken = await guarded(take);
    }
    return { snapshot: taken.snapshot, url: taken.url };
  };
  return {
    targetId: () => targetId,
    look,
    fill: async (fields) => {
      await act({
        kind: "fill",
        fields: fields.map((field) => ({ ref: field.ref, type: "text", value: field.value })),
      });
    },
    click: async (ref) => {
      await act({ kind: "click", ref });
    },
    // The person's browser masks its own snapshot (`[masked]`) and answers null. Every other browser is
    // asked: the managed one here, a headless node host or a relayed browser through the proxy.
    probe: async (refs) => {
      const { proxyRequest } = place;
      if (!proxyRequest) {
        return (await effects.browserSecretFields(place.baseUrl, { refs, targetId, profile: place.profile })).isSecret;
      }
      if (place.maskedByExtension?.() === true) {
        return null;
      }
      const answer = (await proxyRequest({
        method: "POST",
        path: "/secret-fields",
        profile: place.profile,
        body: { refs, targetId },
      })) as { isSecret?: Record<string, boolean | null> };
      if (!answer.isSecret) {
        throw new Error("the browser did not say which fields hold a secret");
      }
      return answer.isSecret;
    },
    settle: () => effects.pause(GOAL_SETTLE_MS),
    // What covers a control: the managed browser, a headless node host and the person's own browser through
    // the extension all answer `POST /cover`. An extension release that does not serve it (1.0.3, 1.0.4, the
    // store until a release) answers SIDEKICK_UNKNOWN_COMMAND: that is no overlay found, the control is pressed
    // as before, and the relay is not attached for it. The answer is remembered per node.
    cover: async (ref): Promise<GoalCover | null> => {
      const { proxyRequest } = place;
      if (proxyRequest && coverUnserved(place.nodeId)) {
        return null;
      }
      let answer: Awaited<ReturnType<typeof browserCover>>;
      try {
        answer = await guarded(async () =>
          proxyRequest
            ? ((await proxyRequest({
                method: "POST",
                path: "/cover",
                profile: place.profile,
                body: { ref, targetId },
                holdToProxy: true,
              })) as Awaited<ReturnType<typeof browserCover>>)
            : await effects.browserCover(place.baseUrl, { ref, targetId, profile: place.profile }),
        );
      } catch (error) {
        if (proxyRequest && isUnserved(error, place)) {
          if (place.nodeId) {
            nodesWithoutCover.set(place.nodeId, Date.now() + COVER_UNSERVED_MS);
          }
          return null;
        }
        throw error;
      }
      if (answer.targetId && answer.covered) {
        targetId = answer.targetId;
      }
      return answer.covered ? { covered: true, dialog: answer.dialog, snapshot: answer.snapshot } : { covered: false };
    },
  };
}
