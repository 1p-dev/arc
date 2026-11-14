/**
 * A Sidekick from before the Cua upgrade (Sidekick main, 2026-11-14; its record is `docs/cua-upgrade-2026-11-14.md`
 * there) meeting a param it does not take: the answer says plainly "update Sidekick" and names the param.
 *
 * Two params need it, and they reach an older companion differently:
 *
 * - `path` on `input.drag`: an older companion refuses it with `SIDEKICK_INVALID_PARAMS` (it asks for `from`, or
 *   says a path is not delivered). The tool checks everything the newer companion checks before sending, so that
 *   refusal on a request carrying a path is the older companion's.
 * - `replace` on `input.type`: an older companion does not refuse it. Its input params take unknown fields
 *   silently, so it types the text into the field after what is there, and on Windows reads the joined value back
 *   and answers `confirmed` (Cua 0.23.2's `type_text` through an element appends: `format!("{current}{text}")`).
 *   So before the first replace on a computer the tool asks it a question both companions refuse with nothing
 *   delivered, an `input.type` with `replace` and no element, and reads which refusal came back: the newer
 *   companion's names `replace` (it needs an element, and its list of accepted fields has it), the older one's
 *   cannot (it refuses the empty text). The answer is kept per connection, so an update and the reconnect after
 *   it are asked again.
 *
 * `batched` needs neither: an older companion ignores it, and it only ever changed pacing.
 *
 * This compatibility path stays while companions from before 2026-11-14 can still connect.
 */

import { asRecord, asString } from "../../cli/nodes-media-utils.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { sidekickCodeInMessage, sidekickRefusalCode } from "./nodes-screen-capture.js";

export const SIDEKICK_INVALID_PARAMS = "SIDEKICK_INVALID_PARAMS";

/** The params an older Sidekick does not take, by the name the model gives them, with what each one is for. */
const NEWER_PARAMS = {
  dragPath: { does: "a drag along a path", meanwhile: "draw the stroke as straight drags, point to point" },
  replace: {
    does: "replacing a field's value",
    meanwhile: "select the old text with a foreground ctrl+a (cmd+a on a Mac) and type over it",
  },
} as const;

export type NewerSidekickParam = keyof typeof NEWER_PARAMS;

/** The newer param a request to the companion carries, if it carries one: `path` is sent for `dragPath`. */
export function newerParamSent(sent: Record<string, unknown> | undefined): NewerSidekickParam | null {
  const path = sent?.path;
  if (Array.isArray(path) && path.length > 0) {
    return "dragPath";
  }
  return sent?.replace === true ? "replace" : null;
}

/** The answer for an older Sidekick: update it, which param it is too old for, and what to do meanwhile. */
export function olderSidekickText(param: NewerSidekickParam, said?: string): string {
  const { does, meanwhile } = NEWER_PARAMS[param];
  // The companion follows its reason with every field it accepts, which says nothing more here.
  const reason = said?.split(/\.\s+every input verb accepts\b/)[0]?.trim();
  const answered = reason ? ` (it answered: ${reason})` : "";
  return `update Sidekick: the Sidekick on this computer is older than ${param} (${does}), so nothing was sent for it${answered}. Ask the user to update Sidekick on this computer; until then, ${meanwhile}.`;
}

/**
 * The update answer for a refusal, or null: a `SIDEKICK_INVALID_PARAMS` on a request that carried a newer param.
 * `code` and `said` are the refusal's own, whichever way it arrived.
 */
export function olderSidekickRefusal(
  code: string | undefined,
  said: string | undefined,
  sent: Record<string, unknown> | undefined,
): string | null {
  if (sidekickRefusalCode(code) !== SIDEKICK_INVALID_PARAMS) {
    return null;
  }
  const param = newerParamSent(sent);
  return param ? olderSidekickText(param, said) : null;
}

/** The question about replace: refused by every companion before anything is delivered, for a different reason. */
export function replaceProbeParams(window: string | number): Record<string, unknown> {
  return { window, text: "", replace: true };
}

/** What the companion answered the question: its refusal's code and words, or null when it refused nothing. */
export type ReplaceProbeAnswer = { code?: string; message?: string } | null;

/** The probe's answer read from a payload, or from a gateway error that carries the refusal in its text. */
export function replaceProbeAnswer(outcome: { payload: unknown } | { error: unknown }): ReplaceProbeAnswer {
  if ("payload" in outcome) {
    const obj = asRecord(outcome.payload);
    if (obj.ok === true) {
      return null;
    }
    const error = asRecord(obj.error);
    const code = asString(error.code);
    const message = asString(error.message);
    return code || message ? { ...(code ? { code } : {}), ...(message ? { message } : {}) } : null;
  }
  const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
  const code = sidekickCodeInMessage(message)?.[0];
  return { ...(code ? { code } : {}), message };
}

/**
 * Whether the companion takes `replace`: true or false from a parameter refusal, undefined when the question was
 * not answered that way (a mode it is not in, a computer that went away), which the real call then meets itself.
 */
export function readReplaceProbe(answer: ReplaceProbeAnswer): boolean | undefined {
  if (!answer || sidekickRefusalCode(answer.code) !== SIDEKICK_INVALID_PARAMS) {
    return undefined;
  }
  return /\breplace\b/i.test(answer.message ?? "");
}

/** One computer's answer, for the connection it was given on. */
type Known = { connection: string; takes: boolean };

/**
 * What each computer answered, by node, for as long as it stays connected: a reconnect (which an update makes) or
 * another version is asked again.
 */
export class SidekickReplaceAnswers {
  private readonly known = new Map<string, Known>();

  private static connection(node: NodeListNode): string {
    return `${node.connectedAtMs ?? ""}|${node.version ?? ""}|${node.coreVersion ?? ""}`;
  }

  get(node: NodeListNode): boolean | undefined {
    const known = this.known.get(node.nodeId);
    return known?.connection === SidekickReplaceAnswers.connection(node) ? known.takes : undefined;
  }

  set(node: NodeListNode, takes: boolean): void {
    this.known.set(node.nodeId, { connection: SidekickReplaceAnswers.connection(node), takes });
  }
}
