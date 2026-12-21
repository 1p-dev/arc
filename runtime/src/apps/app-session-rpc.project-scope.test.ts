import { describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "../gateway/server-methods/types.js";
import { appConnectionMark } from "../gateway/server/ws-connection/app-credential-connect.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { createAppCredentialStore } from "./app-credential.js";
import {
  APP_INVALID_PROJECT_CODE,
  APP_SITE_WIDE_NOT_CONFIRMED_CODE,
  APPS_SESSION_MINT_METHOD,
  APPS_SESSION_RENEW_METHOD,
  createAppSessionHandlers,
  type AppSessionDeps,
} from "./app-session-rpc.js";
import { APP_SITE_WIDE_MINT_EVT } from "./apps-log.js";
import { PROJECT_A } from "./apps.test-helpers.js";
import type { AppEntry, AppPage, AppRef } from "./types.js";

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

function setup(overrides: Partial<AppSessionDeps> = {}) {
  const sessions = createAppCredentialStore({ now: () => 10_000, startSweep: () => () => undefined });
  const entry: AppEntry = {
    ref: LIVE,
    key: "arc/arc-live",
    ok: true,
    trust: "arc",
    manifest: { name: "arc-live", title: "Arc live", description: "The arc, live.", places: ["page"] },
  };
  const getApp = vi.fn(async (ref: AppRef) =>
    ref.source === "arc" && ref.name === "arc-live"
      ? entry
      : {
          ref,
          key: ref.source === "arc" ? `arc/${ref.name}` : `project/${ref.projectId}/${ref.name}`,
          ok: true as const,
          trust: ref.source,
          manifest: { name: ref.name, title: ref.name, description: "Test app", places: ["page" as const] },
        },
  );
  const projectExists = vi.fn((projectId: string) => projectId === PROJECT_A);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const handlers = createAppSessionHandlers({
    sessions: () => sessions,
    getApp,
    projectExists,
    log,
    isPretendProject: () => false,
    ...overrides,
  });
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
  async function renew(params: Record<string, unknown>) {
    let result: { ok: boolean; payload?: unknown; error?: { details?: unknown } } | undefined;
    await handlers[APPS_SESSION_RENEW_METHOD]?.({
      params,
      client: operatorPage,
      respond: (ok: boolean, payload?: unknown, error?: { details?: unknown }) => {
        result = { ok, payload, error };
      },
    } as never);
    return result!;
  }
  return { sessions, mint, renew, getApp, log };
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

describe("apps.session.mint reads site-wide scope strictly from stored apps.pages", () => {
  const OTHER: AppRef = { source: "arc", name: "other-app" };
  const pagesWithSiteWide = (scope: "site" | "project" = "site", ref: AppRef = LIVE): AppPage[] => [
    {
      id: "dashboard",
      title: "Dashboard",
      onMenu: true,
      items: [
        { id: "overview", title: "Overview", scope, what: { kind: "app", ref } },
        { id: "home", title: "Home", scope: "site", what: { kind: "arc", page: "dashboard" } },
      ],
    },
  ];

  it("records siteWide on credential and mark when stored page item has scope: site for the minted app, and logs it", async () => {
    const { sessions, mint, log } = setup({ readPages: () => pagesWithSiteWide("site", LIVE) });
    const result = await mint({
      source: "arc",
      name: "arc-live",
      projectId: PROJECT_A,
      pageId: "dashboard",
      itemId: "overview",
    });
    expect(result.ok).toBe(true);
    const payload = result.payload as { ok: true; credential: string; siteWide?: boolean };
    expect(payload.siteWide).toBe(true);
    const record = sessions.get(payload.credential);
    expect(record?.siteWide).toBe(true);
    expect(record?.siteWidePageId).toBe("dashboard");
    expect(record?.siteWideItemId).toBe("overview");
    expect(appConnectionMark(record!)).toMatchObject({
      siteWide: true,
      siteWidePageId: "dashboard",
      siteWideItemId: "overview",
    });
    expect(log.info).toHaveBeenCalledWith({
      evt: APP_SITE_WIDE_MINT_EVT,
      app: "arc/arc-live",
      pageId: "dashboard",
      itemId: "overview",
    });
    // Ensure no credential or instanceId leaks into log calls.
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(payload.credential);
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(record!.instanceId);
  });

  it("ignores frame/request claims of siteWide when no matching stored site-wide item exists", async () => {
    const { sessions, mint } = setup({ readPages: () => pagesWithSiteWide("project", LIVE) });
    // Forged params with no pageId/itemId.
    const noItem = await mint({ source: "arc", name: "arc-live", siteWide: true, allProjects: true, scope: "site" });
    const rec1 = sessions.get((noItem.payload as { credential: string }).credential);
    expect(rec1?.siteWide).toBeUndefined();
    expect(appConnectionMark(rec1!).siteWide).toBeUndefined();

    // Stored item has scope: "project".
    const projectScoped = await mint({
      source: "arc",
      name: "arc-live",
      pageId: "dashboard",
      itemId: "overview",
      siteWide: true,
    });
    const rec2 = sessions.get((projectScoped.payload as { credential: string }).credential);
    expect(rec2?.siteWide).toBeUndefined();

    // Stored item is an arc page, not an app.
    const arcItem = await mint({
      source: "arc",
      name: "arc-live",
      pageId: "dashboard",
      itemId: "home",
      siteWide: true,
    });
    const rec3 = sessions.get((arcItem.payload as { credential: string }).credential);
    expect(rec3?.siteWide).toBeUndefined();
  });

  it("refuses siteWide when the stored site-wide item belongs to a different app", async () => {
    const { sessions, mint } = setup({ readPages: () => pagesWithSiteWide("site", OTHER) });
    const result = await mint({
      source: "arc",
      name: "arc-live",
      pageId: "dashboard",
      itemId: "overview",
      siteWide: true,
    });
    const record = sessions.get((result.payload as { credential: string }).credential);
    expect(record?.siteWide).toBeUndefined();
    expect(appConnectionMark(record!).siteWide).toBeUndefined();
  });

  it("refuses siteWide mint without one-time confirmation for a downloaded app or pretend project, and allows once confirmed", async () => {
    const external = setup({
      readPages: () => pagesWithSiteWide("site", LIVE),
      isThisInstallations: () => false,
      hasSiteWideConfirm: () => false,
    });
    const extRefused = await external.mint({
      source: "arc",
      name: "arc-live",
      pageId: "dashboard",
      itemId: "overview",
    });
    expect(extRefused.ok).toBe(true);
    expect(extRefused.payload).toMatchObject({
      ok: false,
      code: APP_SITE_WIDE_NOT_CONFIRMED_CODE,
      reason: "external_app",
    });
    expect(external.sessions.size()).toBe(0);

    const extConfirmed = setup({
      readPages: () => pagesWithSiteWide("site", LIVE),
      isThisInstallations: () => false,
      hasSiteWideConfirm: () => true,
    });
    const extOk = await extConfirmed.mint({
      source: "arc",
      name: "arc-live",
      pageId: "dashboard",
      itemId: "overview",
    });
    expect((extOk.payload as { ok: boolean; siteWide?: boolean }).ok).toBe(true);
    expect((extOk.payload as { siteWide?: boolean }).siteWide).toBe(true);

    const pretend = setup({
      readPages: () => pagesWithSiteWide("site", LIVE),
      isPretendProject: (id) => id === PROJECT_A,
      hasSiteWideConfirm: () => false,
    });
    const pretendRefused = await pretend.mint({
      source: "arc",
      name: "arc-live",
      projectId: PROJECT_A,
      pageId: "dashboard",
      itemId: "overview",
    });
    expect(pretendRefused.payload).toMatchObject({
      ok: false,
      code: APP_SITE_WIDE_NOT_CONFIRMED_CODE,
      reason: "pretend_project",
    });
    expect(pretend.sessions.size()).toBe(0);

    const pretendConfirmed = setup({
      readPages: () => pagesWithSiteWide("site", LIVE),
      isPretendProject: (id) => id === PROJECT_A,
      hasSiteWideConfirm: () => true,
    });
    const pretendOk = await pretendConfirmed.mint({
      source: "arc",
      name: "arc-live",
      projectId: PROJECT_A,
      pageId: "dashboard",
      itemId: "overview",
    });
    expect((pretendOk.payload as { ok: boolean; siteWide?: boolean }).siteWide).toBe(true);
  });

  it("revokes and ends a site-wide session on renew once the stored item leaves scope: site", async () => {
    let currentScope: "site" | "project" = "site";
    const { sessions, mint, renew } = setup({ readPages: () => pagesWithSiteWide(currentScope, LIVE) });
    const minted = await mint({
      source: "arc",
      name: "arc-live",
      projectId: PROJECT_A,
      pageId: "dashboard",
      itemId: "overview",
    });
    const mintedCred = (minted.payload as { credential: string }).credential;
    expect(sessions.isLive(mintedCred)).toBe(true);

    currentScope = "project";
    const renewed = await renew({ credential: mintedCred });
    expect(renewed.payload).toMatchObject({ ok: false, code: "ended" });
    expect(sessions.isLive(mintedCred)).toBe(false);
  });
});
