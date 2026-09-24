#!/usr/bin/env node

// Helper for the 0.3.257 platform update that retires USER.md.
//
// scan (default, read-only): for each agent workspace given, report whether a
//   USER.md is there, its size and digest, and whether it is an untouched copy
//   of a template the platform shipped. It never prints file contents.
// --backup: move each agent's USER.md to a dated backup inside its own
//   workspace (USER.retired-<date>.md). Never overwrites anything.
// --record-done: write the record that this update has run, so it never asks
//   again. Scan reports it as `done`.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.join(HERE, "user-md-templates");
const RECORD_RELATIVE = path.join("update-backups", "0.3.257", "user-md-retired.json");
const OUTCOMES = new Set(["merged", "declined", "nothing-to-merge", "partial"]);

function usage() {
  return `usage:
  node find-user-md.mjs --state-dir <path> --workspace <agentId>=<dir> [--workspace ...]
  node find-user-md.mjs --state-dir <path> --workspace <agentId>=<dir> ... --backup --date <YYYY-MM-DD>
  node find-user-md.mjs --state-dir <path> --workspace <agentId>=<dir> ... --record-done --outcome <outcome>
  node find-user-md.mjs --self-test

--state-dir   The State dir from the system prompt (where the done record is kept).
--workspace   One agent's id and workspace directory, from oc_agents_list(detail: true). Repeatable.
--backup      Move each USER.md to USER.retired-<date>.md in the same workspace. Never overwrites.
--record-done Record that the update has run. Outcome: merged, declined, nothing-to-merge or partial.

The scan never prints file contents.`;
}

