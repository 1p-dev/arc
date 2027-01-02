import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { harnessSessionSecrets } from "../../acp/harness-client/session-secrets.js";
import type { WebhookEndpoint } from "../../infra/webhook-endpoints.js";
import type { RunNoticeMintDeps } from "../../run-notice/mint.js";
import { writeRunNoticeUrlFile } from "../../run-notice/url-file.js";
import { hasSensitiveMarker, redactSensitiveToolResult } from "../sensitive-tool-result.js";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import { createRunNoticeTool, RUN_NOTICE_TOOL_NAME, type RunNoticeToolDeps } from "./run-notice-tool.js";

/**
 * `run_notice` mints a URL for the run's own session only: no argument names
 * another, a sandboxed session gets none, and the URL never reaches the model:
 * it is written to a private file and the answer, live and saved alike, gives
 * only the file's path.
 */

const SESSION = "agent:arc-coder:acp:82d228ef-a209-420e-b6f4-ab2ba3968b7b";

let stateDir: string;
beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "run-notice-tool-"));
});
afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function deps(over: { id?: string; name?: string } = {}) {
  let n = 0;
  const create = vi.fn((input: Parameters<RunNoticeMintDeps["create"]>[0]) => {
    n += 1;
    return {
      ...(input as object),
      id: over.id ?? (n === 1 ? "whk_1" : `whk_${n}`),
      name: over.name ?? (n === 1 ? "c2VjcmV0" : `c2VjcmV0${n}`),
    } as unknown as WebhookEndpoint;
  });
  const revoke = vi.fn();
  return {
    now: () => 0,
    publicBaseUrl: () => "https://arc.example.com",
    create,
    revoke,
    writeUrlFile: (id: string, url: string) => writeRunNoticeUrlFile(id, url, stateDir),
  } satisfies RunNoticeToolDeps;
}

function text(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content[0].text;
}

function details(result: unknown): Record<string, unknown> {
  return (result as { details: Record<string, unknown> }).details;
}

