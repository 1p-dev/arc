import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const configSnapshot = {
  hash: "hash-1",
  raw: '{ channels: { whatsapp: { enabled: true } }, unrelated: "raw-sentinel" }',
  parsed: {
    channels: { whatsapp: { enabled: true } },
    unrelated: "parsed-sentinel",
  },
  resolved: {
    channels: { whatsapp: { enabled: true } },
    unrelated: "resolved-sentinel",
  },
  config: {
    channels: { whatsapp: { enabled: true } },
    unrelated: "config-sentinel",
  },
};

const callGatewayTool = vi.fn(async () => configSnapshot);

let tool: ReturnType<(typeof import("./gateway-tool.js"))["createGatewayTool"]>;

beforeAll(async () => {
  vi.resetModules();
  vi.doMock("./gateway.js", () => ({
    callGatewayTool,
    readGatewayCallOptions: vi.fn(() => ({})),
  }));
  const { createGatewayTool } = await import("./gateway-tool.js");
  tool = createGatewayTool({ config: { commands: { restart: true } } });
});

afterAll(() => {
  vi.doUnmock("./gateway.js");
  vi.resetModules();
});

describe("gateway config.get path", () => {
  it("returns only the requested subtree", async () => {
    const result = await tool.execute("call1", {
      action: "config.get",
      path: "channels.whatsapp",
    });

    expect(callGatewayTool).toHaveBeenCalledWith("config.get", expect.any(Object), {});
    expect(result.details).toEqual({
      ok: true,
      result: {
        path: "channels.whatsapp",
        value: { enabled: true },
        hash: "hash-1",
      },
    });
    const text = result.content.find((block) => block.type === "text")?.text ?? "";
    expect(text).not.toContain("raw-sentinel");
    expect(text).not.toContain("parsed-sentinel");
    expect(text).not.toContain("resolved-sentinel");
    expect(text).not.toContain("config-sentinel");
  });

  it("rejects a path that does not exist", async () => {
    await expect(
      tool.execute("call2", {
        action: "config.get",
        path: "channels.signal",
      }),
    ).rejects.toThrow("Config path not found: channels.signal");
  });
});

describe("gateway delivery.unpin", () => {
  it("asks the runtime to unlink the named chat", async () => {
    callGatewayTool.mockClear();

    await tool.execute("call3", {
      action: "delivery.unpin",
      chat: "agent:main:main",
      acknowledged_skills_loaded: true,
    });

    expect(callGatewayTool).toHaveBeenCalledWith("config.delivery.unpin", expect.any(Object), {
      sessionKey: "agent:main:main",
      acknowledged_skills_loaded: true,
    });
  });

  it("passes a missing skills acknowledgement on as false, for the runtime to refuse", async () => {
    callGatewayTool.mockClear();

    await tool.execute("call5", { action: "delivery.unpin", chat: "agent:main:main" });

    expect(callGatewayTool).toHaveBeenCalledWith("config.delivery.unpin", expect.any(Object), {
      sessionKey: "agent:main:main",
      acknowledged_skills_loaded: false,
    });
  });

  it("needs the chat to unlink", async () => {
    await expect(tool.execute("call4", { action: "delivery.unpin" })).rejects.toThrow(/chat/);
  });
});
