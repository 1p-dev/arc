/**
 * The one shape of a `tools_load` that carries a call:
 *
 *   tools_load({ tools: ["<name>"], call: { ...<name>'s arguments } })
 *
 * It loads one tool and runs it with `call` once it is live, returning that
 * tool's result. The progressive-disclosure guard writes it when a model calls
 * a tool before loading it, so the transcript and the model's next-turn context
 * keep the call the model made (#807); a model may also write it itself.
 *
 * `readToolsLoadCall` is the one verdict on whether a load's `call` runs: the
 * live attach replays only what it returns, and `tools_load` reads it to say in
 * its result that a call beside several names or a toolset did not run (that
 * load still attaches everything it names).
 *
 * Kept free of other imports: the stream guard, the live attach, `tools_load`
 * and transcript repair all read it, and none of them may drag the others in.
 */

/** A name list from a string or an array, trimmed, with blanks dropped. */
export function readToolsLoadNameList(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The arguments the guard writes for a call to `name`. Key order is fixed and
 * `call` is left out when the model's arguments are not an object, so the same
 * call always serialises to the same bytes and never fails `tools_load`'s own
 * validation.
 */
export function buildToolsLoadCallArgs(name: string, callArgs: unknown): Record<string, unknown> {
  return isPlainObject(callArgs) ? { tools: [name], call: callArgs } : { tools: [name] };
}

/** The call a `tools_load`'s params carry, or undefined when they carry none. */
export function readToolsLoadCall(params: unknown): { name: string; args: Record<string, unknown> } | undefined {
  if (!isPlainObject(params) || !isPlainObject(params.call)) {
    return undefined;
  }
  const names = readToolsLoadNameList(params.tools);
  if (names.length !== 1 || readToolsLoadNameList(params.toolsets).length > 0) {
    return undefined;
  }
  return { name: names[0], args: params.call };
}
