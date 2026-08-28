// Tests for surface presence -- the registry that keeps the model aware of
// every surface a session is live on.
//
// Two things here are load-bearing beyond the bookkeeping. The baseline surface
// is COMPUTED from the session key rather than stored, which is what makes a
// telegram session read "telegram" from turn one with no event plumbing and no
// way for a failure in the dynamic layer to leave the model blind. And the
// entry-worthy flag decides whether a transition writes to the transcript: the
// registry-only surfaces are registry-only because writing one entry per
// remount flooded a real session with 200+ hidden system messages, which the
// chat UI then read as a permanently loading thread.

import { beforeEach, describe, expect, it, vi } from "vitest";

const appendSystemEntry = vi.hoisted(() => vi.fn(() => ({ ok: true })));

vi.mock("openclaw/plugin-sdk/system-entry", () => ({
  appendSystemEntry,
}));

const {
  attachSurface,
  buildSurfaceContext,
  detachSurface,
  getActiveSurfaces,
  hasDynamicSurface,
  recordSurfaceChange,
  RPC_ATTACHABLE_SURFACES,
} = await import("../../plugin/src/surface-presence.js");

// The registry is anchored on globalThis by design, so every case needs a
// session key nothing else in the run has used.
let seq = 0;
const key = (shape = "agent:main:aa") => `${shape}:s${(seq += 1)}`;
/** A key with NO computed baseline, for cases that need to see only what was attached. */
const bareKey = () => key("agent:main:subagent");

beforeEach(() => {
  appendSystemEntry.mockClear();
});

describe("the computed baseline", () => {
  it("reads a gateway channel straight out of the session key", () => {
    const surfaces = getActiveSurfaces(key("agent:main:telegram"));
    expect(surfaces.map((s) => s.surface)).toEqual(["telegram"]);
    expect(surfaces[0].instanceId).toBe("baseline:telegram");
  });

  it("reads the UI route marker as webchat", () => {
    expect(getActiveSurfaces(key("agent:main:aa")).map((s) => s.surface)).toEqual(["webchat"]);
  });

  it("gives a voice-born session NO baseline", () => {
    // Born in voice does not mean call-active: the same session continues as
    // text after hangup, and a standing "live voice call" line would then be a
    // lie. Voice presence comes only from the live attachment.
    expect(getActiveSurfaces(key("agent:main:voice"))).toEqual([]);
  });

  it("gives worker sessions no baseline, so no standing line reaches them", () => {
    for (const shape of ["agent:main:subagent", "agent:main:cron", "agent:main:fresh"]) {
      expect(getActiveSurfaces(key(shape))).toEqual([]);
    }
    expect(getActiveSurfaces("flow-healing:run-1")).toEqual([]);
  });
});

describe("attachSurface", () => {
  it("stores the record and stamps both times", () => {
    const k = key();
    const record = attachSurface(k, { surface: "site-assist", instanceId: "panel-1" });
    expect(record.attachedAt).not.toBe("");
    expect(record.refreshedAt).toBe(record.attachedAt);
  });

  it("is an idempotent upsert that keeps the original attachedAt", async () => {
    const k = bareKey();
    const first = attachSurface(k, { surface: "site-assist", instanceId: "panel-1" });
    await new Promise((r) => setTimeout(r, 2));
    const second = attachSurface(k, { surface: "site-assist", instanceId: "panel-1" });
    expect(second.attachedAt).toBe(first.attachedAt);
    expect(second.refreshedAt).not.toBe(first.refreshedAt);
    expect(getActiveSurfaces(k)).toHaveLength(1);
  });

  it("writes one transition entry for an entry-worthy surface, and only when new", () => {
    const k = key();
    attachSurface(k, { surface: "easy-rider", instanceId: "ext-1" });
    expect(appendSystemEntry).toHaveBeenCalledTimes(1);
    attachSurface(k, { surface: "easy-rider", instanceId: "ext-1" });
    expect(appendSystemEntry).toHaveBeenCalledTimes(1);
  });

  it("writes nothing for a registry-only surface", () => {
    // site-assist and forge remount on every page change; an entry per
    // transition is what flooded a real session with 200+ hidden messages.
    const k = key();
    attachSurface(k, { surface: "site-assist", instanceId: "panel-1" });
    attachSurface(k, { surface: "forge", instanceId: "forge-1" });
    attachSurface(k, { surface: "webchat", instanceId: "tab-1" });
    attachSurface(k, { surface: "voice", instanceId: "call-1" });
    expect(appendSystemEntry).not.toHaveBeenCalled();
  });

  it("keeps two viewers of one kind apart by instanceId", () => {
    const k = key();
    attachSurface(k, { surface: "webchat", instanceId: "tab-1" });
    attachSurface(k, { surface: "webchat", instanceId: "tab-2" });
    // Both are stored, but one represents the kind in the standing line.
    expect(getActiveSurfaces(k).filter((s) => s.surface === "webchat")).toHaveLength(1);
  });
});

