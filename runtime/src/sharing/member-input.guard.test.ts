/**
 * The mark that lets a share member's input join any open turn (`member-input.ts`) is sharing's own. This scan names
 * every production file that carries the field on or uses the mark; another one fails here until it is added with care.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Pass the field on, or read it. */
const CARRIERS = [
  "src/agents/pi-embedded-runner/runs.ts",
  "src/agents/session-input/passive-entry.ts",
  "src/agents/session-input/passive-remote-input.ts",
  "src/agents/steering.ts",
];
const SETTER = "src/sharing/member-input.ts";
/** Sharing's own delivery: what each sends has been proved against the roster, or is this installation's notice. */
const USERS = [
  "src/sharing/files/arrival-settle.ts",
  "src/sharing/files/arrival.ts",
  "src/sharing/files/running-turn.ts",
  "src/sharing/notices.ts",
  "src/sharing/verbs.ts",
];
/** The route's rate-limit scope, another thing of the same name. */
const RATE_LIMIT_SCOPE = /A2A_(?:PEER|KEY)_RATE_LIMIT_SCOPES\.shareMember\b|shareMember: "a2a-share-member"/g;

function filesWith(pattern: RegExp): string[] {
  return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "src", "extensions"], {
    cwd: RUNTIME,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\n")
    .filter((file) => /\.(ts|mts|tsx|js|mjs)$/.test(file) && !/\.test\.|\.test-|test-helpers|test-support/.test(file))
    .filter((file) => fs.existsSync(path.join(RUNTIME, file)))
    .filter((file) => pattern.test(fs.readFileSync(path.join(RUNTIME, file), "utf8").replace(RATE_LIMIT_SCOPE, "")))
    .toSorted();
}

describe("the share member's mark", () => {
  it("is carried only by the steer path and used only by sharing's own delivery", () => {
    expect(filesWith(/\bshareMember\b/)).toEqual(
      [...CARRIERS, SETTER, "src/sharing/files/running-turn.ts", "src/sharing/verbs.ts"].toSorted(),
    );
    expect(filesWith(/\bSHARE_MEMBER_INPUT\b/)).toEqual([SETTER, ...USERS].toSorted());
  });
});
