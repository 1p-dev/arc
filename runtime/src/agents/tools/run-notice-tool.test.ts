import { describe, expect, it, vi } from "vitest";
import type { WebhookEndpoint } from "../../infra/webhook-endpoints.js";
import type { RunNoticeMintDeps } from "../../run-notice/mint.js";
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
    expect(tool.description).toContain("bash scripts/runners/notify-result.sh <url> <status>");
    const result = await tool.execute("call", { expires_minutes: 30, sessionKey: "agent:main:main" });
    expect(details(result)).toMatchObject({ status: "ok", url: "https://arc.example.com/webhooks/c2VjcmV0" });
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
});
