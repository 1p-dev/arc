import { beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logging/subsystem.js")>()),
  createSubsystemLogger: () => log,
}));

const { NodeRegistry } = await import("./node-registry.js");

function connected() {
  const registry = new NodeRegistry();
  const sent: string[] = [];
  registry.register(
    {
      socket: { send: (frame: string) => sent.push(frame) },
      connId: "conn-1",
      connect: { role: "node", device: { id: "pc" }, client: { id: "node-host" } },
    } as never,
    {},
  );
  const lastId = () => (JSON.parse(sent.at(-1) ?? "") as { payload: { id: string } }).payload.id;
  return { registry, lastId };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the log of calls to a computer", () => {
  it("names a call when it goes out and when it ends, by one id, without its parameters", async () => {
    const { registry, lastId } = connected();
    const params = { command: "cat private-notes", sessionKey: "agent:main:chat" };
    const call = registry.invoke({ nodeId: "pc", command: "shell.run", params });
    const id = lastId();
    registry.handleInvokeResult({ id, nodeId: "pc", ok: true, payload: { stdout: "private-notes" } });
    await call;

    const lines = log.info.mock.calls.map(([line]) => String(line));
    const facts = `id=${id} node=pc conn=conn-1 command=shell.run chat=agent:main:chat`;
    expect(lines).toEqual([
      `evt=node-call-sent ${facts}`,
      expect.stringMatching(new RegExp(`^evt=node-call-ended ${facts} outcome=ok ms=\\d+$`)),
    ]);
    expect(lines.join("\n")).not.toContain("private-notes");
  });

  it("keeps a process stream's calls out of the ordinary log unless one fails", async () => {
    const { registry, lastId } = connected();
    const good = registry.invoke({ nodeId: "pc", command: "process.stream.write", params: {} });
    registry.handleInvokeResult({ id: lastId(), nodeId: "pc", ok: true });
    await good;
    expect(log.info).not.toHaveBeenCalled();

    const failed = registry.invoke({ nodeId: "pc", command: "process.stream.write", params: {} });
    registry.handleInvokeResult({ id: lastId(), nodeId: "pc", ok: false, error: { code: "SIDEKICK_NO_STREAM" } });
    await failed;
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining("outcome=SIDEKICK_NO_STREAM"));
  });
});
