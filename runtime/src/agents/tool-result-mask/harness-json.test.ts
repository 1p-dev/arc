import { describe, expect, it } from "vitest";
import { capJsonInput, parseJsonInput } from "./harness-json.js";
import {
  boundHarnessStepInput,
  HARNESS_JSON_INPUT_READ_MAX_CHARS,
  HARNESS_TEXT_TRUNCATED,
  scrubAndCapHarnessStepInput,
} from "./harness-text.js";

/**
 * A step's input is the harness's call arguments as JSON. Cut as a text it left invalid JSON in every long step's row
 * (730 of 21,226 stored inputs on mai, 25 Nov 2026), so it is cut inside its values and stays JSON.
 */

const STORED = "plainStoredSecretNoShape0123456789"; // secret-scan-ok: a fixture, stored nowhere
const MAX = 4_000;

function longCommand(chars: number): string {
  return JSON.stringify({
    command: `echo ${"x".repeat(chars)}; done`,
    description: "a long run",
    run_in_background: true,
  });
}

describe("a step's JSON input when it is cut", () => {
  it("is stored whole when it fits", () => {
    const input = '{"command":"pnpm test","timeout":600000}';
    expect(scrubAndCapHarnessStepInput(input, [], MAX)).toBe(input);
  });

  it("stays JSON, at most the cap, its long value marked and its other fields whole", () => {
    const out = scrubAndCapHarnessStepInput(longCommand(10_000), [], MAX);
    expect(out.length).toBeLessThanOrEqual(MAX);
    const parsed = JSON.parse(out) as { command: string; description: string; run_in_background: boolean };
    expect(parsed.command.startsWith("echo xxx")).toBe(true);
    expect(parsed.command.endsWith(HARNESS_TEXT_TRUNCATED)).toBe(true);
    expect(parsed.description).toBe("a long run");
    expect(parsed.run_in_background).toBe(true);
  });

  it("is kept as marked JSON with its text's head when its structure alone is too big", () => {
    const many = JSON.stringify(Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`key${i}`, i])));
    const out = scrubAndCapHarnessStepInput(many, [], MAX);
    expect(out.length).toBeLessThanOrEqual(MAX);
    const parsed = JSON.parse(out) as { truncated: boolean; head: string };
    expect(parsed.truncated).toBe(true);
    expect(parsed.head.startsWith('{"key0":0')).toBe(true);
    expect(parsed.head.endsWith(HARNESS_TEXT_TRUNCATED)).toBe(true);
  });

  it("has a stored value masked wherever it stands in a value, before and after the cut", () => {
    const input = JSON.stringify({ command: `curl -H 'X-Auth: ${STORED}' ${"y".repeat(9_000)} ${STORED}` });
    const out = scrubAndCapHarnessStepInput(input, [STORED], MAX);
    expect(out).not.toContain(STORED);
    expect((JSON.parse(out) as { command: string }).command).toContain("[masked]");
  });

  it("has a stored value a bound cut at a value's end masked, not left as its first characters", () => {
    const cutAtEnd = JSON.stringify({ command: `echo ${STORED.slice(0, 14)}${HARNESS_TEXT_TRUNCATED}` });
    const out = scrubAndCapHarnessStepInput(cutAtEnd, [STORED], MAX);
    expect(out).not.toContain(STORED.slice(0, 14));
    expect((JSON.parse(out) as { command: string }).command).toBe(`echo [masked]${HARNESS_TEXT_TRUNCATED}`);
  });

  it("leaves a plain-text input (a subagent's brief) cut as a text, as before", () => {
    const brief = `Read the parser and list its bugs. ${"z".repeat(6_000)}`;
    const out = scrubAndCapHarnessStepInput(brief, [], MAX);
    expect(out).toBe(`${brief.slice(0, MAX)}${HARNESS_TEXT_TRUNCATED}`);
  });
});

describe("a step's JSON input bounded for masking", () => {
  it("is read whole up to the JSON read bound, so the cap cuts it, not the bound", () => {
    const input = longCommand(30_000);
    expect(boundHarnessStepInput(input, MAX)).toBe(input);
  });

  it("is cut inside its values past the read bound, and stays JSON", () => {
    const out = boundHarnessStepInput(longCommand(200_000), MAX);
    expect(out.length).toBeLessThanOrEqual(HARNESS_JSON_INPUT_READ_MAX_CHARS);
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("bounds a text as before", () => {
    const text = "t".repeat(50_000);
    const out = boundHarnessStepInput(text, MAX);
    expect(out.endsWith(HARNESS_TEXT_TRUNCATED)).toBe(true);
    expect(out.length).toBeLessThan(text.length);
  });
});

describe("what is read as a JSON input", () => {
  it("is an object or an array, never a bare value or a text", () => {
    expect(parseJsonInput('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonInput("[1,2]")).toEqual([1, 2]);
    expect(parseJsonInput('"just text"')).toBeUndefined();
    expect(parseJsonInput("42")).toBeUndefined();
    expect(parseJsonInput("{not json")).toBeUndefined();
    expect(parseJsonInput("plain words")).toBeUndefined();
  });

  it("caps an array by its long items too", () => {
    const items = Array.from({ length: 5 }, () => "w".repeat(3_000));
    const out = capJsonInput(items, JSON.stringify(items), MAX, HARNESS_TEXT_TRUNCATED);
    expect(out.length).toBeLessThanOrEqual(MAX);
    expect((JSON.parse(out) as string[]).every((item) => item.endsWith(HARNESS_TEXT_TRUNCATED))).toBe(true);
  });
});