describe("refreshSurface", () => {
  it("never writes a transition entry, even for an entry-worthy surface", async () => {
    // Refresh means "still here". Re-announcing on every gateway restart or
    // reconnect would spam the transcript.
    const { refreshSurface } = await import("../../plugin/src/surface-presence.js");
    const k = key();
    refreshSurface(k, { surface: "easy-rider", instanceId: "ext-1" });
    refreshSurface(k, { surface: "easy-rider", instanceId: "ext-1" });
    expect(appendSystemEntry).not.toHaveBeenCalled();
    expect(hasDynamicSurface(k, "easy-rider")).toBe(true);
  });
});

describe("detachSurface", () => {
  it("removes the record and reports it", () => {
    const k = key();
    attachSurface(k, { surface: "site-assist", instanceId: "panel-1" });
    expect(detachSurface(k, "site-assist", "panel-1")).toBe(true);
    expect(hasDynamicSurface(k, "site-assist")).toBe(false);
  });

  it("reports false for a surface that was never attached", () => {
    expect(detachSurface(key(), "site-assist", "panel-1")).toBe(false);
    expect(appendSystemEntry).not.toHaveBeenCalled();
  });

  it("writes the detach entry only for an entry-worthy surface", () => {
    const k = key();
    attachSurface(k, { surface: "easy-rider", instanceId: "ext-1" });
    appendSystemEntry.mockClear();
    detachSurface(k, "easy-rider", "ext-1");
    expect(appendSystemEntry).toHaveBeenCalledTimes(1);

    const k2 = key();
    attachSurface(k2, { surface: "site-assist", instanceId: "panel-1" });
    appendSystemEntry.mockClear();
    detachSurface(k2, "site-assist", "panel-1");
    expect(appendSystemEntry).not.toHaveBeenCalled();
  });
});

describe("the active set", () => {
  it("lets a dynamic record win over the baseline of the same kind", () => {
    const k = key("agent:main:aa");
    attachSurface(k, { surface: "webchat", instanceId: "tab-1", label: "webchat (tab one)" });
    const surfaces = getActiveSurfaces(k);
    expect(surfaces).toHaveLength(1);
    expect(surfaces[0].instanceId).toBe("tab-1");
  });

  it("unions the baseline with a different dynamic kind", () => {
    const k = key("agent:main:telegram");
    attachSurface(k, { surface: "site-assist", instanceId: "panel-1" });
    expect(getActiveSurfaces(k).map((s) => s.surface).sort()).toEqual(["site-assist", "telegram"]);
  });

  it("excludes the baseline from hasDynamicSurface", () => {
    // A webchat-born session is not necessarily open in a browser now, which is
    // the whole difference between these two readers.
    const k = key("agent:main:aa");
    expect(getActiveSurfaces(k).map((s) => s.surface)).toEqual(["webchat"]);
    expect(hasDynamicSurface(k, "webchat")).toBe(false);
  });
});

