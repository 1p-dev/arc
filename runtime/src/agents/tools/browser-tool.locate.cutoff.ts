/**
 * Running a step again after the browser cut Player One off in the middle of it.
 *
 * A password manager's frame, or another extension, can take the tab while a request is in flight: the
 * Sidekick extension answers `SIDEKICK_REOBSERVE_REQUIRED` with `details: { tabId, cause: "cut-off" }`
 * (`browser-tool.refusal.ts` reads it). The extension retries what it can on its own, but a `type` or a click
 * by ref it cannot, because the refs went stale when it attached again. A step that named its element in
 * words (`find`) can be found again by meaning, so this reads the page afresh, finds the element again and
 * lets the caller run the step once more, before the agent is told anything.
 *
 * Never blind. A click may have landed before the cut-off, so it is run
 * again only when the page has not changed since it was located, and then through the goal loop's two gates
 * as any press of the loop: no secret field holding what this call did not type, and the commit question,
 * which needs a decision model. A step that only fills a field is safe to repeat and needs neither, except
 * one typed key by key, which would add to what already landed, and one that submits with Enter, which is the
 * agent's to redo. A step the browser confirmed done never gets
 * here: only a refusal does.
 */

import { structuralValues } from "../../browser/goal/view.js";
import type { LocateCandidate, LocateKind } from "../../browser/locate/candidates.js";
import type { LocateContext } from "../../browser/locate/locate.runtime.js";
import type { SecretFieldProbe } from "../../browser/secret-fields.js";
import { type DismissDeps, dismissDeps } from "./browser-tool.locate.cover.js";
import { commitGateReason, secretGateReason } from "./browser-tool.locate.gates.js";

type Page = { snapshot: string; url: string };

export type CutOffRetry = { retry: true; candidate: LocateCandidate; line: string } | { retry: false; line: string };

/**
 * The page's structure with its refs, focus marks and what is in its fields left out: the extension attaches
 * again after a cut-off, which numbers every ref anew, and the loop's own typing fills a field. Neither is the
 * page moving on.
 */
const unnumbered = (page: Page): string =>
  `${page.url}#${structuralValues(page.snapshot)
    .replace(/\s*\[(?:ref=[^\]]*|active|cursor=[^\]]*)\]/g, "")
    .replace(/\((?:filled|empty)\)/g, "(field)")}`;

const stop = (why: string): CutOffRetry => ({
  retry: false,
  line: `The browser cut Player One off during this step and it was not run again: ${why}.`,
});

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export async function prepareCutOffRetry(
  input: {
    step: { kind: LocateKind; submit?: boolean; slowly?: boolean };
    /** The page this step was located against. */
    before: Page | null;
    look: () => Promise<Page>;
    /** Find the step's element again in a fresh page, by its words; null when it is not found or not sure. */
    relocate: (page: Page) => Promise<LocateCandidate | null>;
    locate: LocateContext | null;
    secretProbe?: SecretFieldProbe;
    /** What this call typed, by ref with the line each ref was. */
    typed: ReadonlyMap<string, string>;
  },
  deps: Pick<DismissDeps, "openJudge"> = dismissDeps,
): Promise<CutOffRetry> {
  const { step } = input;
  if (step.kind === "type" && step.slowly === true) {
    return stop("it types key by key, so part of it may have landed");
  }
  if (step.kind === "type" && step.submit === true) {
    // The press is the Enter, and the commit question is about a control: a typed submit is the agent's to redo.
    return stop("it presses Enter, which may have submitted");
  }
  const presses = step.kind === "click";
  let page: Page;
  try {
    page = await input.look();
  } catch (error) {
    return stop(`the page could not be read again (${message(error)})`);
  }
  if (presses && (!input.before || unnumbered(page) !== unnumbered(input.before))) {
    return stop("the page has changed since, so the press may have landed; look at the page before acting again");
  }
  if (presses) {
    try {
      const secret = await secretGateReason({
        snapshot: page.snapshot,
        typed: input.typed,
        probe:
          input.secretProbe ??
          (async () => {
            throw new Error("no way to ask which fields are secret");
          }),
      });
      if (secret) {
        return stop(secret);
      }
    } catch (error) {
      return stop(message(error));
    }
  }
  const candidate = await input.relocate(page);
  if (!candidate) {
    return stop("its element was not found again in the page as it is now");
  }
  if (presses) {
    const judge = await deps.openJudge(input.locate);
    if ("refused" in judge) {
      return stop("no decision model is connected to check that it does not commit");
    }
    try {
      const commits = await commitGateReason(judge, page, candidate);
      if (commits) {
        return stop(commits);
      }
    } catch (error) {
      return stop(`the commit question could not be asked (${message(error)})`);
    }
  }
  return {
    retry: true,
    candidate,
    line: "The browser cut Player One off during this step (a password manager or another extension took the tab): the page was read again, the element found again, and the step run again.",
  };
}
