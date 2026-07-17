import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearStartupDegraded,
  getStartupDegradedState,
  markStartupDegraded,
} from "./startup-degraded.js";

describe("startup-degraded registry", () => {
  beforeEach(() => {
    clearStartupDegraded();
    // Quiet the subsystem logger's warn output during the test.
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    clearStartupDegraded();
    vi.restoreAllMocks();
  });

  it("reports not-degraded when nothing was marked", () => {
    const state = getStartupDegradedState();
    expect(state.active).toBe(false);
    expect(state.entries).toEqual([]);
  });

  it("records an entry and flips active true", () => {
    markStartupDegraded({
      code: "CONFIG_SANITIZED",
      message: "config was invalid; dropped 2 paths",
      detail: ["nope", "channels.whatsapp.dmPolicy"],
    });
    const state = getStartupDegradedState();
    expect(state.active).toBe(true);
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0].code).toBe("CONFIG_SANITIZED");
    expect(state.entries[0].detail).toEqual(["nope", "channels.whatsapp.dmPolicy"]);
  });

  it("records unavailable native vault references as degraded startup", () => {
    markStartupDegraded({
      code: "NATIVE_VAULT_REF_UNRESOLVED",
      message: "providers.groq.apiKey: native Easy Vault item is unavailable",
    });

    expect(getStartupDegradedState()).toMatchObject({
      active: true,
      entries: [
        {
          code: "NATIVE_VAULT_REF_UNRESOLVED",
        },
      ],
    });
  });

  it("dedupes identical code+message entries", () => {
    const entry = {
      code: "CHANNEL_SECRET_UNRESOLVED",
      message: "telegram botToken missing",
    } as const;
    markStartupDegraded(entry);
    markStartupDegraded(entry);
    markStartupDegraded(entry);
    expect(getStartupDegradedState().entries).toHaveLength(1);
  });

  it("keeps distinct messages as separate entries", () => {
    markStartupDegraded({ code: "CHANNEL_SECRET_UNRESOLVED", message: "telegram missing" });
    markStartupDegraded({ code: "CHANNEL_SECRET_UNRESOLVED", message: "slack missing" });
    expect(getStartupDegradedState().entries).toHaveLength(2);
  });

  it("returns cloned entries so callers cannot mutate registry state", () => {
    markStartupDegraded({ code: "CONFIG_SANITIZED", message: "x", detail: ["a"] });
    const state = getStartupDegradedState();
    state.entries[0].detail?.push("tampered");
    expect(getStartupDegradedState().entries[0].detail).toEqual(["a"]);
  });

  it("clears all state", () => {
    markStartupDegraded({ code: "CONFIG_SANITIZED", message: "x" });
    clearStartupDegraded();
    expect(getStartupDegradedState().active).toBe(false);
    // After clearing, a previously-deduped entry can be recorded again.
    markStartupDegraded({ code: "CONFIG_SANITIZED", message: "x" });
    expect(getStartupDegradedState().entries).toHaveLength(1);
  });
});
