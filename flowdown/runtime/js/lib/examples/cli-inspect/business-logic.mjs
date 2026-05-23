// REFERENCE: business-logic.mjs — PURE domain logic for cli-inspect.
//
// Separation of concerns: this module holds the flow's BUSINESS RULES as
// pure functions. No `rt`, no IO, no child_process, no awaits, no env.
// Everything here is deterministic and trivially unit-testable (see
// business-logic.test.mjs).
//
// THE SAFETY BOUNDARY STARTS HERE.
// The whole point of this reference is that operator text can NEVER become
// a shell command. The mechanism has two halves:
//
//   1. (here) resolveTool() maps an LLM-chosen tool *name* to a known
//      allowlist entry, and REJECTS anything not in the allowlist. It only
//      ever returns a name + label drawn from the config — never anything
//      derived from the operator's free text.
//   2. (cli.mjs) actually runs the command via execFile with the fixed
//      {bin, args} the allowlist holds. No shell, no interpolation.
//
// So the dangerous step (execution) only ever sees a vetted allowlist
// entry, and this module is the gate that proves the request maps to one.

// --- the domain model ----------------------------------------------------
// A "Job" is the shape the rest of the flow passes around.
//
//   Job = {
//     ref: string,          // "JOB-..." stable id
//     operatorId: string,   // who asked (channel address)
//     channel: string,      // where they asked from
//     toolName: string,     // an ALLOWED tool name (key of the allowlist)
//     label: string,        // human label for the tool, from the allowlist
//     status: "running" | "interpreted" | "refused" | "empty",
//   }
//
// The allowlist itself is CONFIG (bindings.json -> allowedTools). Each
// entry is { bin, args, label }. business-logic only ever reads the keys
// and labels; cli.mjs reads bin+args to execute. business-logic never
// reads or constructs bin/args, so there is nothing here that could be
// turned into a command.

/**
 * Resolve the tool the router picked against the configured allowlist.
 *
 * @param requestedName  the `tool` field the LLM router returned
 * @param allowedTools   the config map: { [name]: { bin, args, label } }
 * @returns { ok:true, toolName, label } when the name is in the allowlist,
 *          { ok:false, reason } otherwise (unknown / disallowed / malformed).
 *
 * This is the pure rejection gate. The artifact calls it BEFORE asking
 * cli.mjs to run anything, so a request for a tool that is not on the
 * allowlist never reaches execution.
 */
export function resolveTool(requestedName, allowedTools) {
  if (!allowedTools || typeof allowedTools !== "object") {
    return { ok: false, reason: "no allowlist configured" };
  }
  if (typeof requestedName !== "string" || !requestedName.trim()) {
    return { ok: false, reason: "no tool requested" };
  }
  const name = requestedName.trim();
  const entry = allowedTools[name];
  if (!entry || typeof entry !== "object") {
    return { ok: false, reason: `tool "${name}" is not on the allowlist` };
  }
  // Defence in depth: an allowlist entry must itself be well-formed. A
  // misconfigured entry (no bin) is treated as not-allowed rather than
  // letting cli.mjs try to run something half-specified.
  if (typeof entry.bin !== "string" || !entry.bin.trim()) {
    return { ok: false, reason: `allowlist entry "${name}" has no bin` };
  }
  if (entry.args != null && !Array.isArray(entry.args)) {
    return { ok: false, reason: `allowlist entry "${name}" args must be an array` };
  }
  return { ok: true, toolName: name, label: typeof entry.label === "string" ? entry.label : name };
}

/**
 * The list of tool names the router is allowed to choose from, derived
 * from the configured allowlist. The artifact feeds this into the router
 * schema's enum so the LLM can only ever pick a known name (and also adds
 * an explicit "none" so it can decline). Pure: keys only.
 */
export function allowedToolNames(allowedTools) {
  if (!allowedTools || typeof allowedTools !== "object") return [];
  return Object.keys(allowedTools).filter((k) => {
    const e = allowedTools[k];
    return e && typeof e === "object" && typeof e.bin === "string" && e.bin.trim();
  });
}

/**
 * Decide whether captured tool output is empty (only whitespace). The
 * artifact branches on this to handle the "tool ran but said nothing"
 * case gracefully instead of asking the LLM to interpret a blank string.
 */
export function isEmptyOutput(captured) {
  if (!captured || typeof captured !== "object") return true;
  const out = typeof captured.stdout === "string" ? captured.stdout : "";
  const err = typeof captured.stderr === "string" ? captured.stderr : "";
  return out.trim() === "" && err.trim() === "";
}

/**
 * Shape the prompt that funnels captured CLI output to the interpreting
 * LLM. Pure string assembly. Note we send the tool LABEL (a config
 * string) and the captured output, never the operator's raw text — the
 * interpreter's job is to read the tool output, not re-parse intent.
 *
 * The output is bounded (cli.mjs caps it), and we say so in the prompt so
 * the model knows a truncation marker is expected, not corruption.
 */
export function buildInterpretPrompt(label, captured) {
  const stdout = (captured?.stdout ?? "").trim();
  const stderr = (captured?.stderr ?? "").trim();
  const parts = [
    `An operator asked for "${label}". Here is the raw output of the local`,
    `command that was run. Summarise what it means for the operator in two`,
    `or three plain sentences. Call out anything that looks like a problem.`,
    ``,
    `--- stdout ---`,
    stdout || "(empty)",
  ];
  if (stderr) {
    parts.push(``, `--- stderr ---`, stderr);
  }
  return parts.join("\n");
}

/**
 * Format the message sent to the operator once the LLM has interpreted the
 * output. Pure formatting; the artifact does the sending.
 */
export function formatOperatorMessage(label, interpretation) {
  const body = typeof interpretation === "string" && interpretation.trim()
    ? interpretation.trim()
    : "(no interpretation produced)";
  return `Result for "${label}":\n\n${body}`;
}

/**
 * Format the refusal sent to the operator when the requested tool is not
 * on the allowlist. Pure formatting. The reason comes from resolveTool.
 */
export function formatRefusal(reason) {
  return `Sorry, I can't run that. ${reason}. I only run a fixed set of pre-approved, read-only checks.`;
}

/**
 * Format the note sent to the operator when an allowed tool ran but
 * produced no output. Pure formatting.
 */
export function formatEmptyNote(label) {
  return `I ran "${label}" but it produced no output — nothing to report.`;
}
