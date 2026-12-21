import { beforeEach, describe, expect, it, vi } from "vitest";
import { VaultAccessDeniedError, type VaultAccessCheckResult } from "../../vault/service.js";
import type { VaultGrant } from "../../vault/types.js";

const requestAccess = vi.fn();
const checkItemAccess =
  vi.fn<(context: unknown, input: { itemId: string; mode: "use" | "read" }) => Promise<VaultAccessCheckResult>>();

vi.mock("../../vault/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/runtime.js")>()),
  getVaultService: async () => ({ requestAccess, checkItemAccess }),
}));

vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  getProject: (projectId: string) => ({ id: projectId, name: "Player One" }),
}));

const { createOcVaultTool } = await import("./oc-vault-tool.js");

/**
 * An `access_request` answers held or granted for the action it asks: a `read` request is judged by the asker's own
 * read, a `use` request by its own use. The service is mocked; no grant, block or lending path is exercised here.
 */
function grant(actions: VaultGrant["actions"]): VaultGrant {
  return {
    id: "grant-allow",
    itemId: "item-1",
    principalType: "agent",
    principalId: "worker-a",
    projectId: "project-a",
    effect: "allow",
    actions,
    createdAt: 0,
    createdBy: { principalType: "operator" },
  };
}

function tool() {
  const created = createOcVaultTool(
    {
      agentId: "worker-a",
      sessionKey: "agent:worker-a:chat-1",
      projectId: "project-a",
      config: { agents: { list: [{ id: "worker-a" }] } },
    } as never,
    { notifyOperator: vi.fn(), resolveProjectId: (value) => value },
  );
  if (!created) {
    throw new Error("expected oc_vault");
  }
  return created;
}

type Answer = { ok: boolean; status: string; message?: string; grant?: { id: string } };

async function call(params: Record<string, unknown>): Promise<Answer> {
  const result = await tool().execute("call-1", params);
  return JSON.parse((result.content[0] as { text: string }).text) as Answer;
}

const ref = { source: "vault", provider: "player-one", id: "item-1" };
const item = { id: "item-1" } as VaultAccessCheckResult["item"];

/** The asker's own access per mode, as the service would answer it. */
function ownAccess(byMode: { use: boolean | "hidden"; read: boolean | "hidden" }) {
  checkItemAccess.mockImplementation(async (_context, input) => {
    const answer = byMode[input.mode];
    if (answer === "hidden") {
      throw new VaultAccessDeniedError("not_visible");
    }
    return { item, allowed: answer };
  });
}

function askedModes(): string[] {
  return checkItemAccess.mock.calls.map(([, input]) => input.mode);
}

beforeEach(() => {
  requestAccess.mockReset();
  checkItemAccess.mockReset();
});

describe("oc_vault access_request answers for the action it asks", () => {
  it("a read request with read allowed and use blocked answers already_granted, judged by read", async () => {
    requestAccess.mockResolvedValue({ status: "already-granted", grant: grant(["discover", "read", "use"]) });
    ownAccess({ use: false, read: true });
    const body = await call({ action: "access_request", ref, access: "read", reason: "read the note" });
    expect(body).toMatchObject({ ok: true, status: "already_granted" });
    expect(askedModes()).toEqual(["read"]);
  });

  it("a read-only grant under a full block answers read_held, not already_granted", async () => {
    requestAccess.mockResolvedValue({ status: "already-granted", grant: grant(["discover", "read"]) });
    ownAccess({ use: "hidden", read: "hidden" });
    const body = await call({ action: "access_request", ref, access: "read", reason: "read the note" });
    expect(body).toMatchObject({ ok: false, status: "read_held", grant: { id: "grant-allow" } });
    expect(body.message).toContain("holds reading it");
    expect(askedModes()).toEqual(["read"]);
  });

  it("a read request with the item visible but read refused answers read_held", async () => {
    requestAccess.mockResolvedValue({ status: "already-granted", grant: grant(["discover", "read"]) });
    ownAccess({ use: true, read: false });
    const body = await call({ action: "access_request", ref, access: "read", reason: "read the note" });
    expect(body).toMatchObject({ ok: false, status: "read_held" });
  });

  it("a use request is still judged by use: use_held when use is refused though read is allowed", async () => {
    requestAccess.mockResolvedValue({ status: "already-granted", grant: grant(["discover", "read", "use"]) });
    ownAccess({ use: false, read: true });
    const body = await call({ action: "access_request", ref, access: "use", reason: "deploy" });
    expect(body).toMatchObject({ ok: false, status: "use_held" });
    expect(askedModes()).toEqual(["use"]);
  });

  it("a use request with use allowed answers already_granted", async () => {
    requestAccess.mockResolvedValue({ status: "already-granted", grant: grant(["discover", "use"]) });
    ownAccess({ use: true, read: false });
    const body = await call({ action: "access_request", ref, access: "use", reason: "deploy" });
    expect(body).toMatchObject({ ok: true, status: "already_granted" });
    expect(askedModes()).toEqual(["use"]);
  });

  it("the request sent to the service is unchanged: a read request still asks for discover and read", async () => {
    requestAccess.mockResolvedValue({ status: "already-granted", grant: grant(["discover", "read"]) });
    ownAccess({ use: false, read: true });
    await call({ action: "access_request", ref, access: "read", reason: "read the note" });
    expect(requestAccess).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ itemId: "item-1", effect: "allow", actions: ["discover", "read"] }),
    );
  });
});
