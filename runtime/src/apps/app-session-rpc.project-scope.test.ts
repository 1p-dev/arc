import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { appConnectionMark } from "../gateway/server/ws-connection/app-credential-connect.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { createAppCredentialStore } from "./app-credential.js";
import { APP_INVALID_PROJECT_CODE, APPS_SESSION_MINT_METHOD, createAppSessionHandlers } from "./app-session-rpc.js";
import { PROJECT_A } from "./apps.test-helpers.js";
import type { AppEntry, AppRef } from "./types.js";

/**
 * Every app credential is scoped to the project it was opened in (decision D-eb4868af24c2, 23 Nov 2026): the one the
 * operator's page names for an Arc app, the Default Project when it names none, and never one the store does not
 * hold. The connection's mark carries it, which is what the project fence reads.
 */

const LIVE: AppRef = { source: "arc", name: "arc-live" };
const UNKNOWN_PROJECT = "cccccccc-0000-4000-8000-00000000000c";

const operatorPage = {
  connect: {
    minProtocol: 1,
    maxProtocol: 1,
    role: "operator",
    scopes: ["operator.admin"],
    client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
    device: { id: "device-1", publicKey: "k", signature: "s", signedAt: 1, nonce: "n" },
  },
} as GatewayClient;

function setup() {
  const sessions = createAppCredentialStore({ now: () => 10_000, startSweep: () => () => undefined });
  const entry: AppEntry = {
    ref: LIVE,
    key: "arc/arc-live",
    ok: true,
    trust: "arc",
    manifest: { name: "arc-live", title: "Arc live", description: "The arc, live.", places: ["page"] },
  };
  const getApp = vi.fn(async () => entry);
  const projectExists = vi.fn((projectId: string) => projectId === PROJECT_A);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const handlers = createAppSessionHandlers({ sessions: () => sessions, getApp, projectExists, log });
  async function mint(params: Record<string, unknown>) {
    let result: { ok: boolean; payload?: unknown; error?: { details?: unknown } } | undefined;
    await handlers[APPS_SESSION_MINT_METHOD]?.({
      params,
      client: operatorPage,
      respond: (ok: boolean, payload?: unknown, error?: { details?: unknown }) => {
        result = { ok, payload, error };
      },
    } as never);
    return result!;
  }
  return { sessions, mint, getApp };
}

describe("an app credential's project scope", () => {
  it("is the project the page names, and the mark carries it", async () => {
    const { sessions, mint } = setup();
    const result = await mint({ source: "arc", name: "arc-live", projectId: PROJECT_A });
    const record = sessions.get((result.payload as { credential: string }).credential);
    expect(record?.scopeProjectId).toBe(PROJECT_A);
    expect(appConnectionMark(record!)).toEqual({
      source: "arc",
      name: "arc-live",
      scopeProjectId: PROJECT_A,
      title: record!.title,
      credential: record!.credential, // secret-scan-ok -- the wire field, not a value
      // The page that minted it holds owner authority, so the app does too (`appActsAsOwner`).
      mintedByOwner: true,
    });
  });

  it("is the Default Project when the page names none", async () => {
    const { sessions, mint } = setup();
    const result = await mint({ source: "arc", name: "arc-live" });
    expect(sessions.get((result.payload as { credential: string }).credential)?.scopeProjectId).toBe(
      DEFAULT_PROJECT_ID,
    );
  });

  it("refuses a project the store does not hold, or one that is not a project id, and mints nothing", async () => {
    const { sessions, mint, getApp } = setup();
    for (const projectId of [UNKNOWN_PROJECT, "all", "Project A", "", null, 7]) {
      const result = await mint({ source: "arc", name: "arc-live", projectId });
      expect(result.ok, String(projectId)).toBe(false);
      expect(result.error?.details, String(projectId)).toEqual({ code: APP_INVALID_PROJECT_CODE });
    }
    expect(sessions.size()).toBe(0);
    expect(getApp).not.toHaveBeenCalled();
  });

  it("is a project's app's own project, whatever the mint was told", () => {
    const sessions = createAppCredentialStore({ now: () => 1, startSweep: () => () => undefined });
    const record = sessions.mint({
      ref: { source: "project", projectId: PROJECT_A, name: "notes" },
      title: "Notes",
      scopeProjectId: UNKNOWN_PROJECT,
    });
    expect(record.scopeProjectId).toBe(PROJECT_A);
    expect(appConnectionMark(record)).toMatchObject({ projectId: PROJECT_A, scopeProjectId: PROJECT_A });
  });
});
