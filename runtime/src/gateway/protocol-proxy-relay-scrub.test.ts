import { describe, expect, it } from "vitest";
import { REDACTED, SecretScrubber, withoutSecret } from "./protocol-proxy-relay-scrub.js";

// What an upstream sends back reaches the caller without the account's key in it, however the bytes are chunked, and
// otherwise unchanged: a stream's events are not held back waiting for more.

const KEY = "AIzaSyTESTFIXTUREkey0123456789abcdefghi"; // secret-scan-ok: a fixture, not a key
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function relay(chunks: string[]): { out: string; perChunk: string[] } {
  const scrubber = new SecretScrubber(KEY);
  const perChunk = chunks.map((chunk) => decode(scrubber.push(encode(chunk))));
  return { out: perChunk.join("") + decode(scrubber.end()), perChunk };
}

describe("a relayed reply", () => {
  it("never carries the key, wherever a chunk boundary falls in it", () => {
    const body = `data: {"error":"API key ${KEY} not valid"}\n\ndata: {"echo":"${KEY}"}\n\n`;
    for (let cut = 1; cut < body.length; cut += 1) {
      const { out } = relay([body.slice(0, cut), body.slice(cut)]);
      expect(out, `cut at ${cut}`).not.toContain(KEY);
      expect(out).toBe(body.split(KEY).join(REDACTED));
    }
  });

  it("sends each whole line at once, so a stream's events are not held back", () => {
    const { perChunk } = relay(['data: {"a":1}\n\n', 'data: {"b":', "2}\n\n"]);
    expect(perChunk).toEqual(['data: {"a":1}\n\n', "", 'data: {"b":2}\n\n']);
  });

  it("leaves a reply without the key byte for byte as it came, a character split across chunks included", () => {
    const text = "Grüße 👋 from Gemini\n";
    const bytes = encode(text);
    const scrubber = new SecretScrubber(KEY);
    const out = [
      scrubber.push(bytes.subarray(0, 4)),
      scrubber.push(bytes.subarray(4, 9)),
      scrubber.push(bytes.subarray(9)),
    ];
    expect(Buffer.concat([...out, scrubber.end()]).equals(Buffer.from(bytes))).toBe(true);
  });

  it("holds back no more than could be the start of the key, however long a line is", () => {
    const scrubber = new SecretScrubber(KEY);
    const line = "x".repeat(100_000);
    const sent = scrubber.push(encode(line));
    expect(sent.length).toBe(line.length - (KEY.length - 1));
    expect(decode(sent) + decode(scrubber.end())).toBe(line);
  });

  it("scrubs the end of a reply that has no line break", () => {
    expect(relay([`{"k":"${KEY.slice(0, 10)}`, `${KEY.slice(10)}"}`]).out).toBe(`{"k":"${REDACTED}"}`);
  });
});

describe("a refusal read whole", () => {
  it("is relayed without the key, and a value too short to be one is left alone", () => {
    expect(withoutSecret(`bad key ${KEY}, ${KEY}`, KEY)).toBe(`bad key ${REDACTED}, ${REDACTED}`);
    expect(withoutSecret("a short one", "short")).toBe("a short one");
  });
});
