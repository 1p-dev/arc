import { describe, expect, it } from "vitest";
import { createHarnessEventScrub } from "./harness-event-scrub.js";
import { createHarnessTextStream, harnessTextSafeCut } from "./harness-text-stream.js";

/**
 * A harness's reply as it streams, and its events as a channel takes them, masked as the whole will be: a stored value
 * split across chunks never goes out in pieces (security re-read of lane J, G1 and G2).
 */

const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere

function streamOf(chunks: string[]) {
  const stream = createHarnessTextStream(() => [STORED]);
  let whole = "";
  const deltas: string[] = [];
  for (const chunk of chunks) {
    whole += chunk;
    deltas.push(stream.next(whole).delta);
  }
  deltas.push(stream.end(whole).delta);
  return deltas;
}

describe("a harness's reply as it streams", () => {
  it("never shows a stored value split across chunks, and reads as the masked whole to a reader that appends", () => {
    const deltas = streamOf([
      "The token is ",
      STORED.slice(0, 12),
      STORED.slice(12, 25),
      `${STORED.slice(25)} and works.`,
    ]);
    for (let shown = ""; deltas.length > 0; ) {
      shown += deltas.shift();
      expect(shown).not.toContain(STORED.slice(0, 8));
    }
    expect(streamOf(["The token is ", STORED.slice(0, 12), `${STORED.slice(12)} and works.`]).join("")).toBe(
      "The token is [masked] and works.",
    );
  });

  it("holds back the start of a value at the end, an open PEM block and the word being written", () => {
    expect(harnessTextSafeCut(`see ${STORED.slice(0, 10)}`, [STORED])).toBe(4);
    const openPem = "key:\n-----BEGIN PRIVATE KEY-----\nMIIE"; // secret-scan-ok: a fixture, no key
    expect(harnessTextSafeCut(openPem, [])).toBe(5);
    expect(harnessTextSafeCut("all done here", [])).toBe("all done ".length);
    expect(harnessTextSafeCut("all done here ", [])).toBe("all done here ".length);
  });
});

describe("a harness turn's events for a channel", () => {
  it("send no stored value, split across chunks or in a step's title, and the masked text whole by the end", () => {
    const scrub = createHarnessEventScrub(() => [STORED]);
    const sent = [
      ...scrub.onEvent({ type: "text_delta", text: `Use ${STORED.slice(0, 15)}`, stream: "output" }),
      ...scrub.onEvent({ type: "text_delta", text: `${STORED.slice(15)} now.`, stream: "output" }),
      ...scrub.onEvent({
        type: "tool_call",
        text: `curl -H 'X-Auth: ${STORED}' (completed)`,
        title: `curl -H 'X-Auth: ${STORED}'`,
        status: "completed",
        toolCallId: "t1",
      }),
      ...scrub.end(),
    ];
    expect(JSON.stringify(sent)).not.toContain(STORED.slice(0, 12));
    const text = sent.flatMap((event) => (event.type === "text_delta" ? [event.text] : [])).join("");
    expect(text).toBe("Use [masked] now.");
    const step = sent.find((event) => event.type === "tool_call");
    expect(step?.type === "tool_call" ? step.title : "").toContain("[masked]");
  });
});
