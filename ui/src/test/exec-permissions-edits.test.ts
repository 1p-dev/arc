import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import {
  addProgram,
  applyApprovalsEdit,
  blockableProgramName,
  clearBlockedPrograms,
  composeEdits,
  readAgentPermissions,
  removeProgram,
  setAgentMode,
  setExecApprovals,
  setProgramBlocked,
  setSiteMode,
  type ExecApprovalsFile,
} from "@/gateway/execPermissions";

// The Permissions tab changes exec-approvals.json only through these pure
// edits, sent whole through exec.approvals.set with the hash they were made
// against. They must leave everything they do not own exactly as it was: the
// gate's own settings, other agents, the socket, and each entry's history.

const FILE: ExecApprovalsFile = {
  version: 1,
  socket: { path: "/state/exec-approvals.sock" },
  defaults: { security: "allowlist", ask: "on-miss", mode: "most-things" },
  agents: {
    "*": { allowlist: [{ pattern: "/usr/bin/jq" }] },
    nova: {
      ask: "on-miss",
      allowlist: [
        { id: "py", pattern: "/usr/bin/python3", lastUsedAt: 5, lastResolvedPath: "/usr/bin/python3" },
        { pattern: "rsync", blocked: true },
      ],
    },
    helper: { mode: "conservative" },
  },
};

const frozen = () => structuredClone(FILE);

describe("edits", () => {
  it("never change the file they are given", () => {
    const file = frozen();
    const before = structuredClone(file);
    composeEdits(
      setSiteMode("everything"),
      setAgentMode("nova", "conservative"),
      addProgram("nova", "scp", true),
      setProgramBlocked("nova", "py", true),
      removeProgram("nova", "rsync"),
      clearBlockedPrograms("nova"),
    )(file);
    expect(file).toEqual(before);
  });

  it("set the site default and keep the gate's other defaults", () => {
    expect(setSiteMode("everything")(frozen()).defaults).toEqual({ security: "allowlist", ask: "on-miss", mode: "everything" });
  });

  it("give an agent its own mode and take it away again, leaving its list alone", () => {
    const own = setAgentMode("nova", "everything")(frozen());
    expect(own.agents?.nova?.mode).toBe("everything");
    expect(own.agents?.nova?.allowlist).toEqual(FILE.agents?.nova?.allowlist);
    const back = setAgentMode("nova", null)(own);
    expect(back.agents?.nova).toEqual(FILE.agents?.nova);
    expect(setAgentMode("helper", null)(frozen()).agents?.helper).toBeUndefined();
    expect(back.agents?.["*"]).toEqual(FILE.agents?.["*"]);
  });

  it("add a program by name, and change an existing one instead of listing it twice", () => {
    const added = addProgram("fresh", "  scp ", true)(frozen());
    expect(added.agents?.fresh).toEqual({ allowlist: [{ pattern: "scp", blocked: true }] });
    const unblocked = addProgram("nova", "rsync", false)(frozen());
    expect(unblocked.agents?.nova?.allowlist).toEqual([FILE.agents?.nova?.allowlist?.[0], { pattern: "rsync" }]);
  });

  it("block by the entry's id, stored as the bare program name with its history kept", () => {
    const blocked = setProgramBlocked("nova", "py", true)(frozen());
    expect(blocked.agents?.nova?.allowlist?.[0]).toEqual({
      ...FILE.agents?.nova?.allowlist?.[0],
      pattern: "python3",
      blocked: true,
    });
    const allowed = setProgramBlocked("nova", "py", false)(blocked);
    expect(allowed.agents?.nova?.allowlist?.[0]).toEqual({ ...FILE.agents?.nova?.allowlist?.[0], pattern: "python3" });
  });

  it("drop every other entry for a program when it is blocked", () => {
    const file: ExecApprovalsFile = {
      version: 1,
      agents: { nova: { allowlist: [{ pattern: "/usr/bin/rsync" }, { pattern: "git" }, { pattern: "rsync" }] } },
    };
    expect(addProgram("nova", "rsync", true)(file).agents?.nova?.allowlist).toEqual([{ pattern: "git" }, { pattern: "rsync", blocked: true }]);
    expect(setProgramBlocked("nova", "/usr/bin/rsync", true)(file).agents?.nova?.allowlist).toEqual([
      { pattern: "rsync", blocked: true },
      { pattern: "git" },
    ]);
  });

  it("block by name only, and never a pattern that names no single program", () => {
    expect(addProgram("nova", "/usr/local/bin/scp", true)(frozen()).agents?.nova?.allowlist?.at(-1)).toEqual({ pattern: "scp", blocked: true });
    for (const pattern of ["*", "/opt/tools/*", "py?", "{a,b}", "   "]) {
      expect(blockableProgramName(pattern), pattern).toBeNull();
      expect(addProgram("nova", pattern, true)(FILE), pattern).toBe(FILE);
    }
    const legacy: ExecApprovalsFile = { version: 1, agents: { nova: { allowlist: [{ pattern: "/opt/tools/*" }] } } };
    expect(setProgramBlocked("nova", "/opt/tools/*", true)(legacy)).toEqual(legacy);
  });

  it("remove one entry, and drop the list when it empties", () => {
    const once = removeProgram("nova", "rsync")(frozen());
    expect(once.agents?.nova?.allowlist).toEqual([FILE.agents?.nova?.allowlist?.[0]]);
    const twice = removeProgram("nova", "py")(once);
    expect(twice.agents?.nova).toEqual({ ask: "on-miss" });
  });

  it("clear only the blocked programs when a preset is chosen again", () => {
    expect(clearBlockedPrograms("nova")(frozen()).agents?.nova?.allowlist).toEqual([FILE.agents?.nova?.allowlist?.[0]]);
  });
});

