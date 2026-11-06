/**
 * Where a permission mode is stored (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 7): `exec-approvals.json`, the site
 * default under `defaults.mode` and an agent's own under `agents.<id>.mode`.
 * No stored mode means the instance has not been through the migration, and
 * nothing about the gate changes.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateExecApprovalsSetParams } from "../gateway/protocol/index.js";
import {
  loadExecApprovals,
  normalizeExecApprovals,
  resolveExecApprovalsFromFile,
  resolveExecPermissionMode,
  saveExecApprovals,
  type ExecApprovalsFile,
} from "./exec-approvals.js";

const file = (value: unknown) => value as ExecApprovalsFile;

describe("storing a permission mode", () => {
  it("keeps the site default and an agent's own mode, and drops a mode it does not know", () => {
    const normalized = normalizeExecApprovals(
      file({
        version: 1,
        defaults: { mode: "most-things" },
        agents: { main: { mode: "everything" }, nova: { mode: "yolo" }, helper: {} },
      }),
    );

    expect(normalized.defaults?.mode).toBe("most-things");
    expect(normalized.agents?.main?.mode).toBe("everything");
    expect(normalized.agents?.nova?.mode).toBeUndefined();
  });

  it("keeps a blocked program on the list, by its name", () => {
    const normalized = normalizeExecApprovals(
      file({ version: 1, agents: { main: { allowlist: [{ id: "a", pattern: "/usr/bin/rsync", blocked: true }] } } }),
    );

    expect(normalized.agents?.main?.allowlist?.[0]).toMatchObject({ id: "a", pattern: "rsync", blocked: true });
  });

  it("drops a blocked entry that names no one program", () => {
    const normalized = normalizeExecApprovals(
      file({
        version: 1,
        agents: {
          main: {
            allowlist: [
              { id: "all", pattern: "*", blocked: true },
              { id: "glob", pattern: "/usr/bin/py*", blocked: true },
              { id: "kept", pattern: "/usr/bin/git" },
            ],
          },
        },
      }),
    );

    expect(normalized.agents?.main?.allowlist?.map((entry) => entry.id)).toEqual(["kept"]);
  });
});

describe("rolling back to an image from before modes", () => {
  // An older image rebuilds `defaults` from the fields it knows, so its next
  // write drops the site default, and after the upgrade again the migration's
  // marker stops a re-stamp. It keeps agents and their entries as they are,
  // and does not know `blocked`.

  /** What the pre-modes normaliser (a4cbc34c7) keeps of a file. */
  function rewrittenByAnOlderImage(stamped: ExecApprovalsFile): ExecApprovalsFile {
    return {
      version: 1,
      socket: stamped.socket,
      defaults: {
        security: stamped.defaults?.security,
        ask: stamped.defaults?.ask,
        askFallback: stamped.defaults?.askFallback,
        autoAllowSkills: stamped.defaults?.autoAllowSkills,
      },
      agents: stamped.agents,
    };
  }

  it("leaves an agent without its own mode on the gate it had before modes", () => {
    const stamped = normalizeExecApprovals(
      file({ version: 1, defaults: { mode: "everything" }, agents: { main: { allowlist: [{ pattern: "python3" }] } } }),
    );

    const rolledBack = normalizeExecApprovals(rewrittenByAnOlderImage(stamped));

    expect(resolveExecPermissionMode(rolledBack, "main")).toBeNull();
    expect(resolveExecApprovalsFromFile({ file: rolledBack, agentId: "main" }).permission).toBeNull();
  });

  it("never leaves a blocked program where an older image would read it as allowed", () => {
    // The older matcher skips an entry without a path, so a block stored by
    // name is inert there: the program asks again rather than running.
    const stamped = normalizeExecApprovals(
      file({ version: 1, agents: { main: { allowlist: [{ pattern: "/usr/bin/rsync", blocked: true }] } } }),
    );

    const entry = rewrittenByAnOlderImage(stamped).agents?.main?.allowlist?.[0];

    expect(entry?.pattern).toBe("rsync");
    expect(entry?.pattern).not.toMatch(/[/\\~*?[]/u);
  });
});

describe("resolveExecPermissionMode", () => {
  const stored = file({
    version: 1,
    defaults: { mode: "most-things" },
    agents: { nova: { mode: "conservative" }, helper: {} },
  });

  it("takes an agent's own mode first", () => {
    expect(resolveExecPermissionMode(stored, "nova")).toEqual({ mode: "conservative", source: "agent" });
  });

  it("falls back to the site default", () => {
    expect(resolveExecPermissionMode(stored, "helper")).toEqual({ mode: "most-things", source: "site" });
    expect(resolveExecPermissionMode(stored, "never-configured")).toEqual({ mode: "most-things", source: "site" });
  });

  it("answers null before the migration has stamped a mode", () => {
    expect(resolveExecPermissionMode(file({ version: 1, agents: { main: {} } }), "main")).toBeNull();
    expect(resolveExecPermissionMode(file({ version: 1, defaults: { mode: "yolo" } }), "main")).toBeNull();
  });

  it("rides the resolved approvals, so the gate reads it in one place", () => {
    expect(resolveExecApprovalsFromFile({ file: stored, agentId: "nova" }).permission).toEqual({
      mode: "conservative",
      source: "agent",
    });
    expect(resolveExecApprovalsFromFile({ file: file({ version: 1 }), agentId: "nova" }).permission).toBeNull();
  });
});

describe("the approvals file on disk", () => {
  let previousHome: string | undefined;

  beforeEach(() => {
    previousHome = process.env.HOME;
    process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-permission-mode-"));
  });

  afterEach(() => {
    process.env.HOME = previousHome;
  });

  it("round-trips the modes through save and load", () => {
    saveExecApprovals(
      file({ version: 1, defaults: { mode: "everything" }, agents: { nova: { mode: "most-things" } } }),
    );

    const loaded = loadExecApprovals();
    expect(loaded.defaults?.mode).toBe("everything");
    expect(loaded.agents?.nova?.mode).toBe("most-things");
  });
});

describe("the exec.approvals.set RPC", () => {
  it("accepts a mode and a blocked program, and refuses a mode it does not know", () => {
    expect(
      validateExecApprovalsSetParams({
        file: {
          version: 1,
          defaults: { mode: "most-things" },
          agents: { nova: { mode: "everything", allowlist: [{ pattern: "/usr/bin/rsync", blocked: true }] } },
        },
      }),
    ).toBe(true);
    expect(validateExecApprovalsSetParams({ file: { version: 1, defaults: { mode: "yolo" } } })).toBe(false);
  });
});
