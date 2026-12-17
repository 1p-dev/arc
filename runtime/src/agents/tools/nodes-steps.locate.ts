/**
 * A desktop window's elements as the browser locator's options, so a step of `input_steps` can name its element
 * in words and the same locator, thresholds and commit question decide it (`browser/locate/locate.runtime.ts`,
 * `browser-tool.locate.gates.ts`). Pure, apart from the memory at the bottom.
 *
 * A web page gives each option its landmark and nearby text; a window gives a role, a label and a parent. So the
 * section is the nearest labelled ancestor, the nearby text is the siblings' labels, and the window's own text
 * rides in the request's state, which Jev needed to choose at all (the desk bench, 2026-11-14).
 */

import { GOAL_THRESHOLDS } from "../../browser/goal/limits.js";
import type { LocateCandidate, LocateKind } from "../../browser/locate/candidates.js";
import type { LocateContext, LocateJob } from "../../browser/locate/locate.runtime.js";
import type { SidekickElement, SidekickUiSnapshot } from "./nodes-control.js";

const LABEL_MAX = 90;
const NEAR_MAX = 110;
const SECTION_MAX = 60;
/** The window's text in the state: enough for a dialog or a form, far under a decision model's budget. */
export const WINDOW_CONTENT_MAX_CHARS = 12_000;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const squash = (text: string): string => text.replace(/\s+/g, " ").trim();
/** A role as Windows and a Mac both spell it: `Edit`, `AXTextField` -> `edit`, `textfield`. */
const plainRole = (role: string | undefined): string => (role ?? "").toLowerCase().replace(/^ax/, "");

/** The window itself and its title bar are not things a step acts on. */
const NOT_OPTIONS = new Set(["window", "titlebar"]);

/** Roles that take typing, in either platform's spelling. A static text (`Text`, `AXStaticText`) does not. */
const TAKES_TYPING = /edit|textfield|textarea|combo|document|spin|search/;

/** A field that only holds text, in either platform's spelling: no list to choose from, no value to step. */
const PLAIN_TEXT_FIELD = /^(edit|textfield|securetextfield|textarea|document)$/;

/**
 * Roles that offer a choice, which a value written into them, or into a field anywhere inside them, may make: a
 * combo box, a list, a spinner or a Mac incrementor, a pop-up or menu, and a date or calendar picker.
 */
const OFFERS_CHOICE = /combo|list|spin|incrementor|popup|menu|date|calendar|picker/;

/**
 * Whether a value written into this element (a replace) leaves the rest of the window as the last read saw it:
 * a plain text field, not one inside a combo box or a list, whose value write may choose an option.
 */
export function plainTextField(snapshot: SidekickUiSnapshot, element: SidekickElement): boolean {
  if (!PLAIN_TEXT_FIELD.test(plainRole(element.role))) {
    return false;
  }
  // Any ancestor counts: a toolkit may hang the field off a group or pane inside the combo box.
  const byIndex = indexed(snapshot);
  const seen = new Set<SidekickElement>();
  for (let up = parentOf(element, byIndex); up && !seen.has(up); up = parentOf(up, byIndex)) {
    seen.add(up);
    if (OFFERS_CHOICE.test(plainRole(up.role))) {
      return false;
    }
  }
  return true;
}

/** Whether an element can take the step: only a field takes typing; anything can be clicked. */
export function desktopFits(candidate: LocateCandidate, kind: LocateKind): boolean {
  return kind !== "type" || TAKES_TYPING.test(plainRole(candidate.role));
}

type ByIndex = ReadonlyMap<number, SidekickElement>;

function indexed(snapshot: SidekickUiSnapshot): ByIndex {
  return new Map(
    snapshot.elements.flatMap(
      (element): Array<[number, SidekickElement]> => (element.index === undefined ? [] : [[element.index, element]]),
    ),
  );
}

const parentOf = (element: SidekickElement, byIndex: ByIndex): SidekickElement | undefined =>
  element.parentIndex === undefined ? undefined : byIndex.get(element.parentIndex);

/** One element as an option, with its labelled ancestor and its siblings' words for context. */
function toCandidate(element: SidekickElement, byIndex: ByIndex, order: number): LocateCandidate {
  let section = "";
  const seen = new Set<SidekickElement>();
  for (let up = parentOf(element, byIndex); up && !seen.has(up); up = parentOf(up, byIndex)) {
    seen.add(up);
    if (up.label && !NOT_OPTIONS.has(plainRole(up.role))) {
      section = `${up.role ?? ""} "${clip(squash(up.label), SECTION_MAX)}"`.trim();
      break;
    }
  }
  const siblings =
    element.parentIndex === undefined
      ? []
      : [...byIndex.values()].filter(
          (other) => other !== element && other.parentIndex === element.parentIndex && other.label,
        );
  const near = clip(squash(siblings.map((other) => other.label ?? "").join(" ")), NEAR_MAX);
  return {
    ref: element.token,
    role: element.role ?? "",
    label: clip(squash(element.label ?? ""), LABEL_MAX),
    near,
    section,
    after: "",
    order: element.index ?? order,
  };
}

