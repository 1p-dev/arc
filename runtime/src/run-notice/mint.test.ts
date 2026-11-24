import { describe, expect, it, vi } from "vitest";
import type { WebhookEndpoint } from "../infra/webhook-endpoints.js";
import { mintRunNoticeUrl, RUN_NOTICE_LIMITS, sessionNoticeTarget, type RunNoticeMintDeps } from "./mint.js";

/**
 * A run-notice URL is one-use, expiring, path-authenticated and bound to the
 * session that mints it, served on the public webhooks prefix.
 */

const NOW = 1_764_000_000_000;

function deps(over: Partial<RunNoticeMintDeps> = {}): RunNoticeMintDeps & { create: ReturnType<typeof vi.fn> } {
  const create = vi.fn(
    (input: Parameters<RunNoticeMintDeps["create"]>[0]) =>
      ({
        ...(input as object),
        id: "whk_minted",
        name: "Zm9vYmFyYmF6cXV4",
      }) as unknown as WebhookEndpoint,
  );
  return { now: () => NOW, publicBaseUrl: () => "https://arc.example.com/", create, ...over } as RunNoticeMintDeps & {
    create: ReturnType<typeof vi.fn>;
  };
}

describe("minting a session's run-notice URL", () => {
  it("binds a one-use, expiring endpoint to the session alone, and gives its public URL", () => {
    const d = deps();
    const minted = mintRunNoticeUrl({ sessionKey: "agent:arc-coder:acp:1", agentId: "arc-coder" }, d);
    expect(minted).toEqual({
      ok: true,
      id: "whk_minted",
      url: "https://arc.example.com/webhooks/Zm9vYmFyYmF6cXV4",
      expiresAt: NOW + RUN_NOTICE_LIMITS.defaultMinutes * 60_000,
    });
    expect(d.create).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "session_notice",
        target: { sessionKey: "agent:arc-coder:acp:1" },
        source: "agent",
        auth: { mode: "path" },
        oneShot: true,
        contentTypes: ["application/json"],
        maxBytes: RUN_NOTICE_LIMITS.maxBytes,
      }),
    );
    // A random name only: nothing the caller chose becomes the credential.
    expect(d.create.mock.calls[0]?.[0]).not.toHaveProperty("name");
  });

  it("serves it on the public prefix the gateway's hooks route answers", async () => {
    const { PUBLIC_HOOKS_PREFIX } = await import("../gateway/hooks.js");
    const minted = mintRunNoticeUrl({ sessionKey: "agent:main:main", agentId: "main" }, deps());
    expect(minted.ok && new URL(minted.url).pathname.startsWith(`${PUBLIC_HOOKS_PREFIX}/`)).toBe(true);
  });

  it.each([0, -5, RUN_NOTICE_LIMITS.maxMinutes + 1, Number.NaN])("refuses an expiry of %s minutes", (minutes) => {
    const d = deps();
    expect(mintRunNoticeUrl({ sessionKey: "agent:main:main", agentId: "main", minutes }, d)).toMatchObject({
      ok: false,
      error: "invalid_params",
    });
    expect(d.create).not.toHaveBeenCalled();
  });

  it("makes nothing when the installation has no public URL", () => {
    const d = deps({ publicBaseUrl: () => null });
    expect(mintRunNoticeUrl({ sessionKey: "agent:main:main", agentId: "main" }, d)).toMatchObject({
      ok: false,
      error: "no_public_address",
    });
    expect(d.create).not.toHaveBeenCalled();
  });

  it("reads the session only from a session_notice endpoint", () => {
    expect(sessionNoticeTarget({ kind: "session_notice", target: { sessionKey: "agent:main:main" } })).toBe(
      "agent:main:main",
    );
    expect(sessionNoticeTarget({ kind: "agent_turn", target: { sessionKey: "agent:main:main" } })).toBeUndefined();
    expect(sessionNoticeTarget({ kind: "session_notice", target: { sessionKey: "  " } })).toBeUndefined();
    expect(sessionNoticeTarget({ kind: "session_notice", target: {} })).toBeUndefined();
  });
});
