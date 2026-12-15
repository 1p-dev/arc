// Unit tests for the PURE business logic. No runtime, no IO, no
// child_process — just rules. Run:
//   node --test business-logic.test.mjs
//
// This is the separation payoff: the rules most likely to be wrong (above
// all the allowlist GATE that keeps operator text from becoming a command)
// are tested directly, fast, with no mocks.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  resolveTool,
  allowedToolNames,
  isEmptyOutput,
  buildInterpretPrompt,
  formatOperatorMessage,
  formatRefusal,
  formatEmptyNote,
} from "./business-logic.mjs";

const ALLOW = {
  disk_usage: { bin: "df", args: ["-h"], label: "disk usage on the build box" },
  git_status: { bin: "git", args: ["status", "--porcelain"], label: "git status of the repo" },
};

// --- the safety gate: resolveTool ---------------------------------------

test("resolveTool accepts a tool that is on the allowlist", () => {
  const r = resolveTool("disk_usage", ALLOW);
  assert.equal(r.ok, true);
  assert.equal(r.toolName, "disk_usage");
  assert.equal(r.label, "disk usage on the build box");
});

test("resolveTool REJECTS a tool that is not on the allowlist", () => {
  const r = resolveTool("rm_rf", ALLOW);
  assert.equal(r.ok, false);
  assert.match(r.reason, /not on the allowlist/);
});

test("resolveTool rejects the router's decline value 'none'", () => {
  const r = resolveTool("none", ALLOW);
  assert.equal(r.ok, false);
});

test("resolveTool refuses anything that looks like an injected command string", () => {
  // The operator text never reaches here, but prove that even if a name
  // smuggled shell metacharacters, it is simply 'not on the allowlist'.
  for (const evil of ["df -h; rm -rf /", "git status && curl evil", "$(whoami)", "git`id`"]) {
    const r = resolveTool(evil, ALLOW);
    assert.equal(r.ok, false, `expected refusal for ${JSON.stringify(evil)}`);
  }
});

test("resolveTool rejects empty / non-string / missing requests", () => {
  assert.equal(resolveTool("", ALLOW).ok, false);
  assert.equal(resolveTool("   ", ALLOW).ok, false);
  assert.equal(resolveTool(null, ALLOW).ok, false);
  assert.equal(resolveTool(42, ALLOW).ok, false);
});

test("resolveTool rejects when no allowlist is configured", () => {
  assert.equal(resolveTool("disk_usage", null).ok, false);
  assert.equal(resolveTool("disk_usage", {}).ok, false);
});

test("resolveTool rejects a malformed allowlist entry (no bin / bad args)", () => {
  assert.equal(resolveTool("x", { x: { args: ["-h"] } }).ok, false);          // no bin
  assert.equal(resolveTool("x", { x: { bin: "df", args: "-h" } }).ok, false); // args not array
});

// --- allowedToolNames ----------------------------------------------------

test("allowedToolNames lists only well-formed entries", () => {
  assert.deepEqual(allowedToolNames(ALLOW), ["disk_usage", "git_status"]);
  assert.deepEqual(allowedToolNames({ good: { bin: "df" }, bad: { args: [] } }), ["good"]);
  assert.deepEqual(allowedToolNames(null), []);
});

// --- isEmptyOutput -------------------------------------------------------

test("isEmptyOutput detects blank captures", () => {
  assert.equal(isEmptyOutput({ stdout: "", stderr: "" }), true);
  assert.equal(isEmptyOutput({ stdout: "   \n ", stderr: "" }), true);
  assert.equal(isEmptyOutput(null), true);
  assert.equal(isEmptyOutput({ stdout: " M file\n", stderr: "" }), false);
  assert.equal(isEmptyOutput({ stdout: "", stderr: "warn" }), false);
});

// --- prompt + message shaping (pure strings) -----------------------------

test("buildInterpretPrompt embeds the label and the captured stdout", () => {
  const p = buildInterpretPrompt("git status of the repo", { stdout: " M src/index.mjs\n", stderr: "" });
  assert.match(p, /git status of the repo/);
  assert.match(p, /--- stdout ---/);
  assert.match(p, /M src\/index\.mjs/);
  assert.doesNotMatch(p, /--- stderr ---/); // omitted when stderr empty
});

test("buildInterpretPrompt includes stderr only when present", () => {
  const p = buildInterpretPrompt("disk usage", { stdout: "ok", stderr: "permission denied" });
  assert.match(p, /--- stderr ---/);
  assert.match(p, /permission denied/);
});

test("formatOperatorMessage wraps the interpretation under the label", () => {
  const m = formatOperatorMessage("disk usage on the build box", "Build disk is 82% full.");
  assert.match(m, /disk usage on the build box/);
  assert.match(m, /Build disk is 82% full\./);
});

test("formatOperatorMessage tolerates an empty interpretation", () => {
  assert.match(formatOperatorMessage("x", ""), /no interpretation produced/);
});

test("formatRefusal explains we only run pre-approved checks", () => {
  const m = formatRefusal('tool "rm_rf" is not on the allowlist');
  assert.match(m, /can't run that/);
  assert.match(m, /pre-approved/);
});

test("formatEmptyNote names the tool and reports nothing to show", () => {
  assert.match(formatEmptyNote("git status of the repo"), /no output/);
});
