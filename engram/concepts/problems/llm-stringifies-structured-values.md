---
created: 2026-04-15
updated: 2026-04-15
---

# LLMs stringify structured JSON values passed through tool parameters

## The footgun

Tool parameters declared as "opaque JSON" (no strict JSON Schema `type: "object"`) let the LLM pass either a bare object (`{ foo: 1 }`) or a JSON string (`'{"foo":1}'`). Many LLMs default to the string form when the value is visible structured data they want to "preserve". If the receiving code does `typeof value === "object"` or a spread `{...value}` without a shape check, the string silently fails / produces garbage:

- `typeof "..." === "object"` is **false**, so shape checks miss the value entirely.
- `{ ..."foo" }` in JavaScript produces `{ "0": "f", "1": "o", "2": "o" }` — a char-indexed map with one key per character. When this then leaks into downstream logs or prompts, it looks like "N keys, M bytes" gibberish.

## Where we've hit it

All three on the flowdown state machine, same week (2026-04-13 → 2026-04-15):

1. **Operator-response resume** (`planOperatorResponse`). The LLM stored a scratchpad string via `flow_state({scratchpad: "..."})`. On wake, we did `{ ...scratch, __operatorResponse: response }` → char-indexed scratchpad on next dispatch. Executor reported *"the scratchpad was serialised as a character-indexed object"* in its end-of-run reflection.
2. **Sub-flow spawn detection** (`resolveNextAction`). The LLM completed a RUN FLOW step with `flow_state({result: '{"runFlowInputs":{...}}'})` (string). The spawn check `typeof === "object" && "runFlowInputs" in result` missed the string entirely; engine advanced to the next step instead of spawning the child. Sub-flows never ran.
3. **Sub-flow return injection** (`planChildCompletion`). Parent's stored `runFlowInputs` result was a string; spreading it into `previousResults[callerStep]` produced a char-indexed map. Executor saw *"the sub-flow's result was truncated in transit, carrying 772 bytes across 46 keys"* and had to improvise around it.

## The fix pattern

Normalise to an object before any shape check or spread. Two helpers cover the cases we've seen:

```typescript
/** Coerce whatever the LLM stored into a plain object for safe spread. */
function coerceScratchpadToObject(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { _prev: parsed };
    } catch {
      return { _prev: raw };
    }
  }
  return { _prev: raw };
}

/** Parse JSON-string results; null for non-object, non-parseable values. */
function asObjectResult(result: unknown): Record<string, unknown> | null {
  if (result == null) return null;
  if (typeof result === "object" && !Array.isArray(result)) return result as Record<string, unknown>;
  if (typeof result === "string") {
    try {
      const parsed = JSON.parse(result);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* not JSON */ }
  }
  return null;
}
```

Both live in `flowdown/lib/stateMachine.ts`. Same pattern anywhere else the LLM might hand back a structured value via an untyped tool parameter.

## Preventive measures

1. **Declare JSON Schema `type: "object"`** on tool parameters that must be objects. The LLM is more likely to pass a bare object when the schema says so. It is not a guarantee -- older and smaller models still string-ify sometimes -- but it's the first line of defence.
2. **Spell it out in the parameter description.** E.g. `"Pass a JSON object/value directly, NOT a JSON string. Good: result: { verdict: 'ok' }. Bad: result: '{\"verdict\":\"ok\"}'."` We did this on `flow_state({result})` on 2026-04-15.
3. **Treat every tool-parameter value that you spread or key into as potentially string-shaped** until you've parsed it. Either coerce at the boundary, or assert a schema.

## Don't "fix" the LLM

Tempting to add a system-prompt instruction saying "never stringify JSON". It won't land reliably across every model/tokenisation and you'll still hit the bug in production. Fix it server-side with one of the two helpers. The skill already says to pass objects; the engine tolerates both shapes as a belt-and-braces measure.

## History

- 2026-04-13: discovered via scratchpad char-index on operator-reply resume.
- 2026-04-15: hit twice more on the sub-flow spawn + return paths. Same fix each time -- added `asObjectResult()` next to the existing `coerceScratchpadToObject()`.
