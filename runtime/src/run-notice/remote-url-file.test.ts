import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasRemoteRunNoticeSink,
  registerRemoteRunNoticeSink,
  remoteRunNoticeKeyName,
  removeRemoteRunNoticeUrlFile,
  resetRemoteRunNoticeSinksForTests,
  sweepRemoteRunNoticeUrlFiles,
  writeRemoteRunNoticeUrlFile,
  type RemoteRunNoticeSink,
} from "./remote-url-file.js";
import { removeRunNoticeUrlFile, sweepRunNoticeUrlFiles } from "./url-file.js";

const URL_A = "https://arc.example.com/webhooks/rn_RemoteFixtureAAAAAAAAA"; // secret-scan-ok: synthetic fixture
const URL_B = "https://arc.example.com/webhooks/rn_RemoteFixtureBBBBBBBBB"; // secret-scan-ok: synthetic fixture

function fakeSink() {
  const files = new Map<string, string>();
  const rawBuffers: Uint8Array[] = [];
  const sink: RemoteRunNoticeSink = {
    putFile: vi.fn(async (name, data) => {
      rawBuffers.push(data);
      files.set(name, Buffer.from(data).toString("utf8"));
      return `/home/sam/.sidekick/keys/tok/${name}`;
    }),
    removeFile: vi.fn(async (name) => files.delete(name)),
  };
  return { files, rawBuffers, sink };
}

afterEach(() => {
  resetRemoteRunNoticeSinksForTests();
});

describe("remote run-notice URL files on paired computers", () => {
  it("writes the URL with a trailing newline, zeroes the buffer after send, and returns the paired path", async () => {
    const { files, rawBuffers, sink } = fakeSink();
    registerRemoteRunNoticeSink("agent:coder:acp:1", sink);
    expect(hasRemoteRunNoticeSink("AGENT:CODER:ACP:1")).toBe(true);

    const filePath = await writeRemoteRunNoticeUrlFile("agent:coder:acp:1", "whk_abc123", URL_A);
    expect(filePath).toBe("/home/sam/.sidekick/keys/tok/rn_whk_abc123.url");
    expect(files.get("rn_whk_abc123.url")).toBe(`${URL_A}\n`);
    expect(rawBuffers).toHaveLength(1);
    expect(rawBuffers[0].every((b) => b === 0)).toBe(true);
  });

  it("removes the remote file when removed directly or through removeRunNoticeUrlFile", async () => {
    const { files, sink } = fakeSink();
    registerRemoteRunNoticeSink("agent:coder:acp:1", sink);
    await writeRemoteRunNoticeUrlFile("agent:coder:acp:1", "whk_one1", URL_A);
    await writeRemoteRunNoticeUrlFile("agent:coder:acp:1", "whk_two2", URL_B);
    expect(files.size).toBe(2);

    expect(await removeRemoteRunNoticeUrlFile("whk_one1")).toBe(true);
    expect(files.has("rn_whk_one1.url")).toBe(false);
    expect(files.has("rn_whk_two2.url")).toBe(true);

    // removeRunNoticeUrlFile triggers best-effort remote cleanup even when no local gateway file exists.
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "rn-empty-"));
    try {
      expect(removeRunNoticeUrlFile("whk_two2", emptyDir)).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(files.size).toBe(0);
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("sweeps inactive remote files via sweepRunNoticeUrlFiles even when the local run-notices folder does not exist", async () => {
    const { files, sink } = fakeSink();
    registerRemoteRunNoticeSink("agent:coder:acp:1", sink);
    await writeRemoteRunNoticeUrlFile("agent:coder:acp:1", "whk_live1", URL_A);
    await writeRemoteRunNoticeUrlFile("agent:coder:acp:1", "whk_dead1", URL_B);

    const missingStateDir = path.join(os.tmpdir(), `rn-missing-${Date.now()}-${Math.random()}`);
    expect(sweepRunNoticeUrlFiles((id) => id === "whk_live1", missingStateDir)).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(files.has("rn_whk_live1.url")).toBe(true);
    expect(files.has("rn_whk_dead1.url")).toBe(false);
  });

  it("keeps tracked remote files when isActive throws during a sweep", async () => {
    const { files, sink } = fakeSink();
    registerRemoteRunNoticeSink("agent:coder:acp:1", sink);
    await writeRemoteRunNoticeUrlFile("agent:coder:acp:1", "whk_live1", URL_A);
    expect(
      sweepRemoteRunNoticeUrlFiles(() => {
        throw new Error("db busy");
      }),
    ).toBe(0);
    expect(files.has("rn_whk_live1.url")).toBe(true);
  });

  it.each(["../escape", "whk_a/b", "notanid", "", "whk_"])("refuses %j as an endpoint id", async (id) => {
    const { sink } = fakeSink();
    registerRemoteRunNoticeSink("agent:coder:acp:1", sink);
    expect(() => remoteRunNoticeKeyName(id)).toThrow();
    await expect(writeRemoteRunNoticeUrlFile("agent:coder:acp:1", id, URL_A)).rejects.toThrow();
    expect(await removeRemoteRunNoticeUrlFile(id)).toBe(false);
  });

  it.each(["", "not a url", "https://a.example/x y", "file:///etc/passwd"])("refuses %j as a URL", async (url) => {
    const { sink } = fakeSink();
    registerRemoteRunNoticeSink("agent:coder:acp:1", sink);
    await expect(writeRemoteRunNoticeUrlFile("agent:coder:acp:1", "whk_abc1", url)).rejects.toThrow();
  });

  it.each(["", "/tmp/bad\npath", "/tmp/bad\0path", "/tmp/bad\rpath"])(
    "refuses a malformed path %j from the companion and cleans up the written key",
    async (badPath) => {
      const removeFile = vi.fn(async () => true);
      const sink: RemoteRunNoticeSink = {
        putFile: vi.fn(async () => badPath),
        removeFile,
      };
      registerRemoteRunNoticeSink("agent:coder:acp:1", sink);
      await expect(writeRemoteRunNoticeUrlFile("agent:coder:acp:1", "whk_bad1", URL_A)).rejects.toThrow(/invalid path/);
      expect(removeFile).toHaveBeenCalledWith("rn_whk_bad1.url");
    },
  );

  it("never throws when removeFile rejects and unregisters tracking cleanly", async () => {
    const sink: RemoteRunNoticeSink = {
      putFile: vi.fn(async (name) => `/k/${name}`),
      removeFile: vi.fn(async () => {
        throw new Error("stream closed");
      }),
    };
    const unregister = registerRemoteRunNoticeSink("agent:coder:acp:1", sink);
    await writeRemoteRunNoticeUrlFile("agent:coder:acp:1", "whk_err1", URL_A);
    expect(await removeRemoteRunNoticeUrlFile("whk_err1")).toBe(false);
    await writeRemoteRunNoticeUrlFile("agent:coder:acp:1", "whk_err2", URL_B);
    unregister();
    expect(hasRemoteRunNoticeSink("agent:coder:acp:1")).toBe(false);
    expect(await removeRemoteRunNoticeUrlFile("whk_err2")).toBe(false);
  });
});
