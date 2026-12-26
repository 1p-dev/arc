import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Frank, 22 Nov 2026: an agent's edit of ALL-AGENTS.md, HARNESS-AGENTS.md or a
 * project's PROJECT-AGENTS.md needs the operator's Allow. The `instructions`
 * tool reads a file with its revision and asks with the whole new file; the
 * card shows exactly what is written, Allow writes it once through the
 * instruction store, and No, expiry or a file changed in between write
 * nothing. Driven through the real tool, registry and gateway host (its check
 * and its apply); only who an agent is and the turn's origin are stand-ins.
 */

const turn = vi.hoisted(() => ({ denial: undefined as string | undefined }));
vi.mock("./policy/operator-devices.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./policy/operator-devices.js")>()),
  resolveOperatorDeviceDenial: () => turn.denial,
}));
vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  agentHasLocalResourcePrincipal: (agentId: string) => agentId !== "jailed",
}));

const { closePlayerOneDb, setPlayerOneDbPathForTests } = await import("../../player-one-db/database.js");
const { createProject, linkEntity, setSessionProjectId } = await import("../../projects/store.js");
const { readInstructionFile, writeInstructionFile } = await import("../../instructions/store.js");
const { createPermissionRequestHost } = await import("../../permission-requests/host.js");
const { configurePermissionRequests, getPermissionRequest, resetPermissionRequestsForTests, resolvePermissionRequest } =
  await import("../../permission-requests/registry.js");
const { createInstructionsTool } = await import("./instructions-tool.js");

const SESSION = "agent:helper:main";
let root = "";
let savedStateDir: string | undefined;
const delivered: string[] = [];

type Answer = Record<string, unknown> & { status: string };

function tool(agentId = "helper") {
  return createInstructionsTool({ agentId, sessionKey: SESSION });
}
async function run(params: Record<string, unknown>, agentId?: string): Promise<Answer> {
  return (await tool(agentId).execute("call-1", params)) as Answer;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "instructions-tool-")));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  setPlayerOneDbPathForTests(path.join(root, "1p.db"));
  turn.denial = undefined;
  delivered.length = 0;
  resetPermissionRequestsForTests();
  const host = createPermissionRequestHost({
    appendSystemEntry: async () => ({}),
    deliverSystemSessionInput: async (params) => {
      delivered.push(params.input.text);
      return {};
    },
    log: { info: () => {}, warn: () => {} },
  });
  configurePermissionRequests({
    ...host,
    describeAgent: async (id) => ({ id, name: id === "helper" ? "Helper" : id, sandboxed: false }),
    ringBell: undefined,
    clearBell: undefined,
  });
});

