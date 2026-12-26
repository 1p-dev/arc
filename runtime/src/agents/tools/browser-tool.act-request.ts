/**
 * The act a browser call asks for: the `request` object, or the older flat fields on the call itself.
 *
 * The schema is one flat object, so a call can name a field beside `request` as well as inside it. `request` used to be
 * passed on alone and everything beside it was dropped without a word: an act with its `targetId` on the call ran in
 * whichever tab was current. Now, beside a `request`:
 *
 * - `targetId`, `timeoutMs` and `expect` say where and how the act runs, and count as if given inside it. Two different
 *   tabs are refused, since either could be the wrong one to act in.
 * - What the act does (`kind`, `ref`, `text`, `fn` and the rest) is read from `request` only, and the result names what
 *   was left out. It is never filled in from the call: the operator's approval card describes `request`
 *   (`policy/device-take-over.ts`), so a filled-in script or text would run without having been shown there.
 */

import { isDeepStrictEqual } from "node:util";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { BrowserActRequest } from "../../browser/client-actions.js";
import { readStringParam, ToolInputError } from "./common.js";

const FLAT_ACT_REQUEST_KEYS = [
  "targetId",
  "ref",
  "doubleClick",
  "button",
  "modifiers",
  "text",
  "submit",
  "slowly",
  "key",
  "delayMs",
  "startRef",
  "endRef",
  "values",
  "fields",
  "width",
  "height",
  "timeMs",
  "textGone",
  "selector",
  "url",
  "loadState",
  "fn",
  "timeoutMs",
  "find",
  "steps",
  "expect",
  "goal",
  "doneWhen",
  "inputs",
  "sites",
] as const;

/** The fields that say where and how an act runs, not what it does. */
const CALL_WIDE_KEYS: ReadonlySet<string> = new Set(["targetId", "timeoutMs", "expect"]);

type ActRequest = {
  request?: BrowserActRequest;
  /** Names the fields beside `request` that had no effect. */
  note?: string;
};

/** Whether a field asks for nothing: absent, or the empty value some models fill unused fields with. */
function isBlank(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === false ||
    value === 0 ||
    (typeof value === "string" && !value.trim()) ||
    (Array.isArray(value) && value.length === 0)
  );
}

function readNestedRequest(params: Record<string, unknown>, nested: Record<string, unknown>): ActRequest {
  const request = { ...nested };
  const unused: string[] = [];
  for (const key of ["kind", ...FLAT_ACT_REQUEST_KEYS]) {
    const beside = params[key];
    const inside = nested[key];
    if (isBlank(beside) || isDeepStrictEqual(beside, inside)) {
      continue;
    }
    if (key === "targetId" && typeof beside === "string" && typeof inside === "string" && inside.trim()) {
      if (beside.trim() !== inside.trim()) {
        throw new ToolInputError(
          `act: targetId "${beside.trim()}" and request.targetId "${inside.trim()}" name different tabs. ` +
            "Nothing was done; give the tab once.",
        );
      }
      continue;
    }
    if (CALL_WIDE_KEYS.has(key) && isBlank(inside)) {
      request[key] = beside;
      continue;
    }
    unused.push(key);
  }
  return {
    request: request as BrowserActRequest,
    ...(unused.length > 0
      ? {
          note: `act read its request only; ${unused.join(", ")} outside it had no effect. Put act fields inside request.`,
        }
      : {}),
  };
}

export function readActRequest(params: Record<string, unknown>): ActRequest {
  const nested = params.request;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    return readNestedRequest(params, nested as Record<string, unknown>);
  }

  const kind = readStringParam(params, "kind");
  // A sequence carries its kinds per step, and a goal has none: both are acts without one.
  if (!kind && !Array.isArray(params.steps) && typeof params.goal !== "string") {
    return {};
  }

  const request: Record<string, unknown> = kind ? { kind } : {};
  for (const key of FLAT_ACT_REQUEST_KEYS) {
    if (Object.hasOwn(params, key)) {
      request[key] = params[key];
    }
  }
  return { request: request as BrowserActRequest };
}

/** The act's result with the note on its own line, outside anything the page wrote. */
export function withActNote(result: AgentToolResult<unknown>, note: string | undefined): AgentToolResult<unknown> {
  return note ? { ...result, content: [...(result.content ?? []), { type: "text" as const, text: note }] } : result;
}
