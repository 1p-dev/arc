/**
 * The goal loop's hands: the browser's snapshot, fill and click as the loop
 * wants them, and the browser's refusals read by their `SIDEKICK_*` code and
 * details (never their wording) into what the loop does about each
 * (private-repo/1p/plans/browser-locate/sections/05-goal.md, "When the
 * browser drops the connection").
 */

import type { BrowserActRequest } from "../../browser/client-actions-core.js";
import { browserCover, browserQuiet, browserSecretFields } from "../../browser/client-actions-core.js";
import type { GoalCover } from "../../browser/goal/cover.js";
import type { GoalDeps } from "../../browser/goal/loop.js";
import { QUIET_MAX_MS, QUIET_MS } from "../../browser/quiet.js";
import { maskSecretValues } from "../../browser/secret-fields.js";
import { executeActAction } from "./browser-tool.actions.js";
import { takeSnapshot, type SnapshotPlace } from "./browser-tool.locate.js";
import { toGoalError } from "./browser-tool.refusal.js";
import { createSecretProbe } from "./browser-tool.secrets.js";

export { toGoalError };

/** How long to wait before looking again at a page that showed no elements (a tab not yet attached). */
export const GOAL_EMPTY_PAGE_WAIT_MS = 800;
/** What a quiet wait may run past its own cap before the request is given up on. */
const QUIET_CALL_SLACK_MS = 3000;
/** After an action, before the next look: Playwright and the extension both settle in the act itself. */
export const GOAL_SETTLE_MS = 250;

type Place = Omit<SnapshotPlace, "targetId"> & {
  targetId?: string;
  /** Whether the browser behind the proxy masks secret fields in the snapshot it serves (the person's own, through the extension). */
  maskedByExtension?: () => boolean | Promise<boolean>;
  /** The node this call goes to, to remember that its extension does not serve a route. */
  nodeId?: string;
  /** Whether an error is the browser answering that it serves no such route (`SIDEKICK_UNKNOWN_COMMAND`). */
  isUnknownCommand?: (error: unknown) => boolean;
};

/**
 * Nodes whose extension answered that it serves no `/cover` (or no `/quiet`), until when: the next calls go
 * straight to pressing (or to the fixed wait). It is a few minutes, not for good, so an extension that was
 * updated is asked again.
 */
const nodesWithoutCover = new Map<string, number>();
const nodesWithoutQuiet = new Map<string, number>();
export const COVER_UNSERVED_MS = 10 * 60_000;

const unserved = (nodes: Map<string, number>, nodeId: string | undefined): boolean => {
  const until = nodeId ? nodes.get(nodeId) : undefined;
  if (nodeId && until !== undefined && until <= Date.now()) {
    nodes.delete(nodeId);
    return false;
  }
  return until !== undefined;
};

/** Forget which nodes cannot say what covers a control, or when a page is quiet (tests). */
export function forgetNodesWithoutCover(): void {
  nodesWithoutCover.clear();
  nodesWithoutQuiet.clear();
}

/** The error is the browser's "no such route", whether it arrived raw or already read as one of the loop's refusals. */
function isUnserved(error: unknown, place: { isUnknownCommand?: (error: unknown) => boolean }): boolean {
  if (place.isUnknownCommand?.(error)) {
    return true;
  }
  const text = error instanceof Error ? error.message : String(error);
  return /SIDEKICK_UNKNOWN_COMMAND/.test(text);
}

export type GoalBrowser = Pick<GoalDeps, "look" | "fill" | "click" | "probe" | "settle" | "settleFill" | "cover"> & {
  targetId: () => string | undefined;
};

export type BrowserEffects = {
  takeSnapshot: typeof takeSnapshot;
  executeActAction: typeof executeActAction;
  browserSecretFields: typeof browserSecretFields;
  browserCover: typeof browserCover;
  browserQuiet: typeof browserQuiet;
  pause: (ms: number) => Promise<void>;
};

export const goalBrowserDeps: BrowserEffects = {
  takeSnapshot,
  executeActAction,
  browserSecretFields,
  browserCover,
  browserQuiet,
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
  const probe = createSecretProbe(
    {
      baseUrl: place.baseUrl,
      profile: place.profile,
      proxyRequest: place.proxyRequest,
      targetId: () => targetId,
      maskedByExtension: place.maskedByExtension,
    },
    effects.browserSecretFields,
  );
  const look = async () => {
    const take = async () => {
      const taken = await effects.takeSnapshot({ ...place, targetId, secretProbe: probe });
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
    probe,
    settle: () => effects.pause(GOAL_SETTLE_MS),
    // After typing: until the page's DOM has had no mutation for 300 ms, at most 2 s, because a live search
    // re-renders its results a moment after the last key (GOV.UK, 2026-11-14) and a click on an element that
    // render is replacing lands on nothing. The managed browser, a headless node host and the person's own
    // browser through the extension all answer `POST /quiet`. A browser that does not (an extension release
    // before it, an existing-session profile) or that fails to answer gets the fixed wait, as before; that is
    // remembered per node for a few minutes.
    settleFill: async () => {
      const { proxyRequest } = place;
      if (proxyRequest && unserved(nodesWithoutQuiet, place.nodeId)) {
        await effects.pause(GOAL_SETTLE_MS);
        return;
      }
      const body = { targetId, quietMs: QUIET_MS, maxMs: QUIET_MAX_MS };
      try {
        await guarded(async () =>
          proxyRequest
            ? await proxyRequest({
                method: "POST",
                path: "/quiet",
                profile: place.profile,
                body,
                timeoutMs: QUIET_MAX_MS + QUIET_CALL_SLACK_MS,
                holdToProxy: true,
              })
            : await effects.browserQuiet(place.baseUrl, { ...body, profile: place.profile }),
        );
      } catch (error) {
        if (proxyRequest && isUnserved(error, place) && place.nodeId) {
          nodesWithoutQuiet.set(place.nodeId, Date.now() + COVER_UNSERVED_MS);
        }
        // Whatever the reason, the page was typed into and the next look says the rest: wait as before.
        await effects.pause(GOAL_SETTLE_MS);
      }
    },
    // What covers a control: the managed browser, a headless node host and the person's own browser through
    // the extension all answer `POST /cover`. An extension release that does not serve it (1.0.3, 1.0.4, the
    // store until a release) answers SIDEKICK_UNKNOWN_COMMAND: that is no overlay found, the control is pressed
    // as before, and the relay is not attached for it. The answer is remembered per node.
    cover: async (ref): Promise<GoalCover | null> => {
      const { proxyRequest } = place;
      if (proxyRequest && unserved(nodesWithoutCover, place.nodeId)) {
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
      if (!answer.covered) {
        return { covered: false };
      }
      const masked = await maskSecretValues(answer.snapshot, probe, answer.targetId ?? targetId);
      return { covered: true, dialog: answer.dialog, snapshot: masked.snapshot };
    },
  };
}