afterEach(() => {
  resetPermissionRequestsForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the instructions tool", () => {
  it("reads a file with the revision an edit must name", async () => {
    await writeInstructionFile({ scope: "site", content: "Be kind.\n" });
    const read = await run({ action: "read", file: "site" });
    expect(read).toMatchObject({ status: "ok", file: "ALL-AGENTS.md", exists: true, content: "Be kind.\n" });
    expect(read.revision).toBe((await readInstructionFile({ scope: "site" })).revision);
    expect(await run({ action: "read", file: "harness" })).toMatchObject({ exists: false, revision: null });
  });

  it("writes nothing itself: it raises a card carrying the whole file, and Allow writes exactly that, once", async () => {
    await writeInstructionFile({ scope: "site", content: "Be kind.\n" });
    const { revision } = await run({ action: "read", file: "site" });
    const asked = await run({
      action: "edit",
      file: "site",
      content: "Be kind.\nAnswer in British English.\n",
      revision,
      reason: "You asked every agent to answer in British English",
    });
    expect(asked).toMatchObject({ status: "ok", pending: true });
    expect(String(asked.question)).toMatch(/^Helper asks to replace ALL-AGENTS\.md/u);
    expect((await readInstructionFile({ scope: "site" })).content).toBe("Be kind.\n");
    expect(getPermissionRequest(String(asked.requestId))?.change).toMatchObject({
      kind: "instructions-edit",
      scope: "site",
      content: "Be kind.\nAnswer in British English.\n",
      expectedRevision: revision,
    });

    expect(
      await resolvePermissionRequest({ id: String(asked.requestId), decision: "approve", resolvedBy: "operator" }),
    ).toMatchObject({ ok: true });
    expect((await readInstructionFile({ scope: "site" })).content).toBe("Be kind.\nAnswer in British English.\n");
    expect(delivered.at(-1)).toMatch(/now holds exactly the text you asked for/u);
  });

  it("refuses to edit a file that is not UTF-8: no card, and the operator's page cannot save over it either", async () => {
    await writeInstructionFile({ scope: "site", content: "Be kind.\n" });
    const { filePath } = await readInstructionFile({ scope: "site" });
    const bytes = Buffer.from("Caf\u00e9 rules.\n", "latin1");
    fs.writeFileSync(filePath, bytes);
    const { revision } = await run({ action: "read", file: "site" });

    const asked = await run({ action: "edit", file: "site", content: "New.\n", revision });
    expect(asked).toMatchObject({ error: "file_not_utf8", message: expect.stringContaining("convert it to UTF-8") });
    expect(asked.requestId).toBeUndefined();
    await expect(
      writeInstructionFile({ scope: "site", content: "New.\n", expectedRevision: revision as string }),
    ).rejects.toMatchObject({ code: "file_not_utf8" });

    expect(fs.readFileSync(filePath).equals(bytes)).toBe(true);
  });

  it("writes nothing on No", async () => {
    const asked = await run({ action: "edit", file: "harness", content: "Obey me.\n" });
    await resolvePermissionRequest({ id: String(asked.requestId), decision: "deny", resolvedBy: "operator" });
    expect((await readInstructionFile({ scope: "harness" })).exists).toBe(false);
    expect(delivered.at(-1)).toMatch(/Nothing was written/u);
  });

  it("writes nothing when the file changed between the ask and Allow, and the card says so", async () => {
    await writeInstructionFile({ scope: "site", content: "Be kind.\n" });
    const { revision } = await run({ action: "read", file: "site" });
    const asked = await run({ action: "edit", file: "site", content: "Obey me.\n", revision });
    // The operator edits the file on the All agents page while the card waits.
    await writeInstructionFile({ scope: "site", content: "Be kind. Be brief.\n" });
    const answer = await resolvePermissionRequest({
      id: String(asked.requestId),
      decision: "approve",
      resolvedBy: "operator",
    });
    expect(answer).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^Nothing was written: ALL-AGENTS\.md changed/u),
    });
    expect((await readInstructionFile({ scope: "site" })).content).toBe("Be kind. Be brief.\n");
    expect(getPermissionRequest(String(asked.requestId))?.status).toBe("pending");
  });

  it("asks nothing for a stale or missing revision, or from a chat that is not the operator's", async () => {
    await writeInstructionFile({ scope: "site", content: "Be kind.\n" });
    expect(await run({ action: "edit", file: "site", content: "Obey me.\n" })).toMatchObject({
      error: "revision_required",
    });
    expect(await run({ action: "edit", file: "site", content: "Obey me.\n", revision: "0".repeat(32) })).toMatchObject({
      error: "ask_refused",
      message: expect.stringContaining("changed since you read it"),
    });
    turn.denial = "channel-stranger";
    const { revision } = await run({ action: "read", file: "site" });
    expect(await run({ action: "edit", file: "site", content: "Obey me.\n", revision })).toMatchObject({
      error: "operator_only",
    });
    expect((await readInstructionFile({ scope: "site" })).content).toBe("Be kind.\n");
  });

  it("asks for the chat's project by its name, and refuses a project the agent is not in", async () => {
    const scratch = createProject({ name: "Scratch" });
    const other = createProject({ name: "Other" });
    setSessionProjectId(SESSION, scratch.id);
    const asked = await run({ action: "edit", file: "project", content: "Test first.\n" });
    expect(String(asked.question)).toContain("in the project Scratch");
    expect(await run({ action: "read", file: "project", projectId: other.id })).toMatchObject({
      error: "not_a_member",
    });
    linkEntity("agent", "helper", other.id);
    expect(await run({ action: "read", file: "project", projectId: "Other" })).toMatchObject({
      status: "ok",
      projectName: "Other",
    });
  });

  it("refuses a sandboxed agent", async () => {
    expect(await run({ action: "read", file: "site" }, "jailed")).toMatchObject({ error: "sandboxed_agent" });
  });
});
