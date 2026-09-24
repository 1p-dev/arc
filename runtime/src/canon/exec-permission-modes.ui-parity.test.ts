// The permission-mode facts have two implementations with no import path
// between them: the canon owner here, read by the exec gate, and the UI copy in
// ui/src/lib/permissionModes.ts, read by the agent's Permissions tab, the
// approval card and the notifications panel. If the two disagree, the tab offers
// a mode the runtime drops, describes a mode as doing something it does not, or
// counts and lists everyday programs the gate would still ask about; the card
// names and draws a program differently from the tab. The UI module is loaded by
// a computed path so the runtime's type-check never follows it out of the
// package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { normalizeExecApprovals, resolveExecPermissionMode, type ExecApprovalsFile } from "../infra/exec-approvals.js";
import {
  DEFAULT_PROGRAM_ICON,
  EVERYDAY_PROGRAMS,
  NEW_INSTANCE_PERMISSION_MODE,
  PERMISSION_MODE_DESCRIPTIONS,
  PERMISSION_MODE_LABELS,
  PERMISSION_MODES,
  describeProgram,
  isEverydayProgram,
  isPermissionMode,
  programNameOf,
} from "./exec-permission-modes.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiModule = path.resolve(here, "..", "..", "..", "ui", "src", "lib", "permissionModes.ts");
const uiStorage = path.resolve(here, "..", "..", "..", "ui", "src", "gateway", "execPermissions.ts");

type UiModule = {
  PERMISSION_MODES: readonly string[];
  PERMISSION_MODE_LABELS: Record<string, string>;
  PERMISSION_MODE_DESCRIPTIONS: Record<string, string>;
  NEW_INSTANCE_PERMISSION_MODE: string;
  EVERYDAY_PROGRAMS: readonly string[];
  DEFAULT_PROGRAM_ICON: string;
  isPermissionMode: (value: unknown) => boolean;
  programNameOf: (token: string) => string;
  isEverydayProgram: (program: string) => boolean;
  describeProgram: (program: string) => { name: string; label: string; icon: string };
};

type UiStorage = {
  blockableProgramName: (pattern: string) => string | null;
  readAgentPermissions: (file: unknown, agentId: string) => { mode: string | null; source: "agent" | "site" | null };
};

let ui: UiModule;
let storage: UiStorage;

beforeAll(async () => {
  ui = (await import(/* @vite-ignore */ uiModule)) as UiModule;
  storage = (await import(/* @vite-ignore */ uiStorage)) as UiStorage;
});

// Every program the canon names or draws, plus spellings that exercise the
// name rules (paths, case, a Windows suffix) and programs it does not know.
const PROGRAMS = [
  ...EVERYDAY_PROGRAMS,
  "nodejs",
  "ruby",
  "perl",
  "php",
  "deno",
  "bun",
  "ssh",
  "scp",
  "rsync",
  "docker",
  "podman",
  "kubectl",
  "cargo",
  "brew",
  "apt",
  "apt-get",
  "rm",
  "sudo",
  "xargs",
  "chmod",
  "/usr/bin/Python3.exe",
  "C:\\Tools\\git.exe",
  "~/bin/rsync",
  "some-new-tool",
  "",
];

describe("the runtime permission modes and the UI copy agree", () => {
  it("loads the UI copy (control: the parity check has something to compare)", () => {
    expect(ui.PERMISSION_MODES.length).toBeGreaterThan(0);
    expect(ui.describeProgram("python3").label).toBe("Python");
  });

  it("offers the same modes, in the same order, with the same words", () => {
    expect([...ui.PERMISSION_MODES]).toEqual([...PERMISSION_MODES]);
    expect(ui.PERMISSION_MODE_LABELS).toEqual(PERMISSION_MODE_LABELS);
    expect(ui.PERMISSION_MODE_DESCRIPTIONS).toEqual(PERMISSION_MODE_DESCRIPTIONS);
    expect(ui.NEW_INSTANCE_PERMISSION_MODE).toBe(NEW_INSTANCE_PERMISSION_MODE);
  });

  it("recognises a stored mode the same way", () => {
    for (const value of [...PERMISSION_MODES, "custom", "Most things", "", null, undefined, 3]) {
      expect(ui.isPermissionMode(value), String(value)).toBe(isPermissionMode(value));
    }
  });

  it("lists the same everyday programs, so the tab's count and list are the gate's", () => {
    expect([...ui.EVERYDAY_PROGRAMS]).toEqual([...EVERYDAY_PROGRAMS]);
  });

  it("names, classifies and draws every program the same way", () => {
    expect(ui.DEFAULT_PROGRAM_ICON).toBe(DEFAULT_PROGRAM_ICON);
    for (const program of PROGRAMS) {
      expect(ui.programNameOf(program), program).toBe(programNameOf(program));
      expect(ui.isEverydayProgram(program), program).toBe(isEverydayProgram(program));
      expect(ui.describeProgram(program), program).toEqual(describeProgram(program));
    }
  });
});

// The Permissions tab says which mode an agent runs under and whether it is its
// own or the site default. That is the gate's resolveExecPermissionMode, read
// again in the browser; if the two disagree, the tab shows a mode the agent is
// not under.
describe("the tab reads an agent's mode the way the gate resolves it", () => {
  const files: Array<[string, ExecApprovalsFile]> = [
    ["no modes stored (before the migration)", { version: 1 }],
    ["a site default only", { version: 1, defaults: { mode: "most-things" } }],
    [
      "an agent's own over the site default",
      { version: 1, defaults: { mode: "most-things" }, agents: { nova: { mode: "everything" } } },
    ],
    ["an agent's own with no site default", { version: 1, agents: { nova: { mode: "conservative" } } }],
    [
      "another agent's own",
      { version: 1, defaults: { mode: "everything" }, agents: { helper: { mode: "conservative" } } },
    ],
    [
      "a mode this build does not know",
      { version: 1, defaults: { mode: "learn" }, agents: { nova: { mode: "custom" } } } as unknown as ExecApprovalsFile,
    ],
  ];

  it.each(files)("%s", (_name, file) => {
    for (const agentId of ["nova", "helper", "main"]) {
      const gate = resolveExecPermissionMode(file, agentId);
      const tab = storage.readAgentPermissions(file, agentId);
      expect({ mode: tab.mode, source: tab.source }, agentId).toEqual(
        gate ? { mode: gate.mode, source: gate.source } : { mode: null, source: null },
      );
    }
  });
});

// A block is stored by the bare program name, and one naming no single program
// is dropped (rollback safety: an older image reads a path or `*` as an
// allow). The tab writes blocks the same way and refuses what the runtime would
// drop, so what the operator sees after saving is what they chose.
describe("the tab stores a block the way the runtime keeps it", () => {
  it.each([
    "rsync",
    "/usr/bin/rsync",
    "~/bin/rsync",
    "C:\\Tools\\Git.exe",
    "*",
    "/opt/tools/*",
    "py?",
    "{a,b}",
    "[ab]",
  ])("%s", (pattern) => {
    const kept = normalizeExecApprovals({
      version: 1,
      agents: { nova: { allowlist: [{ pattern, blocked: true }] } },
    }).agents?.nova?.allowlist?.[0]?.pattern;
    expect(storage.blockableProgramName(pattern)).toBe(kept ?? null);
  });
});