function requireValue(argv, index, option) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${option} requires a value`);
  }
  return value;
}

function parseArguments(argv) {
  const options = { stateDir: "", workspaces: [], backup: false, date: "", recordDone: false, outcome: "" };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--self-test") {
      options.selfTest = true;
    } else if (argument === "--help" || argument === "-h") {
      options.help = true;
    } else if (argument === "--state-dir") {
      options.stateDir = requireValue(argv, index, argument);
      index += 1;
    } else if (argument === "--workspace") {
      const value = requireValue(argv, index, argument);
      const at = value.indexOf("=");
      if (at < 1 || at === value.length - 1) {
        throw new Error("--workspace takes <agentId>=<dir>");
      }
      options.workspaces.push({ agentId: value.slice(0, at), dir: path.resolve(value.slice(at + 1)) });
      index += 1;
    } else if (argument === "--backup") {
      options.backup = true;
    } else if (argument === "--date") {
      options.date = requireValue(argv, index, argument);
      index += 1;
    } else if (argument === "--record-done") {
      options.recordDone = true;
    } else if (argument === "--outcome") {
      options.outcome = requireValue(argv, index, argument);
      index += 1;
    } else {
      throw new Error(`unknown option ${argument}`);
    }
  }
  return options;
}

/** The digest the runtime's migration uses: line endings normalised, surrounding whitespace trimmed. */
function digest(text) {
  return crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n").trim()).digest("hex");
}

function shippedTemplates(templatesDir = TEMPLATES_DIR) {
  const byDigest = new Map();
  for (const name of fs.readdirSync(templatesDir)) {
    if (name.endsWith(".md")) {
      byDigest.set(digest(fs.readFileSync(path.join(templatesDir, name), "utf8")), name.replace(/\.md$/, ""));
    }
  }
  return byDigest;
}

function recordPath(stateDir) {
  return path.join(stateDir, RECORD_RELATIVE);
}

function existingBackups(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => /^USER\.retired-\d{4}-\d{2}-\d{2}(-\d+)?\.md$/.test(name));
  } catch {
    return [];
  }
}

function scan(options, templates = shippedTemplates()) {
  const agents = options.workspaces.map(({ agentId, dir }) => {
    const file = path.join(dir, "USER.md");
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if (error.code === "ENOENT") {
        return { agentId, workspace: dir, present: false, backups: existingBackups(dir) };
      }
      return { agentId, workspace: dir, present: true, error: error.code ?? String(error) };
    }
    if (!stat.isFile()) {
      return { agentId, workspace: dir, present: true, error: "not a regular file" };
    }
    const text = fs.readFileSync(file, "utf8");
    const sum = digest(text);
    return {
      agentId,
      workspace: dir,
      present: true,
      file,
      bytes: stat.size,
      blank: !text.trim(),
      template: templates.get(sum) ?? null,
      sha256: sum,
      backups: existingBackups(dir),
    };
  });
  const done = fs.existsSync(recordPath(options.stateDir));
  return { status: "ok", done, agents };
}

function backup(options) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(options.date)) {
    throw new Error("--backup needs --date YYYY-MM-DD");
  }
  const moves = [];
  for (const { agentId, dir } of options.workspaces) {
    const source = path.join(dir, "USER.md");
    if (!fs.existsSync(source)) {
      moves.push({ agentId, moved: false, reason: "absent" });
      continue;
    }
    let target = path.join(dir, `USER.retired-${options.date}.md`);
    for (let n = 2; fs.existsSync(target); n += 1) {
      target = path.join(dir, `USER.retired-${options.date}-${n}.md`);
    }
    try {
      fs.renameSync(source, target);
      moves.push({ agentId, moved: true, backup: target });
    } catch (error) {
      moves.push({ agentId, moved: false, reason: error.code ?? String(error) });
    }
  }
  return { status: moves.every((move) => move.moved || move.reason === "absent") ? "ok" : "partial", moves };
}

function recordDone(options) {
  if (!OUTCOMES.has(options.outcome)) {
    throw new Error(`--record-done needs --outcome ${[...OUTCOMES].join("|")}`);
  }
  const target = recordPath(options.stateDir);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const record = {
    completedAt: new Date().toISOString(),
    outcome: options.outcome,
    agents: options.workspaces.map(({ agentId }) => agentId),
  };
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
  return { status: "ok", record: target };
}

function selfTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "find-user-md-"));
  try {
    const templates = shippedTemplates();
    assert.ok(templates.size >= 4, "the shipped templates are beside this helper");
    const [templateName] = [...templates.values()];
    const templateText = fs.readFileSync(path.join(TEMPLATES_DIR, `${templateName}.md`), "utf8");
    const stateDir = path.join(root, "state");
    const make = (id, text) => {
      const dir = path.join(root, id);
      fs.mkdirSync(dir, { recursive: true });
      if (text !== undefined) {
        fs.writeFileSync(path.join(dir, "USER.md"), text);
      }
      return { agentId: id, dir };
    };
    const workspaces = [
      make("edited", "# About the operator\n\n- Prefers short answers.\n"),
      make("untouched", `\r\n${templateText.replace(/\n/g, "\r\n")}\n`),
      make("none"),
    ];
    const options = { stateDir, workspaces };

    const first = scan(options, templates);
    assert.equal(first.done, false);
    const byId = Object.fromEntries(first.agents.map((agent) => [agent.agentId, agent]));
    assert.equal(byId.edited.present, true);
    assert.equal(byId.edited.template, null);
    assert.equal(byId.untouched.template, templateName);
    assert.equal(byId.none.present, false);
    assert.ok(!JSON.stringify(first).includes("Prefers short answers"), "the scan never prints contents");

    const moved = backup({ ...options, date: "2026-09-24" });
    assert.equal(moved.status, "ok");
    assert.equal(fs.existsSync(path.join(workspaces[0].dir, "USER.md")), false);
    assert.equal(fs.existsSync(path.join(workspaces[0].dir, "USER.retired-2026-09-24.md")), true);
    // A second backup on the same day never overwrites the first.
    fs.writeFileSync(path.join(workspaces[0].dir, "USER.md"), "again");
    backup({ ...options, date: "2026-09-24" });
    assert.equal(fs.readFileSync(path.join(workspaces[0].dir, "USER.retired-2026-09-24-2.md"), "utf8"), "again");

    recordDone({ ...options, outcome: "merged" });
    assert.equal(scan(options, templates).done, true);
    return { status: "passed" };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n\n${usage()}\n`);
    process.exit(2);
  }
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (options.selfTest) {
    process.stdout.write(`${JSON.stringify(selfTest())}\n`);
    return;
  }
  if (!options.stateDir || options.workspaces.length === 0) {
    process.stderr.write(`pass --state-dir and at least one --workspace\n\n${usage()}\n`);
    process.exit(2);
  }
  try {
    const result = options.backup ? backup(options) : options.recordDone ? recordDone(options) : scan(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }
}

main();
