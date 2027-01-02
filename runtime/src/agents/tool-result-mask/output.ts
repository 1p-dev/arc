import { MASKED_VALUE } from "../../browser/secret-fields.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { scrubExactValues } from "../../vault/exact-scrub.js";
import { TOOL_RESULT_MASKED_EVENT } from "./apply.js";
import { holdUnmaskedResult } from "./held.js";
import { unmaskHint } from "./mask.js";
import { type MaskSecretsDeps, maskableSecrets } from "./secrets.js";

/**
 * Command output the runtime hands the model itself, outside a tool result: a
 * background command's completion wake and an approved run's follow-up. They
 * never pass through the tool adapter, so they are masked here the same way,
 * held under `holdId` and given the same one-line way back with
 * `tool_result_unmask`. Never throws: on any failure the text goes as it was.
 */

const log = createSubsystemLogger("tool-result-mask");

export async function maskStoredSecretsInOutput(params: {
  text: string;
  sessionKey: string;
  /** Where the full text is held for an unmask: unique per wake or follow-up, e.g. `exec-wake:<id>`. */
  holdId: string;
  source: string;
  /** Cuts or flattens the text for the model. Given here, never done before: a value it breaks up is not found. */
  shorten?: (text: string) => string;
  deps?: MaskSecretsDeps;
}): Promise<string> {
  const { text, sessionKey, holdId, source, shorten = (whole: string) => whole } = params;
  if (!text || !sessionKey) {
    return shorten(text);
  }
  try {
    const known = await maskableSecrets(params.deps);
    const scrubbed = scrubExactValues(
      text,
      known.map((entry) => entry.value),
      MASKED_VALUE,
    );
    const shown = shorten(scrubbed.text);
    if (scrubbed.matches === 0 || !shown.includes(MASKED_VALUE)) {
      return shown;
    }
    const nameOf = new Map(known.map((entry) => [entry.value, entry.name]));
    const names = [...new Set(scrubbed.found.map((value) => nameOf.get(value) ?? "a stored secret"))];
    holdUnmaskedResult({
      sessionKey,
      toolCallId: holdId,
      toolName: source,
      content: [{ type: "text", text: shorten(text) }],
      names,
    });
    log.info(`masked ${names.join(", ")} in ${source} output`, {
      evt: TOOL_RESULT_MASKED_EVENT,
      tool: source,
      names: names.join(","),
      session: sessionKey,
    });
    return `${shown}\n${unmaskHint(names, holdId)}`;
  } catch (error) {
    log.warn(`${source} output not masked: ${String(error)}`, { evt: "tool-result-mask-failed", tool: source });
    return shorten(text);
  }
}
