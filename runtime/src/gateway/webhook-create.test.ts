import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { DeliveryTargetResolution } from "../cron/isolated-agent/delivery-target.js";
import { registerSubscription } from "../flowdown/ingress/subscriptions.js";
import { getEndpointByName } from "../infra/webhook-endpoints.js";
import { setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { createWebhookEndpoint, type WebhookCreateDeps } from "./webhook-create.js";

const cfg = { hooks: { enabled: true, token: "tok" } } as unknown as PlayerOneConfig;
const okTarget: DeliveryTargetResolution = { ok: true, channel: "telegram", to: "123", mode: "explicit" };
const badTarget: DeliveryTargetResolution = {
  ok: false,
  mode: "explicit",
  error: new Error("channel not configured"),
};

function deps(over: Partial<WebhookCreateDeps> = {}): WebhookCreateDeps {
  return {
    cfg,
    agentId: "main",
    publicBaseUrl: () => "https://gw.example",
    resolveTarget: vi.fn(async () => okTarget) as unknown as WebhookCreateDeps["resolveTarget"],
    ...over,
  };
}

describe("createWebhookEndpoint (Plan 04 slice 2.3a)", () => {
  beforeEach(() => setOrchestrationDbPathForTests(":memory:"));
  afterEach(() => setOrchestrationDbPathForTests(null));

  it("fails closed when PLAYER_ONE_PUBLIC_URL is unset", async () => {
    const r = await createWebhookEndpoint(
      { kind: "notify", target: { channel: "telegram", to: "123" } },
      deps({ publicBaseUrl: () => null }),
    );
    expect(r).toMatchObject({ ok: false, error: "feature_unavailable" });
  });

  it("fails closed when hooks are disabled", async () => {
    const r = await createWebhookEndpoint(
      { kind: "notify", target: {} },
      deps({ cfg: { hooks: { enabled: false } } as unknown as PlayerOneConfig }),
    );
    expect(r).toMatchObject({ ok: false, error: "feature_unavailable" });
  });

  it("rejects non-agent-creatable kinds", async () => {
    const r = await createWebhookEndpoint({ kind: "one_shot" as unknown as "notify", target: {} }, deps());
    expect(r).toMatchObject({ ok: false, error: "invalid_kind" });
  });

  // #405: a name needing percent-encoding used to be stored happily and then never
  // resolve, so the caller was handed a URL that always 404'd. Refuse it up front.
  it.each(["my hook", "café", "team/alerts", "a?b", "x".repeat(129)])(
    "rejects the non-URL-safe name %j",
    async (name) => {
      const r = await createWebhookEndpoint(
        { name, kind: "notify", target: { channel: "telegram", to: "123", messageTemplate: "{{payload.text}}" } },
        deps(),
      );
      expect(r).toMatchObject({ ok: false, error: "invalid_name" });
      expect(getEndpointByName(name)).toBeNull();
    },
  );

  it("still accepts URL-safe punctuation and an omitted name", async () => {
    const named = await createWebhookEndpoint(
      {
        name: "ci.alerts_v2~final-1",
        kind: "notify",
        target: { channel: "telegram", to: "123", messageTemplate: "{{payload.text}}" },
      },
      deps(),
    );
    expect(named.ok).toBe(true);

    const minted = await createWebhookEndpoint(
      { kind: "notify", target: { channel: "telegram", to: "123", messageTemplate: "{{payload.text}}" } },
      deps(),
    );
    expect(minted.ok).toBe(true);
    // A minted name is base64url, so it must clear the same bar it enforces.
    if (minted.ok) {
      expect(minted.name).toMatch(/^[A-Za-z0-9._~-]{1,128}$/);
      expect(minted.url).toBe(`https://gw.example/webhooks/${minted.name}`);
    }
  });

  it("creates a notify endpoint when the target resolves, returning a public /webhooks URL", async () => {
    const r = await createWebhookEndpoint(
      {
        name: "alerts",
        kind: "notify",
        target: { channel: "telegram", to: "123", messageTemplate: "{{payload.text}}" },
      },
      deps(),
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.name).toBe("alerts");
      // Public prefix, not hooks.basePath: this is the URL an agent hands out, and
      // it has to match the route tenant ingress forwards (ticket 2408).
      expect(r.url).toBe("https://gw.example/webhooks/alerts");
      expect(r.kind).toBe("notify");
    }
    const row = getEndpointByName("alerts");
    expect(row).toMatchObject({ source: "agent", kind: "notify", creator: "main" });
  });

  it("ABUSE GUARD: rejects a notify target that does not resolve to a configured channel", async () => {
    const resolveTarget = vi.fn(async () => badTarget) as unknown as WebhookCreateDeps["resolveTarget"];
    const r = await createWebhookEndpoint(
      { kind: "notify", target: { channel: "telegram", to: "+15551234567" } },
      deps({ resolveTarget }),
    );
    expect(r).toMatchObject({ ok: false, error: "target_not_allowed" });
    expect(resolveTarget).toHaveBeenCalledOnce();
  });

  it("rejects a duplicate active name", async () => {
    await createWebhookEndpoint({ name: "dup", kind: "notify", target: { channel: "telegram", to: "1" } }, deps());
    const r = await createWebhookEndpoint(
      { name: "dup", kind: "notify", target: { channel: "telegram", to: "1" } },
      deps(),
    );
    expect(r).toMatchObject({ ok: false, error: "name_in_use" });
  });

  it("refuses a name the /webhooks/ ingress already serves, which the endpoint would take from it", async () => {
    // The runtime answers the shared `/webhooks/` prefix first for a name it
    // owns, so an agent endpoint named like a phone line's callback would take
    // that line's deliveries. Asked of the ingress's own lookups, real store.
    registerSubscription({
      eventType: "webhook.fired",
      filter: { name: "phone-line-7" },
      consumer: { kind: "callback", id: "phone-line:7" },
    });
    const taken = await createWebhookEndpoint(
      { name: "phone-line-7", kind: "notify", target: { channel: "telegram", to: "1" } },
      deps(),
    );
    expect(taken).toMatchObject({ ok: false, error: "name_in_use" });
    expect(getEndpointByName("phone-line-7")).toBeNull();

    // THE CONTROL: the same request under a free name is created.
    const free = await createWebhookEndpoint(
      { name: "phone-line-8", kind: "notify", target: { channel: "telegram", to: "1" } },
      deps(),
    );
    expect(free.ok).toBe(true);
  });

  it("mints a path-as-secret name when none is supplied", async () => {
    const r = await createWebhookEndpoint({ kind: "notify", target: { channel: "telegram", to: "1" } }, deps());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.name.length).toBeGreaterThanOrEqual(20);
    }
  });

  it("warns that the URL is the only credential, and that a chosen name can be guessed, changing nothing else", async () => {
    const chosen = await createWebhookEndpoint(
      { name: "orders", kind: "notify", target: { channel: "telegram", to: "1" } },
      deps(),
    );
    expect(chosen).toMatchObject({ ok: true, name: "orders", url: "https://gw.example/webhooks/orders" });
    if (chosen.ok) {
      expect(chosen.warning).toContain("no signing secret");
      expect(chosen.warning).toContain('"orders"');
      expect(chosen.warning).toContain("guessed");
    }
    expect(getEndpointByName("orders")).toMatchObject({ name: "orders", auth: { mode: "path" } });

    const minted = await createWebhookEndpoint({ kind: "notify", target: { channel: "telegram", to: "1" } }, deps());
    expect(minted.ok).toBe(true);
    if (minted.ok) {
      expect(minted.warning).toContain("no signing secret");
      expect(minted.warning).not.toContain("guessed");
      expect(minted.url).toBe(`https://gw.example/webhooks/${minted.name}`);
    }
  });

  it("agent_turn with deliver:false does not require a delivery target", async () => {
    const resolveTarget = vi.fn(async () => badTarget) as unknown as WebhookCreateDeps["resolveTarget"];
    const r = await createWebhookEndpoint(
      { name: "runner", kind: "agent_turn", target: { deliver: false, message: "go" } },
      deps({ resolveTarget }),
    );
    expect(r.ok).toBe(true);
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it("rejects legacy ENV-backed HMAC auth on the agent creation path", async () => {
    const r = await createWebhookEndpoint(
      {
        name: "signed",
        kind: "notify",
        target: { channel: "telegram", to: "1" },
        auth: { mode: "hmac", secretRef: "GH_SECRET", signingHeader: "x-hub-signature-256" },
        expiresMs: 60_000,
        now: 1_000,
      } as never,
      deps({ now: 1_000 }),
    );
    expect(r).toMatchObject({ ok: false, error: "invalid_auth" });
    expect(getEndpointByName("signed")).toBeNull();
  });

  it("validates explicit target.projectId on agent_turn and inherits the creating session's Project when permitted (T-1211)", async () => {
    const projectCfg = {
      hooks: { enabled: true, token: "tok" },
      agents: { list: [{ id: "main", default: true }, { id: "local-lead" }, { id: "other-agent" }] },
    } as unknown as PlayerOneConfig;
    const memberships: Record<string, Array<{ id: string }>> = {
      main: [{ id: "00000000-0000-0000-0000-000000000000" }, { id: "proj-local-one" }, { id: "proj-other" }],
      "local-lead": [{ id: "proj-local-one" }],
      "other-agent": [{ id: "proj-other" }],
    };
    const listAgentProjects = (id: string) => memberships[id] ?? [];

    // 1. Valid explicit target.projectId accepted and trimmed.
    const ok = await createWebhookEndpoint(
      {
        name: "local-alerts",
        kind: "agent_turn",
        target: { agentId: "local-lead", projectId: "  proj-local-one  ", deliver: false },
      },
      deps({ cfg: projectCfg, agentId: "local-lead", listAgentProjects }),
    );
    expect(ok.ok).toBe(true);
    expect(getEndpointByName("local-alerts")?.target).toMatchObject({
      agentId: "local-lead",
      projectId: "proj-local-one",
    });

    // 2. Blank or non-string target.projectId refused.
    const blank = await createWebhookEndpoint(
      {
        name: "blank-proj",
        kind: "agent_turn",
        target: { agentId: "local-lead", projectId: "   ", deliver: false },
      },
      deps({ cfg: projectCfg, agentId: "local-lead", listAgentProjects }),
    );
    expect(blank).toMatchObject({ ok: false, error: "invalid_project" });

    // 3. Project the target agent does NOT belong to is refused.
    const wrongTargetProj = await createWebhookEndpoint(
      {
        name: "wrong-target-proj",
        kind: "agent_turn",
        target: { agentId: "local-lead", projectId: "proj-other", deliver: false },
      },
      deps({ cfg: projectCfg, agentId: "main", listAgentProjects }),
    );
    expect(wrongTargetProj).toMatchObject({ ok: false, error: "project_not_allowed" });

    // 4. Project the creating agent does NOT belong to is refused even if target (main) belongs to it.
    const wrongCreatorProj = await createWebhookEndpoint(
      {
        name: "wrong-creator-proj",
        kind: "agent_turn",
        target: { agentId: "main", projectId: "proj-other", deliver: false },
      },
      deps({ cfg: projectCfg, agentId: "local-lead", listAgentProjects }),
    );
    expect(wrongCreatorProj).toMatchObject({ ok: false, error: "project_not_allowed" });

    // 5. Inheriting creating session's non-default Project when both creator and target belong to it.
    const inherited = await createWebhookEndpoint(
      {
        name: "main-in-local-one",
        kind: "agent_turn",
        target: { agentId: "main", deliver: false },
      },
      deps({
        cfg: projectCfg,
        agentId: "main",
        sessionKey: "agent:main:chat:1",
        listAgentProjects,
        getSessionProjectId: () => "proj-local-one",
      }),
    );
    expect(inherited.ok).toBe(true);
    expect(getEndpointByName("main-in-local-one")?.target).toMatchObject({
      agentId: "main",
      projectId: "proj-local-one",
    });

    // 6. When creating session's Project is NOT one the target agent belongs to, leave target.projectId unset
    //    so dispatch-time single-Project resolution files the hook in the target agent's own Project.
    const crossAgent = await createWebhookEndpoint(
      {
        name: "main-creates-for-local-lead",
        kind: "agent_turn",
        target: { agentId: "local-lead", deliver: false },
      },
      deps({
        cfg: projectCfg,
        agentId: "main",
        sessionKey: "agent:main:chat:2",
        listAgentProjects,
        getSessionProjectId: () => "proj-other",
      }),
    );
    expect(crossAgent.ok).toBe(true);
    expect(getEndpointByName("main-creates-for-local-lead")?.target.projectId).toBeUndefined();
  });
});
