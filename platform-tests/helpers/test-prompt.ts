/**
 * Wraps a user-message prompt for an unattended LLM-driven agent test
 * so the agent runs the work to completion instead of pausing to ask
 * clarifying questions in chat.
 *
 * Agents on a production-shaped gateway are trained to ask back when a
 * request is ambiguous (right behaviour for real operators). In the
 * automated test harness there is no human watching the chat, so the
 * agent would sit forever waiting for a reply. The preamble + trailer
 * here tell the agent:
 *
 *   - this is an automated end-to-end test
 *   - pick sensible defaults instead of pausing for chat input
 *   - keep going until the work is done
 *   - operator_ask is still permitted (some tests require requirePlanning
 *     consultation), but the agent must not block on a chat reply
 *
 * Callers should still write each test prompt to be as concrete as
 * possible -- this is a backstop against the "I have a few questions
 * first" stall, not a substitute for a well-specified request.
 */
export function testPrompt(body: string): string {
  return [
    "[TEST MODE -- automated end-to-end test, nobody is watching this chat]",
    "",
    body,
    "",
    "Test-mode rules:",
    "- Do not pause to ask me clarifying questions in chat. Pick sensible defaults",
    "  for any unstated detail and keep going.",
    "- If you genuinely need operator input for an approval gate, use the",
    "  operator_ask tool; do not wait for me to reply in this thread.",
    "- Run the work to completion (or to its natural pause point such as a",
    "  spawned coordinator session) -- do not stop and check in for permission.",
  ].join("\n");
}

/**
 * Appends a short test-mode hint to job_run's structured `suggestedTask`
 * before sending it to a coordinator session. The coordinator's first
 * user message is the suggestedTask body; without the hint the
 * coordinator may still pause for chat input on under-specified tasks.
 */
export function testSuggestedTask(suggestedTask: string): string {
  return [
    suggestedTask,
    "",
    "[TEST MODE: automated test. Pick sensible defaults for anything",
    "unstated and proceed -- do not pause for chat clarification. Use",
    "operator_ask only for required approval gates. Run to completion.]",
  ].join("\n");
}