/** Every element of the snapshot a step could act on, as the locator's options. */
export function desktopCandidates(snapshot: SidekickUiSnapshot): LocateCandidate[] {
  const byIndex = indexed(snapshot);
  return snapshot.elements.flatMap((element, order) =>
    NOT_OPTIONS.has(plainRole(element.role)) || (!element.label && !element.role)
      ? []
      : [toCandidate(element, byIndex, order)],
  );
}

/** One element as an option, for the commit question about a step named by its label or a token. */
export function desktopCandidate(snapshot: SidekickUiSnapshot, element: SidekickElement): LocateCandidate {
  return toCandidate(element, indexed(snapshot), snapshot.elements.indexOf(element));
}

/**
 * The window's text for the request's state: a line per labelled element, never a value, since a field's value
 * may be something the person typed that a side model has no need of.
 */
export function windowContent(snapshot: SidekickUiSnapshot): string {
  let text = "";
  for (const element of snapshot.elements) {
    if (!element.label) {
      continue;
    }
    const line = `${element.role ?? ""} "${squash(element.label)}"`.trim();
    if (text.length + line.length + 1 > WINDOW_CONTENT_MAX_CHARS) {
      break;
    }
    text += `${text ? "\n" : ""}${line}`;
  }
  return text;
}

/**
 * The browser locator, as a desktop step uses it: the same routing scope and routes, its own name in the log,
 * and the goal loop's bar for the next control, one clear winner at 0.6 with a lead of 0.1, which is the bar the
 * desk bench ran on. A step runs unseen before the next one, so a close call refuses that step and lists the
 * candidates rather than pressing the likelier of two.
 */
export const DESKTOP_LOCATE_JOB: LocateJob = {
  label: "desktop locate",
  evt: "desktop-locate",
  fits: desktopFits,
  clear: { p: GOAL_THRESHOLDS.next, margin: GOAL_THRESHOLDS.margin },
};

/** The commit question's answer about one control: it commits, it could not be asked, or null to go ahead. */
export type CommitAnswer = { commits: string } | { unchecked: string } | null;

/**
 * The goal loop's commit question (`browser-tool.locate.gates.ts`) about a control a step would press before the
 * last one. It needs a decision model, as the loop's does: a chat model's yes is not calibrated, and where nothing
 * can answer the press is treated as one that may commit. Loaded only when a list asks it.
 */
export async function askDesktopCommit(
  ctx: LocateContext | null,
  page: { title?: string; url?: string },
  control: LocateCandidate,
): Promise<CommitAnswer> {
  try {
    const { openGoalJudge } = await import("../../browser/goal/goal.runtime.js");
    const judge = openGoalJudge(ctx);
    if ("refused" in judge) {
      return { unchecked: "no decision model is connected to ask" };
    }
    const { commitGateReason } = await import("./browser-tool.locate.gates.js");
    const commits = await commitGateReason(
      judge,
      { url: page.url ?? "", ...(page.title ? { title: page.title } : {}) },
      control,
    );
    return commits ? { commits } : null;
  } catch (err) {
    return { unchecked: `the commit question could not be asked: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** How many windows' last snapshots one run keeps. */
const REMEMBERED_SNAPSHOTS = 16;

/**
 * The last snapshot of each window this run has seen, by computer, so a token the agent holds can be named.
 *
 * A token says nothing about the control it stands for, and the commit question needs the control's words. The
 * agent's own `ui_snapshot` (or a `snapshotAfter`) is where it got the token, and that went through this tool, so
 * the run remembers it. One per window and a few windows: a token belongs to the latest snapshot of its window.
 */
export class SidekickSnapshotMemory {
  private readonly snapshots = new Map<string, SidekickUiSnapshot>();

  remember(nodeId: string, snapshot: SidekickUiSnapshot): void {
    const key = `${nodeId}\u0000${snapshot.window.id}`;
    this.snapshots.delete(key);
    this.snapshots.set(key, snapshot);
    if (this.snapshots.size > REMEMBERED_SNAPSHOTS) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest !== undefined) {
        this.snapshots.delete(oldest);
      }
    }
  }

  /** The element a token stands for, and the snapshot it came from, in this window of this computer. */
  elementFor(
    nodeId: string,
    token: string,
    windowId: string,
  ): { snapshot: SidekickUiSnapshot; element: SidekickElement } | undefined {
    for (const [key, snapshot] of this.snapshots) {
      if (!key.startsWith(`${nodeId}\u0000`) || snapshot.window.id !== windowId) {
        continue;
      }
      const element = snapshot.elements.find((row) => row.token === token);
      if (element) {
        return { snapshot, element };
      }
    }
    return undefined;
  }
}
