import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { describe, expect, it, vi } from "vitest";
import { harnessSessionSecrets } from "../../acp/harness-client/session-secrets.js";
import type { WebhookEndpoint } from "../../infra/webhook-endpoints.js";
import type { RunNoticeMintDeps } from "../../run-notice/mint.js";
import { RUN_NOTICE_RESULT_MESSAGE_MARKER, RUN_NOTICE_URL_REDACTED } from "../../run-notice/redact.js";
import { hasSensitiveMarker, redactSensitiveToolResult } from "../sensitive-tool-result.js";
import { guardSessionManager } from "../session-tool-result-guard-wrapper.js";
import { createRunNoticeTool, RUN_NOTICE_TOOL_NAME } from "./run-notice-tool.js";

/**
 * `run_notice` mints a URL for the run's own session only: no argument names
 * another, a sandboxed session gets none, and the URL reaches the model once,
 * in the tool's answer.
 */

const SESSION = "agent:arc-coder:acp:82d228ef-a209-420e-b6f4-ab2ba3968b7b";

function deps() {
  const create = vi.fn(
    (input: Parameters<RunNoticeMintDeps["create"]>[0]) =>
      ({ ...(input as object), id: "whk_1", name: "c2VjcmV0" }) as unknown as WebhookEndpoint,
  );
  return { now: () => 0, publicBaseUrl: () => "https://arc.example.com", create };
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
    expect(details(result)).toMatchObject({ status: "ok", url: "https://arc.example.com/webhooks/c2VjcmV0" });
    // The endpoint's id, not secret, so a journal wait can name the run by it.
    expect(JSON.parse((result as { content: Array<{ text: string }> }).content[0].text)).toMatchObject({ id: "whk_1" });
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

  it("delivers the full URL to the creating turn, persists redacted metadata only, and holds the secret for harness scrubbing", async () => {
    const sessionKey = "agent:arc-coder:acp:run-notice-persist-test";
    const syntheticToken = "rn_SynthPersistToken0123456"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticToken}`;
    const create = vi.fn(
      (input: Parameters<RunNoticeMintDeps["create"]>[0]) =>
        ({ ...(input as object), id: "whk_persist", name: syntheticToken }) as unknown as WebhookEndpoint,
    );
    const result = await createRunNoticeTool(
      { sessionKey },
      { now: () => 1_764_000_000_000, publicBaseUrl: () => "https://arc.example.com", create },
    ).execute("call-rn", { expires_minutes: 30 });

    // Live creating-turn result keeps the full usable URL and skips tool-result-mask.
    expect(hasSensitiveMarker(result)).toBe(true);
    expect(result.content[0]?.text).toContain(syntheticUrl);
    const livePayload = JSON.parse(result.content[0]?.text ?? "{}") as { message?: string };
    expect(livePayload.message).toContain(RUN_NOTICE_RESULT_MESSAGE_MARKER);
    expect(livePayload.message).toContain("env file");
    expect(livePayload.message).toContain("shown live once in this turn only");
    expect(livePayload.message).toContain("redacted in saved history");
    expect(details(result)).toMatchObject({ status: "ok", url: syntheticUrl });
    expect(harnessSessionSecrets(sessionKey)).toContain(syntheticUrl);
    expect(harnessSessionSecrets(sessionKey)).toContain(syntheticToken);

    // Observer / UI projection strips the URL and keeps redacted metadata only.
    const observed = redactSensitiveToolResult(result);
    expect(JSON.stringify(observed)).not.toContain(syntheticToken);
    expect(JSON.stringify(observed)).toContain(RUN_NOTICE_URL_REDACTED);
    expect((observed as { details?: Record<string, unknown> }).details).toMatchObject({
      status: "ok",
      id: "whk_persist",
      url: RUN_NOTICE_URL_REDACTED,
      sensitive: true,
      redacted: true,
    });

    // Transcript persistence through guardSessionManager stores redacted metadata only
    // while leaving the live in-memory result untouched for the creating turn.
    const manager = guardSessionManager(SessionManager.inMemory(), {
      agentId: "arc-coder",
      sessionKey,
    });
    const append = manager.appendMessage.bind(manager) as unknown as (message: AgentMessage) => void;
    append({
      role: "assistant",
      content: [{ type: "toolCall", id: "call-rn", name: RUN_NOTICE_TOOL_NAME, arguments: {} }],
    } as AgentMessage);
    const liveMessage = {
      role: "toolResult",
      toolCallId: "call-rn",
      toolName: RUN_NOTICE_TOOL_NAME,
      isError: false,
      content: result.content,
      details: result.details,
    } as unknown as AgentMessage;
    append(liveMessage);

    expect(JSON.stringify(liveMessage)).toContain(syntheticUrl);
    const persisted = manager
      .getEntries()
      .filter((entry) => entry.type === "message")
      .map((entry) => (entry as { message: AgentMessage }).message)
      .find((message) => (message as { role?: string }).role === "toolResult");
    expect(JSON.stringify(persisted)).not.toContain(syntheticToken);
    expect(JSON.stringify(persisted)).toContain(RUN_NOTICE_URL_REDACTED);
    expect(JSON.stringify(persisted)).toContain("whk_persist");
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
    const syntheticSlug = "rn_EmbeddedNoHold012345678"; // secret-scan-ok: synthetic fixture
    const create = vi.fn(
      (input: Parameters<RunNoticeMintDeps["create"]>[0]) =>
        ({ ...(input as object), id: "whk_emb", name: syntheticSlug }) as unknown as WebhookEndpoint,
    );
    const result = await createRunNoticeTool(
      { sessionKey: embeddedKey },
      { now: () => 1_764_000_000_000, publicBaseUrl: () => "https://arc.example.com", create },
    ).execute("call-emb", { expires_minutes: 30 });

    expect(details(result)).toMatchObject({
      status: "ok",
      url: `https://arc.example.com/webhooks/${syntheticSlug}`,
    });
    expect(harnessSessionSecrets(embeddedKey)).toEqual([]);
  });
});
