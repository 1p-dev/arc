import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onSessionTranscriptMutation, type SessionTranscriptMutation } from "./transcript-mutations.js";
import { applyCredentialRedaction, planCredentialRedaction, redactLine } from "./transcript-redaction.js";

/**
 * local-ai #7: a transcript that already holds a credential value is remediated
 * without the caller naming or seeing the value.
 */
const SECRET = "sk-platform-0123456789abcdef"; // secret-scan-ok -- fixture
const QUOTED = 'pw"with\\quote'; // a value JSON escapes: appears in the file as pw\"with\\\\quote -- secret-scan-ok
const CREDENTIALS = [
  { name: "LLM_PROVIDER_PLAYER_ONE_API_KEY", value: SECRET },
  { name: "DB_PASSWORD", value: QUOTED },
];

function entry(id: string, parentId: string | null, role: string, text: string) {
  return JSON.stringify({ type: "message", id, parentId, message: { role, content: [{ type: "text", text }] } });
}

let dir = "";
let file = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "transcript-redaction-"));
  file = join(dir, "session.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", version: 3, id: "s1" }),
      entry("e1", null, "user", "run env for me"),
      entry(
        "e2",
        "e1",
        "toolResult",
        `PATH=/usr/bin\nLLM_PROVIDER_PLAYER_ONE_API_KEY=${SECRET}\nDB_PASSWORD=${QUOTED}\n`,
      ),
      entry("e3", "e2", "assistant", `Your key is ${SECRET}, twice: ${SECRET}.`),
      "",
      "not json but holds " + SECRET,
      entry("e4", "e3", "user", "thanks"),
    ].join("\n") + "\n",
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("redactLine", () => {
  it("replaces every spelling of a value with the marker naming the variable, and says which names it held", () => {
    const forms = [
      { name: "A", forms: ["value-one-long"] },
      { name: "B", forms: ['x"y', 'x\\"y'] },
    ];
    const out = redactLine('{"t":"value-one-long and x\\"y and value-one-long"}', forms);
    expect(out.line).toBe('{"t":"[REDACTED:A] and [REDACTED:B] and [REDACTED:A]"}');
    expect(out.names).toEqual(["A", "B"]);
    expect(out.counts).toEqual({ A: 2, B: 1 });
    expect(JSON.parse(out.line)).toEqual({ t: "[REDACTED:A] and [REDACTED:B] and [REDACTED:A]" });
  });

  it("leaves a line without a value untouched", () => {
    expect(redactLine('{"t":"nothing here"}', [{ name: "A", forms: ["value-one-long"] }])).toEqual({
      line: '{"t":"nothing here"}',
      names: [],
      counts: {},
    });
  });
});

describe("planCredentialRedaction", () => {
  it("reports the entries and names, never a value, and leaves the file alone", async () => {
    const before = readFileSync(file, "utf8");
    const plan = await planCredentialRedaction(file, CREDENTIALS);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(plan.totalLines).toBe(7);
    expect(plan.searched).toEqual(["LLM_PROVIDER_PLAYER_ONE_API_KEY", "DB_PASSWORD"]);
    expect(plan.entries).toEqual([
      { id: "e2", line: 2, names: ["LLM_PROVIDER_PLAYER_ONE_API_KEY", "DB_PASSWORD"] },
      { id: "e3", line: 3, names: ["LLM_PROVIDER_PLAYER_ONE_API_KEY"] },
      { id: null, line: 5, names: ["LLM_PROVIDER_PLAYER_ONE_API_KEY"] },
    ]);
    expect(plan.countsByName).toEqual({ LLM_PROVIDER_PLAYER_ONE_API_KEY: 4, DB_PASSWORD: 1 });
    expect(JSON.stringify(plan)).not.toContain(SECRET);
    expect(JSON.stringify(plan)).not.toContain("with");
  });

  it("finds nothing when no credential is known", async () => {
    const plan = await planCredentialRedaction(file, []);
    expect(plan.entries).toEqual([]);
    expect(plan.searched).toEqual([]);
  });
});

describe("applyCredentialRedaction", () => {
  it("rewrites only the matched lines, keeps ids and order, and publishes the rewrite", async () => {
    const mutations: SessionTranscriptMutation[] = [];
    const unsubscribe = onSessionTranscriptMutation((mutation) => mutations.push(mutation));
    const plan = await applyCredentialRedaction(file, CREDENTIALS);
    unsubscribe();

    expect(plan.entries.map((e) => e.id)).toEqual(["e2", "e3", null]);
    const after = readFileSync(file, "utf8");
    expect(after).not.toContain(SECRET);
    expect(after).not.toContain(JSON.stringify(QUOTED).slice(1, -1));
    const lines = after.split("\n");
    expect(lines.at(-1)).toBe("");
    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe(JSON.stringify({ type: "session", version: 3, id: "s1" }));
    expect(lines[1]).toBe(entry("e1", null, "user", "run env for me"));
    expect(JSON.parse(lines[2])).toMatchObject({
      id: "e2",
      parentId: "e1",
      message: {
        content: [
          {
            text: "PATH=/usr/bin\nLLM_PROVIDER_PLAYER_ONE_API_KEY=[REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]\nDB_PASSWORD=[REDACTED:DB_PASSWORD]\n",
          },
        ],
      },
    });
    expect(JSON.parse(lines[3]).message.content[0].text).toBe(
      "Your key is [REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY], twice: [REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY].",
    );
    expect(lines[4]).toBe("");
    expect(lines[5]).toBe("not json but holds [REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]");
    expect(lines[6]).toBe(entry("e4", "e3", "user", "thanks"));
    expect(mutations).toEqual([expect.objectContaining({ kind: "invalidate", reason: "rewrite" })]);
  });

  it("leaves a file with no occurrence byte for byte as it was, with no rewrite published", async () => {
    const mutations: SessionTranscriptMutation[] = [];
    const unsubscribe = onSessionTranscriptMutation((mutation) => mutations.push(mutation));
    const before = readFileSync(file, "utf8");
    const plan = await applyCredentialRedaction(file, [{ name: "OTHER_TOKEN", value: "never-in-this-file-0001" }]);
    unsubscribe();
    expect(plan.entries).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(mutations).toEqual([]);
  });

  it("is idempotent: a second apply finds nothing", async () => {
    await applyCredentialRedaction(file, CREDENTIALS);
    const again = await applyCredentialRedaction(file, CREDENTIALS);
    expect(again.entries).toEqual([]);
  });
});
