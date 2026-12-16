import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/store.js";
import {
  ensureAuthProfileStore,
  getAuthStoreLoadError,
  loadAuthProfileStore,
  type AuthStoreLoadError,
} from "./provider-auth.js";

const GOOD_STORE = `${JSON.stringify({
  version: 1,
  profiles: {
    "anthropic:work": {
      type: "oauth",
      provider: "anthropic",
      access: "fixture-access", // secret-scan-ok: inert unit fixture
      refresh: "fixture-refresh", // secret-scan-ok: inert unit fixture
      expires: 4_102_444_800_000,
    },
  },
})}\n`;

describe("plugin-sdk/provider-auth getAuthStoreLoadError", () => {
  let agentDir: string;
  let authPath: string;
  const prevEnv: Record<string, string | undefined> = {};

  const setEnv = (key: string, value: string) => {
    prevEnv[key] = process.env[key];
    process.env[key] = value;
  };

  beforeEach(() => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-sdk-auth-load-error-"));
    authPath = path.join(agentDir, "auth-profiles.json");
    setEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
    setEnv("PLAYER_ONE_AGENT_DIR", agentDir);
    setEnv("PI_CODING_AGENT_DIR", agentDir);
  });

  afterEach(() => {
    // Clear any error recorded for this temp path before removing it.
    fs.rmSync(authPath, { recursive: true, force: true });
    loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    clearRuntimeAuthProfileStoreSnapshots();
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("reports EJSONPARSE for a corrupt or 0-byte auth store while keeping loadAuthProfileStore empty and untouched", () => {
    for (const payload of ["{ not valid json", ""]) {
      fs.writeFileSync(authPath, payload, "utf8");

      const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
      const err: AuthStoreLoadError | undefined = getAuthStoreLoadError();

      expect(store.profiles).toEqual({});
      expect(err).toMatchObject({ path: authPath, code: "EJSONPARSE" });
      expect(typeof err?.message).toBe("string");
      expect(err?.message.length).toBeGreaterThan(0);
      expect(fs.readFileSync(authPath, "utf8")).toBe(payload);
    }
  });

  it("reports the load error for an explicit agentDir via ensureAuthProfileStore", () => {
    fs.writeFileSync(authPath, "{ truncated", "utf8");

    const store = ensureAuthProfileStore(agentDir);
    const err = getAuthStoreLoadError(agentDir);

    expect(store.profiles).toEqual({});
    expect(err).toMatchObject({ path: authPath, code: "EJSONPARSE" });
  });

  it("reports unreadable errors (EISDIR and EACCES) without throwing", () => {
    // Real EISDIR (behaves identically under root and non-root).
    fs.mkdirSync(authPath, { recursive: true });
    const dirStore = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    expect(dirStore.profiles).toEqual({});
    expect(getAuthStoreLoadError()).toMatchObject({ path: authPath, code: "EISDIR" });
    fs.rmSync(authPath, { recursive: true, force: true });

    // Simulated EACCES (deterministic even when running as root in a container).
    fs.writeFileSync(authPath, GOOD_STORE, "utf8");
    const realReadFileSync = fs.readFileSync.bind(fs);
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((
      target: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (typeof target === "string" && path.resolve(target) === path.resolve(authPath)) {
        const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return (realReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync);
    try {
      const eaccesStore = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
      expect(eaccesStore.profiles).toEqual({});
      expect(getAuthStoreLoadError()).toMatchObject({ path: authPath, code: "EACCES" });
    } finally {
      spy.mockRestore();
    }
  });

  it("treats a missing auth store as a plain empty store with no load error and clears prior errors", () => {
    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    expect(store.profiles).toEqual({});
    expect(getAuthStoreLoadError()).toBeUndefined();

    // A previously recorded error clears once the damaged file is removed.
    fs.writeFileSync(authPath, "{ corrupt", "utf8");
    loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    expect(getAuthStoreLoadError()?.code).toBe("EJSONPARSE");

    fs.rmSync(authPath, { force: true });
    const afterRemove = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    expect(afterRemove.profiles).toEqual({});
    expect(getAuthStoreLoadError()).toBeUndefined();
  });

  it("loads a good auth store with no load error and clears a prior error once repaired", () => {
    fs.writeFileSync(authPath, "{ corrupt", "utf8");
    loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    expect(getAuthStoreLoadError()?.code).toBe("EJSONPARSE");

    fs.writeFileSync(authPath, GOOD_STORE, "utf8");
    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });

    expect(getAuthStoreLoadError()).toBeUndefined();
    expect(store.profiles["anthropic:work"]).toMatchObject({
      type: "oauth",
      provider: "anthropic",
    });
  });
});
