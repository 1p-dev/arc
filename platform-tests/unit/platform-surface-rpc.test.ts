/**
 * Chunk 14 (site admin / platform) pin: the `surface.presence` runtime method
 * at its RPC boundary. Written against the plugin implementation
 * (`plugin/src/rpc/surface.ts`) and repointed, unchanged, at the core handler
 * map it became (`runtime/src/gateway/server-methods/surface.ts`).
 *
 * `platform-tests/unit/session-index.test.ts` already drives one case of this method --
 * the mark-read effect against a real chat-catalogue DB. What had no coverage
 * is the contract itself: the two refusal codes and their message text, the
 * attach / refresh / detach lifecycle against the real registry, the rule that
 * a refresh marks read only when it genuinely re-registers presence (an
 * ordinary 60-second heartbeat must do no database work), and the two failure
 * paths -- a mark-read that throws is warned and still answers ok, while a
 * registry that throws becomes `surface_presence_error`.
 *
 * The index read and the domain-event publisher are doubled with
 * `importOriginal` plus one override each, so everything else in those modules
 * stays real (a blanket factory blanks exports the module under test needs).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const indexMocks = vi.hoisted(() => ({ sessionIndexMarkRead: vi.fn() }));
const eventMocks = vi.hoisted(() => ({ emitSessionIndexRead: vi.fn() }));

// The handler imports these two directly now, so the doubles name the modules
// rather than the seams it used to reach them through (the 01m/01p lesson: a
// double of a module the code no longer calls is inert, and the suite then
// passes for the wrong reason). `importOriginal` keeps the rest real.
vi.mock("../../runtime/src/chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexMarkRead: indexMocks.sessionIndexMarkRead,
}));

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexRead: eventMocks.emitSessionIndexRead,
}));

import { surfaceHandlers } from "../../runtime/src/gateway/server-methods/surface.js";
import {
  buildSurfaceContext,
  detachSurface,
  getActiveSurfaces,
  hasDynamicSurface,
  RPC_ATTACHABLE_SURFACES,
  SURFACE_ENV_VALUE_MAX,
} from "../../runtime/src/sessions/surface-presence.js";

type Response = { ok: boolean; payload: unknown; error: unknown };

let methods: Map<string, (request: unknown) => Promise<void>>;
let warnings: string[];
/** Unique per case: the registry is process-global (LANE-KIT). */
let keySeq = 0;

function nextKey(): string {
  keySeq += 1;
  return `agent:main:pin:surface-${keySeq}`;
}

// The plugin registered this through api.registerGatewayMethod; it is a core
// handler map now, so the install keeps the registration shape.
function install() {
  methods = new Map();
  warnings = [];
  for (const [name, handler] of Object.entries(surfaceHandlers)) {
    methods.set(name, handler as (request: unknown) => Promise<void>);
  }
}

async function presence(params?: Record<string, unknown>): Promise<Response> {
  let response: Response | undefined;
  await methods.get("surface.presence")!({
    params,
    respond: (ok: boolean, payload: unknown, error: unknown) => {
      response = { ok, payload, error };
    },
    // `api.logger` on the plugin side; the runtime hands the plugin registry
    // this exact logger, so the sink is unchanged.
    context: { logGateway: { warn: (message: string) => warnings.push(message) } },
  } as never);
  if (!response) throw new Error("surface.presence did not respond");
  return response;
}