describe("the staleness sweep", () => {
  it("drops a dynamic record that stopped refreshing", () => {
    vi.useFakeTimers();
    try {
      const k = key("agent:main:telegram");
      attachSurface(k, { surface: "site-assist", instanceId: "panel-1" });
      expect(hasDynamicSurface(k, "site-assist")).toBe(true);

      // The UI refreshes every 60s; a crashed tab never sends detach.
      vi.advanceTimersByTime(5 * 60 * 1000 + 1000);
      expect(hasDynamicSurface(k, "site-assist")).toBe(false);
      // The baseline is unaffected -- it is computed, not stored.
      expect(getActiveSurfaces(k).map((s) => s.surface)).toEqual(["telegram"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("exempts a persistent record, which only an explicit detach clears", () => {
    vi.useFakeTimers();
    try {
      const k = key();
      attachSurface(k, { surface: "voice", instanceId: "call-1", persistent: true });
      vi.advanceTimersByTime(60 * 60 * 1000);
      expect(hasDynamicSurface(k, "voice")).toBe(true);
      expect(detachSurface(k, "voice", "call-1")).toBe(true);
      expect(hasDynamicSurface(k, "voice")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sweeps silently, without writing a detach entry", () => {
    vi.useFakeTimers();
    try {
      const k = key();
      attachSurface(k, { surface: "easy-rider", instanceId: "ext-1" });
      appendSystemEntry.mockClear();
      vi.advanceTimersByTime(5 * 60 * 1000 + 1000);
      expect(hasDynamicSurface(k, "easy-rider")).toBe(false);
      expect(appendSystemEntry).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the standing context block", () => {
  it("is absent for a session with no surface at all", () => {
    expect(buildSurfaceContext(key("agent:main:subagent"), false)).toBeUndefined();
  });

  it("renders the descriptor labels joined by a pipe", () => {
    const k = key("agent:main:telegram");
    const line = buildSurfaceContext(k, false);
    expect(line).toBe("[Active surfaces: telegram]");
  });

  it("prefers a record's own label over the descriptor", () => {
    const k = key();
    attachSurface(k, { surface: "webchat", instanceId: "tab-1", label: "webchat (two tabs)" });
    expect(buildSurfaceContext(k, false)).toBe("[Active surfaces: webchat (two tabs)]");
  });

  it("appends surface-owned extra lines on every turn", () => {
    const k = key();
    attachSurface(k, {
      surface: "voice",
      instanceId: "call-1",
      extraLines: ["Speech stack: whisper + eleven."],
    });
    expect(buildSurfaceContext(k, false)).toContain("Speech stack: whisper + eleven.");
  });

  it("adds a first-turn instruction only on the first turn", () => {
    // Mid-session attaches carry their instruction in a transition entry; the
    // first turn of a session born with the surface has no transcript for one
    // to land in, which is the only reason this exists.
    const k = key();
    attachSurface(k, {
      surface: "site-assist",
      instanceId: "panel-1",
      firstTurnInstruction: "Call skills_load(skill: \"channel-site-assist\").",
    });
    expect(buildSurfaceContext(k, true)).toContain("skills_load");
    expect(buildSurfaceContext(k, false)).not.toContain("skills_load");
  });

  it("falls back to the surface name for an unknown surface", () => {
    const k = bareKey();
    attachSurface(k, { surface: "some-new-viewer", instanceId: "v1" });
    expect(buildSurfaceContext(k, false)).toBe("[Active surfaces: some-new-viewer]");
  });
});

describe("recordSurfaceChange", () => {
  it("composes the attach text from the descriptor", () => {
    recordSurfaceChange({
      sessionKey: "agent:main:aa:1",
      surface: "easy-rider",
      event: "attached",
      instanceId: "ext-1",
    });
    const entry = appendSystemEntry.mock.calls[0][0] as Record<string, unknown>;
    expect(entry.text).toContain("Surface attached:");
    expect(entry.text).toContain("easy-rider browser extension");
    expect(entry.type).toBe("system-notice");
    expect(entry.rollupKey).toBe("surface:easy-rider");
    expect(entry.idempotencyKey).toBe("surface-attached:easy-rider:ext-1");
  });

  it("says the rules no longer apply on detach", () => {
    recordSurfaceChange({
      sessionKey: "agent:main:aa:1",
      surface: "easy-rider",
      event: "detached",
      instanceId: "ext-1",
    });
    const entry = appendSystemEntry.mock.calls[0][0] as Record<string, unknown>;
    expect(entry.text).toContain("Surface detached:");
    expect(entry.text).toContain("no longer apply");
  });

  it("wraps a skill load in the model-only instruction block", () => {
    // The skill body arrives in-stream as a tool result rather than in the base
    // prompt, which is what keeps the prompt prefix byte-stable mid-session.
    recordSurfaceChange({
      sessionKey: "agent:main:aa:1",
      surface: "easy-rider",
      event: "attached",
      instanceId: "ext-1",
      skill: "channel-easy-rider",
    });
    const entry = appendSystemEntry.mock.calls[0][0] as Record<string, unknown>;
    expect(entry.text).toContain("[e:INSTRUCTIONS]");
    expect(entry.text).toContain('skills_load(skill: "channel-easy-rider")');
    expect(entry.text).toContain("[/e:INSTRUCTIONS]");
  });

  it("lets the caller override the text and the identity", () => {
    recordSurfaceChange({
      sessionKey: "agent:main:aa:1",
      surface: "voice",
      event: "attached",
      instanceId: "call-1",
      text: "Call started.",
      idempotencyKey: "voice-start:call-1",
      rollupKey: "voice:call-1",
    });
    const entry = appendSystemEntry.mock.calls[0][0] as Record<string, unknown>;
    expect(entry.text).toBe("Call started.");
    expect(entry.idempotencyKey).toBe("voice-start:call-1");
    expect(entry.rollupKey).toBe("voice:call-1");
  });
});

describe("the RPC-attachable set", () => {
  it("excludes voice, which attaches through its own session lifecycle", () => {
    expect([...RPC_ATTACHABLE_SURFACES].sort()).toEqual([
      "easy-rider",
      "forge",
      "site-assist",
      "webchat",
    ]);
    expect(RPC_ATTACHABLE_SURFACES.has("voice")).toBe(false);
  });
});