describe("the run_notice tool", () => {
  it("mints a URL bound to the run's own session, whatever the arguments say", async () => {
    const d = deps();
    const tool = createRunNoticeTool({ sessionKey: SESSION }, d);
    expect(tool.name).toBe(RUN_NOTICE_TOOL_NAME);
    expect(tool.description).toContain("Content-Type: application/json");
    expect(tool.description).not.toContain("scripts/runners/");
    expect(tool.description).not.toContain("run-on.sh");
    expect(tool.description).not.toContain("lock.sh");
    const result = await tool.execute("call", { expires_minutes: 30, sessionKey: "agent:main:main" });
    const file = path.join(stateDir, "run-notices", "whk_1.url");
    // The endpoint's id, not secret, so a journal wait can name the run by it; the path, not the URL.
    expect(details(result)).toMatchObject({ status: "ok", id: "whk_1", path: file });
    expect(details(result)).not.toHaveProperty("url");
    expect(JSON.parse(text(result))).toMatchObject({ id: "whk_1", path: file });
    expect(fs.readFileSync(file, "utf8")).toBe("https://arc.example.com/webhooks/c2VjcmV0\n");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(d.create).toHaveBeenCalledWith(
      expect.objectContaining({ target: { sessionKey: SESSION }, owner: "arc-coder", expiresAt: 30 * 60_000 }),
    );
  });

  it("takes no argument but its expiry", () => {
    const tool = createRunNoticeTool({ sessionKey: SESSION }, deps());
    expect(Object.keys((tool.parameters as { properties: object }).properties)).toEqual(["expires_minutes"]);
    expect((tool.parameters as { additionalProperties?: boolean }).additionalProperties).toBe(false);
  });

  it("gives a sandboxed session nothing", async () => {
    const d = deps();
    const result = await createRunNoticeTool({ sessionKey: SESSION, sandboxed: true }, d).execute("call", {});
    expect(details(result)).toMatchObject({ status: "error", error: "sandbox_forbidden" });
    expect(d.create).not.toHaveBeenCalled();
  });

  it("gives a run with no session nothing", async () => {
    const d = deps();
    const result = await createRunNoticeTool({}, d).execute("call", {});
    expect(details(result)).toMatchObject({ status: "error", error: "no_session" });
    expect(d.create).not.toHaveBeenCalled();
  });

  it("says so when the installation has no public URL", async () => {
    const result = await createRunNoticeTool({ sessionKey: SESSION }, { ...deps(), publicBaseUrl: () => null }).execute(
      "call",
      {},
    );
    expect(details(result)).toMatchObject({ status: "error", error: "no_public_address" });
  });

  it("never puts the URL in its answer: the same answer live and saved, with no secret to mask", async () => {
    const sessionKey = "agent:arc-coder:acp:run-notice-persist-test";
    const syntheticToken = "rn_SynthPersistToken0123456"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticToken}`;
    const d = { ...deps({ id: "whk_persist", name: syntheticToken }), now: () => 1_764_000_000_000 };
    const result = await createRunNoticeTool({ sessionKey }, d).execute("call-rn", { expires_minutes: 30 });

    expect(JSON.stringify(result)).not.toContain(syntheticToken);
    expect(hasSensitiveMarker(result)).toBe(false);
    expect(redactSensitiveToolResult(result)).toBe(result);
    const payload = JSON.parse(text(result)) as Record<string, unknown>;
    expect(Object.keys(payload).toSorted()).toEqual(["expiresAt", "id", "message", "path", "ref", "status"]);
    expect(payload.ref).toBe("run_notice:{whk_persist}");
    expect(payload.message).toContain("never the file's contents");
    expect(fs.readFileSync(String(payload.path), "utf8")).toBe(`${syntheticUrl}\n`);
    // Should the harness read the file anyway, its output is scrubbed of the URL.
    expect(harnessSessionSecrets(sessionKey)).toContain(syntheticUrl);
    expect(harnessSessionSecrets(sessionKey)).toContain(syntheticToken);

    // What is saved is what was live, byte for byte: a turn rebuilt from the
    // transcript reads the same path the creating turn did.
    const manager = guardSessionManager(SessionManager.inMemory(), { agentId: "arc-coder", sessionKey });
    const append = manager.appendMessage.bind(manager) as unknown as (message: AgentMessage) => void;
    append({
      role: "assistant",
      content: [{ type: "toolCall", id: "call-rn", name: RUN_NOTICE_TOOL_NAME, arguments: {} }],
    } as AgentMessage);
    append({
      role: "toolResult",
      toolCallId: "call-rn",
      toolName: RUN_NOTICE_TOOL_NAME,
      isError: false,
      content: result.content,
      details: result.details,
    } as unknown as AgentMessage);
    const persisted = manager
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => (entry as { message: AgentMessage }).message)
      .find((message) => (message as { role?: string }).role === "toolResult") as unknown as {
      content: unknown;
      details: unknown;
    };
    expect(persisted.content).toEqual(result.content);
    expect(persisted.details).toEqual(result.details);
  });

  it("gives two calls two files, from the same session or another, and ending one leaves the other", async () => {
    const d = deps();
    const first = details(await createRunNoticeTool({ sessionKey: SESSION }, d).execute("a", {}));
    const second = details(await createRunNoticeTool({ sessionKey: SESSION }, d).execute("b", {}));
    const other = details(await createRunNoticeTool({ sessionKey: "agent:main:main" }, d).execute("c", {}));
    const paths = [first.path, second.path, other.path];
    expect(new Set(paths).size).toBe(3);
    fs.rmSync(String(first.path));
    expect(fs.existsSync(String(second.path))).toBe(true);
    expect(fs.existsSync(String(other.path))).toBe(true);
  });

  it("revokes the URL and makes no notice when its file cannot be written", async () => {
    const d = {
      ...deps(),
      writeUrlFile: () => {
        throw new Error("EACCES");
      },
    };
    const result = await createRunNoticeTool({ sessionKey: SESSION }, d).execute("call", {});
    expect(details(result)).toMatchObject({ status: "error", error: "url_file_failed" });
    expect(JSON.stringify(result)).not.toContain("/webhooks/");
    expect(d.revoke).toHaveBeenCalledWith("whk_1");
  });

  it("writes the URL to the session's paired computer when it has a remote sink, without touching local disk", async () => {
    const sessionKey = "agent:arc-coder:acp:paired-notice-test";
    const syntheticToken = "rn_PairedNoticeSynth012345"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticToken}`;
    const writeLocal = vi.fn(() => {
      throw new Error("must not write local file for paired harness");
    });
    const writeRemote = vi.fn(
      async (_session: string, id: string, _url: string) => `/home/sam/.sidekick/keys/t/${id}.url`,
    );
    const d: RunNoticeToolDeps = {
      ...deps({ id: "whk_pair1", name: syntheticToken }),
      writeUrlFile: writeLocal,
      hasRemoteSink: (sk) => sk === sessionKey,
      writeRemoteUrlFile: writeRemote,
    };
    const result = await createRunNoticeTool({ sessionKey }, d).execute("call-pair", { expires_minutes: 30 });
    expect(writeLocal).not.toHaveBeenCalled();
    expect(writeRemote).toHaveBeenCalledWith(sessionKey, "whk_pair1", syntheticUrl);
    expect(JSON.stringify(result)).not.toContain(syntheticToken);
    expect(details(result)).toMatchObject({
      status: "ok",
      id: "whk_pair1",
      ref: "run_notice:{whk_pair1}",
      path: "/home/sam/.sidekick/keys/t/whk_pair1.url",
    });
    expect(JSON.parse(text(result)).message).toContain("paired computer");
    expect(harnessSessionSecrets(sessionKey)).toContain(syntheticUrl);
    expect(harnessSessionSecrets(sessionKey)).toContain(syntheticToken);
  });

  it("revokes the URL and returns url_file_failed when writing to the paired computer fails", async () => {
    const d: RunNoticeToolDeps = {
      ...deps({ id: "whk_pairfail" }),
      hasRemoteSink: () => true,
      writeRemoteUrlFile: async () => {
        throw new Error("SIDEKICK_STREAM_KEY_FAILED");
      },
    };
    const result = await createRunNoticeTool({ sessionKey: SESSION }, d).execute("call-pair-fail", {});
    expect(details(result)).toMatchObject({ status: "error", error: "url_file_failed" });
    expect(JSON.stringify(result)).not.toContain("/webhooks/");
    expect(JSON.parse(text(result)).message).toContain("paired computer");
    expect(d.revoke).toHaveBeenCalledWith("whk_pairfail");
  });

  it("redacts assistant prose, exec toolCall arguments, and other toolResults at persist time while keeping live messages intact", () => {
    const syntheticSlug = "rn_GuardAssistSynth0123456"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticSlug}`;
    const telephonyUrl = "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa";
    const manager = guardSessionManager(SessionManager.inMemory(), {
      agentId: "main",
      sessionKey: "agent:main:main",
    });
    const append = manager.appendMessage.bind(manager) as unknown as (message: AgentMessage) => void;

    const liveAssistant = {
      role: "assistant",
      content: [
        { type: "text", text: `Starting check with ${syntheticUrl} beside ${telephonyUrl}` },
        {
          type: "toolCall",
          id: "call-exec",
          name: "exec",
          arguments: { command: `RUN_ON_NOTIFY_URL=${syntheticUrl} bash run-job.sh` },
        },
      ],
    } as unknown as AgentMessage;
    append(liveAssistant);
    append({
      role: "toolResult",
      toolCallId: "call-exec",
      toolName: "exec",
      isError: false,
      content: [{ type: "text", text: `Launched with LOCK_NOTIFY_URL=${syntheticUrl} and ${telephonyUrl}` }],
    } as unknown as AgentMessage);

    // Live in-memory assistant message is never mutated for the creating turn.
    expect(JSON.stringify(liveAssistant)).toContain(syntheticUrl);

    const persistedText = JSON.stringify(manager.getEntries());
    expect(persistedText).not.toContain(syntheticSlug);
    expect(persistedText).toContain("https://arc.example.com/webhooks/***");
    expect(persistedText).toContain("RUN_ON_NOTIFY_URL=***");
    expect(persistedText).toContain("LOCK_NOTIFY_URL=***");
    expect(persistedText).toContain(telephonyUrl);
  });

  it("does not hold unread harness session secrets for embedded session keys", async () => {
    const embeddedKey = "agent:main:embedded-no-hold-test";
    const d = { ...deps({ id: "whk_emb", name: "rn_EmbeddedNoHold012345678" }), now: () => 1_764_000_000_000 };
    const result = await createRunNoticeTool({ sessionKey: embeddedKey }, d).execute("call-emb", {
      expires_minutes: 30,
    });
    expect(details(result)).toMatchObject({ status: "ok", id: "whk_emb" });
    expect(harnessSessionSecrets(embeddedKey)).toEqual([]);
  });
});