beforeEach(() => {
  indexMocks.sessionIndexMarkRead.mockReset().mockReturnValue(true);
  eventMocks.emitSessionIndexRead.mockReset();
  install();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("surface.presence validation", () => {
  it("registers exactly one method", () => {
    expect([...methods.keys()]).toEqual(["surface.presence"]);
  });

  it("refuses a request missing sessionKey, instanceId or a known event", async () => {
    const expected = {
      ok: false,
      payload: undefined,
      error: {
        code: "surface_presence_invalid",
        message: "Provide sessionKey, instanceId, and event (attach | refresh | detach).",
      },
    };
    expect(await presence({ surface: "webchat", instanceId: "i", event: "attach" })).toEqual(
      expected,
    );
    expect(
      await presence({ sessionKey: nextKey(), surface: "webchat", event: "attach" }),
    ).toEqual(expected);
    expect(
      await presence({
        sessionKey: nextKey(),
        surface: "webchat",
        instanceId: "i",
        event: "subscribe",
      }),
    ).toEqual(expected);
    // Whitespace-only values trim to empty and are refused the same way.
    expect(
      await presence({ sessionKey: "   ", surface: "webchat", instanceId: "i", event: "attach" }),
    ).toEqual(expected);
  });

  it("names the surface and lists the accepted ones when the surface is unknown", async () => {
    const response = await presence({
      sessionKey: nextKey(),
      surface: "telegram",
      instanceId: "i",
      event: "attach",
    });
    expect(response.ok).toBe(false);
    expect(response.error).toEqual({
      code: "surface_presence_unknown_surface",
      message: `Unknown surface "telegram" (${Array.from(RPC_ATTACHABLE_SURFACES).join(", ")}).`,
    });
    // The five the RPC accepts. Voice is deliberately absent: its presence is
    // owned by the voice.session.* lifecycle, which carries call state.
    expect(Array.from(RPC_ATTACHABLE_SURFACES)).toEqual([
      "webchat",
      "site-assist",
      "sidekick-desktop",
      "sidekick-browser",
      "forge",
    ]);
  });

  it("checks the event before the surface", async () => {
    // An unknown surface AND an unknown event answers the event's code: the
    // order matters to a client that shows the message.
    const response = await presence({
      sessionKey: nextKey(),
      surface: "telegram",
      instanceId: "i",
      event: "nonsense",
    });
    expect((response.error as { code: string }).code).toBe("surface_presence_invalid");
  });
});

describe("surface.presence lifecycle", () => {
  it("attaches, refreshes and detaches one viewer, reporting the active surfaces", async () => {
    const sessionKey = nextKey();

    const attached = await presence({
      sessionKey,
      surface: "webchat",
      instanceId: "viewer-1",
      event: "attach",
    });
    expect(attached).toEqual({
      ok: true,
      payload: { ok: true, active: ["webchat"] },
      error: undefined,
    });
    expect(hasDynamicSurface(sessionKey, "webchat")).toBe(true);

    const refreshed = await presence({
      sessionKey,
      surface: "webchat",
      instanceId: "viewer-1",
      event: "refresh",
    });
    expect(refreshed.payload).toEqual({ ok: true, active: ["webchat"] });

    const detached = await presence({
      sessionKey,
      surface: "webchat",
      instanceId: "viewer-1",
      event: "detach",
    });
    expect(detached.payload).toEqual({ ok: true, active: [] });
    expect(hasDynamicSurface(sessionKey, "webchat")).toBe(false);
  });

  it("collapses two viewers of one surface into a single active entry", async () => {
    const sessionKey = nextKey();
    await presence({ sessionKey, surface: "webchat", instanceId: "tab-a", event: "attach" });
    await presence({ sessionKey, surface: "webchat", instanceId: "tab-b", event: "attach" });
    expect(getActiveSurfaces(sessionKey).map((s) => s.surface)).toEqual(["webchat"]);

    // One tab closing leaves the other's presence standing.
    const afterOne = await presence({
      sessionKey,
      surface: "webchat",
      instanceId: "tab-a",
      event: "detach",
    });
    expect(afterOne.payload).toEqual({ ok: true, active: ["webchat"] });
    detachSurface(sessionKey, "webchat", "tab-b");
  });

  it("trims the incoming strings before it uses them", async () => {
    const sessionKey = nextKey();
    await presence({
      sessionKey: ` ${sessionKey} `,
      surface: " webchat ",
      instanceId: " tab ",
      event: " attach ",
    });
    expect(hasDynamicSurface(sessionKey, "webchat")).toBe(true);
    detachSurface(sessionKey, "webchat", "tab");
  });
});

describe("surface.presence mark-read", () => {
  it("marks a webchat thread read on the first attach only", async () => {
    const sessionKey = nextKey();
    await presence({ sessionKey, surface: "webchat", instanceId: "tab", event: "attach" });
    expect(indexMocks.sessionIndexMarkRead).toHaveBeenCalledTimes(1);
    expect(indexMocks.sessionIndexMarkRead).toHaveBeenCalledWith(sessionKey);
    expect(eventMocks.emitSessionIndexRead).toHaveBeenCalledWith(sessionKey);

    // The 60-second heartbeat while the tab stays open does no database work.
    await presence({ sessionKey, surface: "webchat", instanceId: "tab", event: "refresh" });
    expect(indexMocks.sessionIndexMarkRead).toHaveBeenCalledTimes(1);

    detachSurface(sessionKey, "webchat", "tab");
  });

  it("marks read again on the refresh that re-registers after a sweep or restart", async () => {
    const sessionKey = nextKey();
    // No prior attach: this is the self-healing path a crashed tab takes.
    await presence({ sessionKey, surface: "webchat", instanceId: "tab", event: "refresh" });
    expect(indexMocks.sessionIndexMarkRead).toHaveBeenCalledTimes(1);
    detachSurface(sessionKey, "webchat", "tab");
  });

  it("does not mark read on detach, nor for a non-webchat surface", async () => {
    const sessionKey = nextKey();
    await presence({ sessionKey, surface: "webchat", instanceId: "tab", event: "attach" });
    indexMocks.sessionIndexMarkRead.mockClear();
    await presence({ sessionKey, surface: "webchat", instanceId: "tab", event: "detach" });
    expect(indexMocks.sessionIndexMarkRead).not.toHaveBeenCalled();

    const otherKey = nextKey();
    await presence({ sessionKey: otherKey, surface: "forge", instanceId: "tab", event: "attach" });
    expect(indexMocks.sessionIndexMarkRead).not.toHaveBeenCalled();
    detachSurface(otherKey, "forge", "tab");
  });

  it("does not emit the read event when the index reports no change", async () => {
    indexMocks.sessionIndexMarkRead.mockReturnValue(false);
    const sessionKey = nextKey();
    await presence({ sessionKey, surface: "webchat", instanceId: "tab", event: "attach" });
    expect(eventMocks.emitSessionIndexRead).not.toHaveBeenCalled();
    detachSurface(sessionKey, "webchat", "tab");
  });

  it("warns and still answers ok when the index is unavailable", async () => {
    // Presence is part of prompt context: it must survive an unavailable
    // sidebar index rather than failing the call.
    indexMocks.sessionIndexMarkRead.mockImplementation(() => {
      throw new Error("database is locked");
    });
    const sessionKey = nextKey();
    const response = await presence({
      sessionKey,
      surface: "webchat",
      instanceId: "tab",
      event: "attach",
    });
    expect(response).toEqual({
      ok: true,
      payload: { ok: true, active: ["webchat"] },
      error: undefined,
    });
    expect(warnings).toEqual([
      expect.stringContaining("surface.presence: mark-read failed:"),
    ]);
    detachSurface(sessionKey, "webchat", "tab");
  });
});

describe("surface.presence environment", () => {
  // private-repo/1p/plans/sidekick/PLAN.md section 6: identifiers only, allowlisted by
  // name, capped per value, rendered as ONE extra line, static for the life of
  // the attachment. A client cannot write free text into the prompt through it.
  const env = {
    app: "Sidekick desktop",
    appVersion: "1.2.0",
    os: "Windows",
    osVersion: "11",
    device: "host.example.com",
  };

  it("renders the env line under the surface fragment, with the device as the label meta", async () => {
    const sessionKey = nextKey();
    await presence({
      sessionKey,
      surface: "sidekick-desktop",
      instanceId: "win-1",
      event: "attach",
      env,
    });
    expect(buildSurfaceContext(sessionKey, false)).toBe(
      "[Active surfaces: sidekick-desktop (native chat window on host.example.com)]\n" +
        "[Sidekick desktop 1.2.0 on Windows 11, host.example.com]",
    );
    detachSurface(sessionKey, "sidekick-desktop", "win-1");
  });

  it("carries the machine end to end: the name, then the hardware", async () => {
    // Operator ruling 2026-09-11: the agent should know what computer it is,
    // "like an M5 Mac". The Sidekick window puts `hardware` on its URL, the UI
    // sends it here, and this is the line the prompt is built from.
    const sessionKey = nextKey();
    await presence({
      sessionKey,
      surface: "sidekick-desktop",
      instanceId: "win-1",
      event: "attach",
      env: {
        app: "Sidekick desktop",
        appVersion: "1.2.0",
        os: "macOS",
        osVersion: "15.6",
        device: "Frank's MacBook Air",
        hardware: "MacBook Air (Mac15,12), Apple M3, 16 GB",
      },
    });
    expect(buildSurfaceContext(sessionKey, false)).toBe(
      "[Active surfaces: sidekick-desktop (native chat window on Frank's MacBook Air)]\n" +
        "[Sidekick desktop 1.2.0 on macOS 15.6, Frank's MacBook Air (MacBook Air (Mac15,12), Apple M3, 16 GB)]",
    );
    detachSurface(sessionKey, "sidekick-desktop", "win-1");
  });

  it("drops unknown keys and caps each value it keeps", async () => {
    const sessionKey = nextKey();
    await presence({
      sessionKey,
      surface: "sidekick-desktop",
      instanceId: "win-1",
      event: "attach",
      env: { os: "  Windows  ", device: "d".repeat(SURFACE_ENV_VALUE_MAX + 40), token: "secret" },
    });
    const context = buildSurfaceContext(sessionKey, false) ?? "";
    expect(context).toContain(`[Windows, ${"d".repeat(SURFACE_ENV_VALUE_MAX)}]`);
    expect(context).not.toContain("secret");
    expect(context).not.toContain("d".repeat(SURFACE_ENV_VALUE_MAX + 1));
    detachSurface(sessionKey, "sidekick-desktop", "win-1");
  });

  it("takes an explicit meta over the device, for the extension's attached page", async () => {
    const sessionKey = nextKey();
    await presence({
      sessionKey,
      surface: "sidekick-browser",
      instanceId: "panel-1",
      event: "attach",
      meta: "https://news.example.com",
      env: { browser: "Chrome", browserVersion: "140", device: "host.example.com" },
    });
    expect(buildSurfaceContext(sessionKey, false)).toBe(
      "[Active surfaces: sidekick-browser (Sidekick extension, attached to https://news.example.com)]\n" +
        "[Chrome 140, host.example.com]",
    );
    detachSurface(sessionKey, "sidekick-browser", "panel-1");
  });

  it("leaves the fragment plain when no env or meta is sent", async () => {
    const sessionKey = nextKey();
    await presence({ sessionKey, surface: "sidekick-desktop", instanceId: "win-1", event: "attach" });
    expect(buildSurfaceContext(sessionKey, false)).toBe(
      "[Active surfaces: sidekick-desktop (native chat window in the Sidekick companion)]",
    );
    detachSurface(sessionKey, "sidekick-desktop", "win-1");
  });

  it("keeps the env line across the refresh heartbeat that re-registers it", async () => {
    const sessionKey = nextKey();
    await presence({ sessionKey, surface: "sidekick-desktop", instanceId: "win-1", event: "refresh", env });
    expect(buildSurfaceContext(sessionKey, false)).toContain("[Sidekick desktop 1.2.0 on Windows 11, host.example.com]");
    detachSurface(sessionKey, "sidekick-desktop", "win-1");
  });
});