describe("readAgentPermissions", () => {
  it("reads the agent's mode, its programs and who else has a setting of their own", () => {
    const view = readAgentPermissions(frozen(), "nova");
    expect(view.siteMode).toBe("most-things");
    expect(view.ownMode).toBeNull();
    expect(view.mode).toBe("most-things");
    expect(view.source).toBe("site");
    expect(view.programs).toEqual([
      { key: "py", pattern: "/usr/bin/python3", name: "python3", path: "/usr/bin/python3", icon: "FileCode2", blocked: false, blockable: true },
      { key: "rsync", pattern: "rsync", name: "rsync", path: null, icon: "Globe", blocked: true, blockable: true },
    ]);
    expect(view.blockedCount).toBe(1);
    expect(view.agentsWithOwnMode).toEqual([{ agentId: "helper", mode: "conservative" }]);
  });

  it("ignores a mode it does not know, as the runtime does", () => {
    const file = { ...frozen(), defaults: { mode: "learn" } } as unknown as ExecApprovalsFile;
    expect(readAgentPermissions(file, "helper")).toMatchObject({ siteMode: null, ownMode: "conservative", mode: "conservative", source: "agent" });
    expect(readAgentPermissions({ version: 1 }, "nova")).toMatchObject({ siteMode: null, ownMode: null, mode: null, source: null, programs: [] });
  });
});

describe("saving", () => {
  const STALE = "exec approvals changed since last load; re-run exec.approvals.get and retry";
  const ok = (hash: string, file: unknown) => ({ ok: true, payload: { path: "/p", exists: true, hash, file } });

  it("sends the whole file with the hash it was read at", async () => {
    const request = vi.fn(async () => ok("h2", FILE));
    await setExecApprovals({ request } as unknown as GatewayClient, FILE, "h1");
    expect(request).toHaveBeenCalledWith("exec.approvals.set", { file: FILE, baseHash: "h1" });
  });

  it("replays the edit once on a fresh read when the file changed, and reports a second refusal", async () => {
    const fresh = { ...frozen(), agents: { ...frozen().agents, nova: { allowlist: [{ pattern: "git" }] } } };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { message: STALE } })
      .mockResolvedValueOnce(ok("h3", fresh))
      .mockImplementationOnce(async (_method: string, params: { file: ExecApprovalsFile }) => ok("h4", params.file));
    const gateway = { request } as unknown as GatewayClient;
    const saved = await applyApprovalsEdit(gateway, { path: "/p", exists: true, hash: "h1", file: frozen() }, addProgram("nova", "scp", true));
    expect(request.mock.calls.map(([method, params]) => [method, (params as { baseHash?: string }).baseHash])).toEqual([
      ["exec.approvals.set", "h1"],
      ["exec.approvals.get", undefined],
      ["exec.approvals.set", "h3"],
    ]);
    expect(saved.file.agents?.nova?.allowlist).toEqual([{ pattern: "git" }, { pattern: "scp", blocked: true }]);

    const refusing = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { message: STALE } })
      .mockResolvedValueOnce(ok("h3", fresh))
      .mockResolvedValueOnce({ ok: false, error: { message: STALE } });
    await expect(
      applyApprovalsEdit({ request: refusing } as unknown as GatewayClient, { path: "/p", exists: true, hash: "h1", file: frozen() }, setSiteMode("everything")),
    ).rejects.toThrow(/changed since last load/);
    expect(refusing).toHaveBeenCalledTimes(3);
  });

  it("does not retry a refusal that is not about the hash", async () => {
    const request = vi.fn(async () => ({ ok: false, error: { message: "invalid exec.approvals.set params" } }));
    await expect(
      applyApprovalsEdit({ request } as unknown as GatewayClient, { path: "/p", exists: true, hash: "h1", file: frozen() }, setSiteMode("everything")),
    ).rejects.toThrow(/invalid/);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
