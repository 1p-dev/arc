/**
 * Real gateway dispatch tests (`handleGatewayRequest`) for the `updates.*` RPCs,
 * the `updates_status` read-only agent tool, and the `updates.status.changed`
 * broadcast scope guard.
 *
 * Proves:
 * - Only a direct owner operator connection (Arc UI or CLI with `operator.admin`)
 *   can set choices, dismiss the first-choice notice, trigger `checkNow`, or
 *   apply model list updates; agents, loopback backend tools, local runtime
 *   capabilities, API keys, software platform callers, Arc apps (even owner-
 *   minted), read/write-only operators, nodes, and null clients are all refused.
 * - `updates.previewModels` also requires `operator.admin` and direct owner
 *   operator access, and refuses while `needsChoice` is true or model checks
 *   are off.
 * - `updates.status` and the deferred `updates_status` tool are strictly read-
 *   only and never trigger outbound network requests.
 * - `updates.dismissChoicePrompt` writes only `<state>/updates/state.json` and
 *   leaves `1p.json` untouched; `updates.setPolicy` persists `update.*` cleanly,
 *   live-reloads the coordinator without restarting, and rejects hosted installs.
 * - `updates.status.changed` reaches read-bearing operators and stays off nodes
 *   and unscoped connections.
 */
import { generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppCredentialStore, type AppConnectionMark } from "../../apps/app-credential.js";
import { buildPublishedCatalogue, type IndexSource, sha256Hex } from "../../catalog/catalogue-format.js";
import {
  bundledCatalogue,
  catalogueSourceDir,
  currentCatalogue,
  readCatalogueSources,
  replaceCatalogue,
} from "../../catalog/catalogue-holder.js";
import { MODEL_CATALOGUE_REFRESH_ENV } from "../../catalog/catalogue-refresh.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, loadConfig } from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { UPDATES_STATUS_CHANGED_EVENT } from "../../updates/events.js";
import { UPDATES_URL_ENV } from "../../updates/latest-feed.js";
import { createUpdatesStatusTool } from "../../updates/status-tool.js";
import {
  createUpdatesCoordinator,
  setGatewayUpdatesCoordinatorForTests,
  type UpdatesCoordinator,
  type UpdatesStatusSnapshot,
} from "../../updates/update-coordinator.js";
import { eventProjectScopeOf } from "../event-project-scope.js";
import { projectScopeOf } from "../method-project-scope.js";
import { ADMIN_SCOPE, READ_SCOPE, resolveRequiredOperatorScopeForMethod, WRITE_SCOPE } from "../method-scopes.js";
import {
  PLATFORM_CALLER_EVENT_POLICY,
  PLATFORM_CALLER_READ_METHOD_POLICY,
  resolvePlatformCallerMethodTier,
} from "../platform-caller.js";
import { AGENT_TOOL_CLIENT_DISPLAY_NAME, GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { createGatewayBroadcaster, EVENT_SCOPE_GUARDS } from "../server-broadcast.js";
import { handleGatewayRequest } from "../server-methods.js";
import type { GatewayWsClient } from "../server/ws-types.js";
import type { GatewayClient } from "./types.js";
import {
  UPDATES_APPLY_MODELS_METHOD,
  UPDATES_CHECK_NOW_METHOD,
  UPDATES_DISMISS_CHOICE_PROMPT_METHOD,
  UPDATES_PREVIEW_MODELS_METHOD,
  UPDATES_SET_POLICY_METHOD,
  UPDATES_STATUS_METHOD,
} from "./updates.js";

const FEED_ORIGIN = "http://127.0.0.1:44120";
const LATEST_URL = `${FEED_ORIGIN}/latest.json`;
const MODELS_INDEX_URL = `${FEED_ORIGIN}/models/index.json`;

type Sources = { index: IndexSource; files: Map<string, unknown> };

function sourcesAt(revision: number): Sources {
  const sources = readCatalogueSources(catalogueSourceDir());
  const newsHistory = sources.index.newsHistory?.filter((item) => item.revision < revision);
  return {
    ...sources,
    index: { ...sources.index, revision, ...(newsHistory ? { newsHistory } : {}) },
  };
}

class SignedTestFeed {
  files = new Map<string, { status: number; body: string; etag?: string }>();
  requests: string[] = [];
  constructor(private readonly privateKey: KeyObject) {}

  sign(bytes: string): string {
    return `${sign(null, Buffer.from(bytes, "utf8"), this.privateKey).toString("base64")}\n`;
  }

  publish(params: { feedRevision: number; arcVersion: string; modelsSources: Sources }) {
    const publishedAt = "2026-12-25T12:00:00Z";
    const publishedModels = buildPublishedCatalogue(params.modelsSources.index, params.modelsSources.files);
    const arcBody = JSON.stringify({
      schemaVersion: 1,
      version: params.arcVersion,
      releasedAt: "2026-12-25",
      summary: `Arc ${params.arcVersion} release summary.`,
      releaseNotesUrl: `https://github.com/1p-dev/arc/releases/tag/v${params.arcVersion}`,
      minDockerEngine: "26.0.0",
      minDockerCompose: "2.26.0",
      requiresManualUpgrade: false,
      manualReason: null,
      deploy: null,
    });
    const arcSha = sha256Hex(arcBody);
    const arcUrl = `${FEED_ORIGIN}/arc/${params.arcVersion}.${arcSha.slice(0, 16)}.json`;
    const latestBody = JSON.stringify({
      schemaVersion: 1,
      revision: params.feedRevision,
      publishedAt,
      arc: { version: params.arcVersion, url: arcUrl, sha256: arcSha },
      models: {
        revision: params.modelsSources.index.revision,
        publishedAt,
        url: MODELS_INDEX_URL,
        sha256: sha256Hex(publishedModels.indexBytes),
        summary: "Model catalogue update",
      },
    });
    this.files.clear();
    this.files.set(LATEST_URL, { status: 200, body: latestBody, etag: `"rev-${params.feedRevision}"` });
    this.files.set(`${LATEST_URL}.sig`, { status: 200, body: this.sign(latestBody) });
    this.files.set(arcUrl, { status: 200, body: arcBody });
    this.files.set(MODELS_INDEX_URL, { status: 200, body: publishedModels.indexBytes });
    this.files.set(`${MODELS_INDEX_URL}.sig`, { status: 200, body: this.sign(publishedModels.indexBytes) });
    for (const provider of publishedModels.providers) {
      this.files.set(new URL(provider.url, MODELS_INDEX_URL).toString(), { status: 200, body: provider.bytes });
    }
  }

  fetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    this.requests.push(url);
    const entry = this.files.get(url);
    if (!entry) {
      return new Response("not found", { status: 404 });
    }
    return new Response(entry.body, { status: entry.status, headers: entry.etag ? { etag: entry.etag } : {} });
  };
}

function makeClient(
  opts: {
    id?: string;
    mode?: string;
    displayName?: string;
    role?: "operator" | "node";
    scopes?: string[];
    internal?: Record<string, unknown>;
  } = {},
): GatewayClient {
  return {
    connect: {
      role: opts.role ?? "operator",
      scopes: opts.scopes ?? [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE],
      client: {
        id: opts.id ?? GATEWAY_CLIENT_IDS.CONTROL_UI,
        mode: opts.mode ?? "webchat",
        displayName: opts.displayName,
        version: "1.0.0",
        platform: "web",
      },
    },
    ...(opts.internal ? { internal: opts.internal } : {}),
  } as unknown as GatewayClient;
}

type RpcResult = { ok: boolean; payload?: unknown; error?: { code?: string; message?: string; details?: unknown } };

async function dispatch(
  method: string,
  params: Record<string, unknown>,
  client: GatewayClient | null,
): Promise<RpcResult> {
  let result: RpcResult | undefined;
  await handleGatewayRequest({
    req: { type: "req", id: crypto.randomUUID(), method, params },
    client,
    isWebchatConnect: () => false,
    respond: (ok, payload, error) => {
      result = { ok, payload, error: error as RpcResult["error"] };
    },
    context: {
      chatAbortControllers: new Map(),
      dedupe: new Map(),
      broadcast: vi.fn(),
      logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as never,
  });
  if (!result) {
    throw new Error(`${method} did not respond`);
  }
  return result;
}

let tempRoot: string;
let configPath: string;
let updatesDir: string;
let catalogueDir: string;
let restoreCoordinator: (() => void) | null = null;
let coordinator: UpdatesCoordinator | null = null;
const mintedCredentials: string[] = [];

function mintApp(opts: {
  source: "arc" | "project";
  name: string;
  mintedByOwner: boolean;
  projectId?: string;
}): AppConnectionMark {
  const ref =
    opts.source === "arc"
      ? ({ source: "arc", name: opts.name } as const)
      : ({ source: "project", projectId: opts.projectId ?? "proj-1", name: opts.name } as const);
  const record = getAppCredentialStore().mint({
    ref,
    title: opts.name,
    mintedByOwner: opts.mintedByOwner,
    scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE],
  });
  mintedCredentials.push(record.credential);
  return {
    source: opts.source,
    name: record.ref.name,
    ...(opts.source === "project" ? { projectId: opts.projectId ?? "proj-1" } : {}),
    scopeProjectId: record.scopeProjectId,
    title: record.title,
    credential: record.credential,
    ...(opts.mintedByOwner ? { mintedByOwner: true as const } : {}),
  };
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-updates-rpc-"));
  configPath = path.join(tempRoot, "1p.json");
  updatesDir = path.join(tempRoot, "updates");
  catalogueDir = path.join(tempRoot, "catalog", "models");
  fs.writeFileSync(configPath, "{}\n", "utf8");
  replaceCatalogue(bundledCatalogue());
});

afterEach(() => {
  for (const cred of mintedCredentials.splice(0)) {
    getAppCredentialStore().revoke(cred);
  }
  restoreCoordinator?.();
  restoreCoordinator = null;
  coordinator?.stop();
  coordinator = null;
  replaceCatalogue(bundledCatalogue());
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

async function withTestConfigEnv(run: () => Promise<void>): Promise<void> {
  await withEnvAsync(
    {
      PLAYER_ONE_AGENT_FILES: "0",
      PLAYER_ONE_CONFIG_PATH: configPath,
      PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
      PLAYER_ONE_STATE_DIR: tempRoot,
      PLAYER_ONE_TEST_FAST: "1",
    },
    async () => {
      clearRuntimeConfigSnapshot();
      clearConfigCache();
      clearConfigSnapshotCache();
      try {
        await run();
      } finally {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
        clearConfigSnapshotCache();
      }
    },
  );
}

describe("updates.* gateway scope, project-scope, platform-caller, and broadcast registrations", () => {
  it("registers expected operator scopes, instance project scopes, platform-caller policies, and broadcast guards", () => {
    expect(resolveRequiredOperatorScopeForMethod(UPDATES_STATUS_METHOD)).toBe(READ_SCOPE);
    for (const adminMethod of [
      UPDATES_CHECK_NOW_METHOD,
      UPDATES_DISMISS_CHOICE_PROMPT_METHOD,
      UPDATES_SET_POLICY_METHOD,
      UPDATES_PREVIEW_MODELS_METHOD,
      UPDATES_APPLY_MODELS_METHOD,
    ]) {
      expect(resolveRequiredOperatorScopeForMethod(adminMethod), adminMethod).toBe(ADMIN_SCOPE);
      expect(resolvePlatformCallerMethodTier(adminMethod), adminMethod).toBeNull();
    }

    for (const method of [
      UPDATES_STATUS_METHOD,
      UPDATES_CHECK_NOW_METHOD,
      UPDATES_DISMISS_CHOICE_PROMPT_METHOD,
      UPDATES_SET_POLICY_METHOD,
      UPDATES_PREVIEW_MODELS_METHOD,
      UPDATES_APPLY_MODELS_METHOD,
    ]) {
      expect(projectScopeOf(method), method).toEqual({ scope: "instance" });
    }

    expect(PLATFORM_CALLER_READ_METHOD_POLICY[UPDATES_STATUS_METHOD]).toEqual({ decision: "keep" });
    expect(PLATFORM_CALLER_READ_METHOD_POLICY[UPDATES_PREVIEW_MODELS_METHOD]).toBeUndefined();
    expect(EVENT_SCOPE_GUARDS[UPDATES_STATUS_CHANGED_EVENT]).toEqual([READ_SCOPE]);
    expect(eventProjectScopeOf(UPDATES_STATUS_CHANGED_EVENT)).toBe("instance");
    expect(PLATFORM_CALLER_EVENT_POLICY[UPDATES_STATUS_CHANGED_EVENT]).toBe("keep");
  });

  it("broadcasts updates.status.changed only to read-bearing operators and never to nodes or unscoped clients", () => {
    function wsClient(role: "operator" | "node", scopes: string[]) {
      const socket = { bufferedAmount: 0, send: vi.fn(), close: vi.fn() };
      const client = {
        socket,
        connect: { role, scopes },
        connId: `conn-${role}-${scopes.join("+") || "none"}`,
      } as unknown as GatewayWsClient;
      return { client, socket };
    }

    const reader = wsClient("operator", [READ_SCOPE]);
    const writer = wsClient("operator", [WRITE_SCOPE]);
    const admin = wsClient("operator", [ADMIN_SCOPE]);
    const pairingOnly = wsClient("operator", ["operator.pairing"]);
    const node = wsClient("node", []);
    const spoofingNode = wsClient("node", [READ_SCOPE, ADMIN_SCOPE]);

    const { broadcast } = createGatewayBroadcaster({
      clients: new Set([
        reader.client,
        writer.client,
        admin.client,
        pairingOnly.client,
        node.client,
        spoofingNode.client,
      ]),
    });

    broadcast(UPDATES_STATUS_CHANGED_EVENT, { status: { needsChoice: true } }, { dropIfSlow: true });

    expect(reader.socket.send).toHaveBeenCalledTimes(1);
    expect(writer.socket.send).toHaveBeenCalledTimes(1);
    expect(admin.socket.send).toHaveBeenCalledTimes(1);
    expect(pairingOnly.socket.send).not.toHaveBeenCalled();
    expect(node.socket.send).not.toHaveBeenCalled();
    expect(spoofingNode.socket.send).not.toHaveBeenCalled();
  });
});

describe("updates.* real handleGatewayRequest consent boundary and owner flows", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");

  it("refuses every non-owner / indirect caller across all mutating RPCs and updates.previewModels while keeping updates.status and updates_status read-only", async () => {
    const feed = new SignedTestFeed(privateKey);
    feed.publish({ feedRevision: 1, arcVersion: "9.9.1", modelsSources: sourcesAt(bundledCatalogue().revision + 1) });

    await withTestConfigEnv(async () => {
      coordinator = createUpdatesCoordinator({
        fetch: feed.fetch,
        env: { [UPDATES_URL_ENV]: LATEST_URL },
        loadConfig: () => loadConfig(),
        isHosted: () => false,
        currentVersion: () => "4.1.0",
        publicKey: () => publicKey,
        updatesDir: () => updatesDir,
        catalogueDir: () => catalogueDir,
        allowInVitest: true,
      });
      restoreCoordinator = setGatewayUpdatesCoordinatorForTests(coordinator);

      const ownerApp = mintApp({ source: "arc", name: "arc-live", mintedByOwner: true });
      const projectApp = mintApp({ source: "project", name: "third-party", mintedByOwner: false });

      const agentTool = makeClient({
        id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        mode: "backend",
        displayName: AGENT_TOOL_CLIENT_DISPLAY_NAME,
        scopes: [ADMIN_SCOPE, READ_SCOPE],
      });
      const loopbackTool = makeClient({
        id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT,
        mode: "backend",
        scopes: [ADMIN_SCOPE, READ_SCOPE],
      });
      const localCap = makeClient({
        scopes: [ADMIN_SCOPE, READ_SCOPE],
        internal: { localRuntimeCapability: { capabilityId: "cap-1", sessionKey: "agent:main:aa:test" } },
      });
      const apiKeyClient = makeClient({
        scopes: [ADMIN_SCOPE, READ_SCOPE],
        internal: {
          apiKeyCaller: {
            keyId: "key-1",
            contactId: "c-1",
            displayName: "External key",
            scopes: [ADMIN_SCOPE, READ_SCOPE],
            allowedMethods: new Set([
              UPDATES_SET_POLICY_METHOD,
              UPDATES_DISMISS_CHOICE_PROMPT_METHOD,
              UPDATES_CHECK_NOW_METHOD,
              UPDATES_APPLY_MODELS_METHOD,
              UPDATES_PREVIEW_MODELS_METHOD,
            ]),
          },
        },
      });
      const platformCaller = makeClient({
        scopes: [ADMIN_SCOPE, READ_SCOPE],
        internal: {
          platformCaller: {
            actor: "product:fold",
            checkMethod: async () => ({ ok: true as const }),
          },
        },
      });
      const ownerAppClient = makeClient({
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE],
        internal: { app: ownerApp },
      });
      const projectAppClient = makeClient({
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE],
        internal: { app: projectApp },
      });
      const readOnlyOperator = makeClient({ scopes: [READ_SCOPE] });
      const writeOnlyOperator = makeClient({ scopes: [READ_SCOPE, WRITE_SCOPE] });
      const nodeClient = makeClient({ role: "node", scopes: [ADMIN_SCOPE, READ_SCOPE] });

      // updates.status works for owner UI, read-only operator, and agent tool; refused for node & unscoped.
      for (const allowed of [makeClient(), readOnlyOperator, agentTool]) {
        const res = await dispatch(UPDATES_STATUS_METHOD, {}, allowed);
        expect(res.ok).toBe(true);
        expect((res.payload as UpdatesStatusSnapshot).needsChoice).toBe(true);
      }
      expect((await dispatch(UPDATES_STATUS_METHOD, {}, nodeClient)).ok).toBe(false);
      expect((await dispatch(UPDATES_STATUS_METHOD, {}, makeClient({ scopes: [] }))).ok).toBe(false);

      // Deferred read-only agent tool `updates_status` returns status snapshot without fetching.
      const toolResult = await createUpdatesStatusTool().execute("call-1", {});
      const details = toolResult.details as { status?: UpdatesStatusSnapshot; guidance?: string };
      expect(details.status?.needsChoice).toBe(true);
      expect(details.status?.policy.models).toBe("auto");
      expect(details.status?.policy.pollingEnabled).toBe(true);
      expect(details.guidance).toContain("Only the owner");

      // Every non-owner / indirect caller is refused on all 4 mutating / check-now RPCs.
      const nonOwnerCallers: Array<[string, GatewayClient | null]> = [
        ["agentTool", agentTool],
        ["loopbackTool", loopbackTool],
        ["localCap", localCap],
        ["apiKeyClient", apiKeyClient],
        ["platformCaller", platformCaller],
        ["ownerAppClient", ownerAppClient],
        ["projectAppClient", projectAppClient],
        ["readOnlyOperator", readOnlyOperator],
        ["writeOnlyOperator", writeOnlyOperator],
        ["nodeClient", nodeClient],
        ["null", null],
      ];

      for (const [label, caller] of nonOwnerCallers) {
        const setRes = await dispatch(UPDATES_SET_POLICY_METHOD, { arc: "notify", models: "auto" }, caller);
        expect(setRes.ok, `setPolicy must refuse ${label}`).toBe(false);

        const dismissRes = await dispatch(UPDATES_DISMISS_CHOICE_PROMPT_METHOD, {}, caller);
        expect(dismissRes.ok, `dismissChoicePrompt must refuse ${label}`).toBe(false);

        const checkRes = await dispatch(UPDATES_CHECK_NOW_METHOD, {}, caller);
        expect(checkRes.ok, `checkNow must refuse ${label}`).toBe(false);

        const applyRes = await dispatch(UPDATES_APPLY_MODELS_METHOD, {}, caller);
        expect(applyRes.ok, `applyModels must refuse ${label}`).toBe(false);
      }

      // updates.previewModels refuses every non-owner caller as well (including read/write-only operators).
      for (const [label, caller] of nonOwnerCallers) {
        const prevRes = await dispatch(UPDATES_PREVIEW_MODELS_METHOD, {}, caller);
        expect(prevRes.ok, `previewModels must refuse ${label}`).toBe(false);
      }

      // Even the direct owner UI is refused with choice_required before choosing (zero fetches).
      const ownerUi = makeClient({ scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE] });
      const preChoiceCheck = await dispatch(UPDATES_CHECK_NOW_METHOD, {}, ownerUi);
      expect(preChoiceCheck.ok).toBe(false);
      expect(preChoiceCheck.error?.details).toMatchObject({ code: "choice_required" });

      const preChoicePreview = await dispatch(UPDATES_PREVIEW_MODELS_METHOD, {}, ownerUi);
      expect(preChoicePreview.ok).toBe(false);
      expect(preChoicePreview.error?.details).toMatchObject({ code: "choice_required" });

      const preChoiceApply = await dispatch(UPDATES_APPLY_MODELS_METHOD, {}, ownerUi);
      expect(preChoiceApply.ok).toBe(false);
      expect(preChoiceApply.error?.details).toMatchObject({ code: "choice_required" });

      // Zero outbound requests and zero config writes occurred from all refused attempts.
      expect(feed.requests).toEqual([]);
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({});
    });
  });

  it("lets the owner dismiss with × (state-only), save Turn both off, keep models auto on Arc-only config, switch to notify, preview in memory, and apply live", async () => {
    const feed = new SignedTestFeed(privateKey);
    const nextRev = bundledCatalogue().revision + 1;
    feed.publish({ feedRevision: 5, arcVersion: "9.9.2", modelsSources: sourcesAt(nextRev) });

    await withTestConfigEnv(async () => {
      coordinator = createUpdatesCoordinator({
        fetch: feed.fetch,
        env: { [UPDATES_URL_ENV]: LATEST_URL, PLAYER_ONE_DEPLOY: "compose" },
        loadConfig: () => loadConfig(),
        isHosted: () => false,
        currentVersion: () => "4.1.0",
        publicKey: () => publicKey,
        updatesDir: () => updatesDir,
        catalogueDir: () => catalogueDir,
        allowInVitest: true,
      });
      restoreCoordinator = setGatewayUpdatesCoordinatorForTests(coordinator);

      const ownerUi = makeClient({ scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE] });
      const readOperatorUi = makeClient({ scopes: [READ_SCOPE] });

      // Status reports installKind accurately ("compose").
      const initialStatus = await dispatch(UPDATES_STATUS_METHOD, {}, ownerUi);
      expect(initialStatus.ok).toBe(true);
      expect((initialStatus.payload as UpdatesStatusSnapshot).installKind).toBe("compose");

      // 1. Clicking × writes ONLY <state>/updates/state.json, leaves 1p.json untouched, makes 0 fetches.
      const dismissed = await dispatch(UPDATES_DISMISS_CHOICE_PROMPT_METHOD, {}, ownerUi);
      expect(dismissed.ok).toBe(true);
      expect((dismissed.payload as { status: UpdatesStatusSnapshot }).status).toMatchObject({
        needsChoice: true,
        showChoiceNotice: false,
        choicePromptDismissedCount: 1,
      });
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({});
      expect(fs.existsSync(path.join(updatesDir, "state.json"))).toBe(true);
      expect(feed.requests).toEqual([]);

      // 2. Incomplete initial choice is refused while needsChoice is true.
      const partial = await dispatch(UPDATES_SET_POLICY_METHOD, { arc: "notify" }, ownerUi);
      expect(partial.ok).toBe(false);

      // 3. Owner clicks "Turn both off": persists update.* in 1p.json, clears snooze, makes 0 fetches.
      const keptOff = await dispatch(UPDATES_SET_POLICY_METHOD, { keepBothOff: true }, ownerUi);
      expect(keptOff.ok).toBe(true);
      expect((keptOff.payload as { status: UpdatesStatusSnapshot }).status).toMatchObject({
        needsChoice: false,
        choicePromptDismissedCount: 0,
        policy: { arc: "off", models: "off", pollingEnabled: false },
      });
      const savedAfterOff = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
        update?: { arc?: string; models?: string; choiceSetAt?: string };
      };
      expect(savedAfterOff.update?.arc).toBe("off");
      expect(savedAfterOff.update?.models).toBe("off");
      expect(typeof savedAfterOff.update?.choiceSetAt).toBe("string");
      expect(feed.requests).toEqual([]);

      // 3b. Calling dismissChoicePrompt after a choice is already saved is a no-op.
      const postChoiceDismiss = await dispatch(UPDATES_DISMISS_CHOICE_PROMPT_METHOD, {}, ownerUi);
      expect(postChoiceDismiss.ok).toBe(true);
      expect((postChoiceDismiss.payload as { status: UpdatesStatusSnapshot }).status.choicePromptDismissedCount).toBe(
        0,
      );

      // 4. Owner later enables notify for both: persists to 1p.json and triggers live check immediately.
      const enabledNotify = await dispatch(UPDATES_SET_POLICY_METHOD, { arc: "notify", models: "notify" }, ownerUi);
      expect(enabledNotify.ok).toBe(true);
      await vi.waitFor(() => {
        expect(coordinator?.getStatus().pendingArc?.version).toBe("9.9.2");
        expect(coordinator?.getStatus().pendingModels?.revision).toBe(nextRev);
      });

      // 5. Direct owner UI previews pending models without writing catalogue cache (read-only operator refused).
      const readOnlyPreview = await dispatch(UPDATES_PREVIEW_MODELS_METHOD, {}, readOperatorUi);
      expect(readOnlyPreview.ok).toBe(false);

      const preview = await dispatch(UPDATES_PREVIEW_MODELS_METHOD, {}, ownerUi);
      expect(preview.ok).toBe(true);
      expect(preview.payload).toMatchObject({
        upToDate: false,
        availableRevision: nextRev,
        availableModelsDate: "2026-12-25T12:00:00Z",
      });
      expect(fs.existsSync(catalogueDir)).toBe(false);

      // 6. Concurrent partial updates.setPolicy calls merge inside the lock without clobbering each other.
      const [partArc, partModels] = await Promise.all([
        dispatch(UPDATES_SET_POLICY_METHOD, { arc: "off" }, ownerUi),
        dispatch(UPDATES_SET_POLICY_METHOD, { models: "notify" }, ownerUi),
      ]);
      expect(partArc.ok).toBe(true);
      expect(partModels.ok).toBe(true);
      const mergedAfterPartial = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
        update?: { arc?: string; models?: string };
      };
      expect(mergedAfterPartial.update?.arc).toBe("off");
      expect(mergedAfterPartial.update?.models).toBe("notify");

      // 7. Owner applies pending models live.
      const applied = await dispatch(UPDATES_APPLY_MODELS_METHOD, {}, ownerUi);
      expect(applied.ok).toBe(true);
      expect(applied.payload).toMatchObject({
        applied: true,
        revision: nextRev,
      });
      expect(currentCatalogue().revision).toBe(nextRev);

      // 8. When config only has update.arc (no models saved), updating arc preserves models as "auto".
      fs.writeFileSync(configPath, `${JSON.stringify({ update: { arc: "notify" } })}\n`, "utf8");
      clearRuntimeConfigSnapshot();
      clearConfigCache();
      clearConfigSnapshotCache();
      const arcOnlyUpdate = await dispatch(UPDATES_SET_POLICY_METHOD, { arc: "off" }, ownerUi);
      expect(arcOnlyUpdate.ok).toBe(true);
      const savedArcOnly = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
        update?: { arc?: string; models?: string };
      };
      expect(savedArcOnly.update?.arc).toBe("off");
      expect(savedArcOnly.update?.models).toBe("auto");
    });
  });

  it("refuses updates.setPolicy on hosted installations with hosted_managed and leaves 1p.json untouched", async () => {
    const feed = new SignedTestFeed(privateKey);
    await withTestConfigEnv(async () => {
      coordinator = createUpdatesCoordinator({
        fetch: feed.fetch,
        env: { [UPDATES_URL_ENV]: LATEST_URL },
        loadConfig: () => loadConfig(),
        isHosted: () => true,
        currentVersion: () => "4.1.0",
        publicKey: () => publicKey,
        updatesDir: () => updatesDir,
        catalogueDir: () => catalogueDir,
        allowInVitest: true,
      });
      restoreCoordinator = setGatewayUpdatesCoordinatorForTests(coordinator);

      const ownerUi = makeClient({ scopes: [ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE] });
      const res = await dispatch(UPDATES_SET_POLICY_METHOD, { arc: "off", models: "off" }, ownerUi);
      expect(res.ok).toBe(false);
      expect(res.error?.details).toMatchObject({ code: "hosted_managed" });
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual({});

      // Hosted checkNow still reads latest.json when PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off without fetching models.
      feed.publish({ feedRevision: 9, arcVersion: "9.9.9", modelsSources: sourcesAt(bundledCatalogue().revision + 1) });
      restoreCoordinator();
      coordinator.stop();
      coordinator = createUpdatesCoordinator({
        fetch: feed.fetch,
        env: { [UPDATES_URL_ENV]: LATEST_URL, [MODEL_CATALOGUE_REFRESH_ENV]: "off" },
        loadConfig: () => loadConfig(),
        isHosted: () => true,
        currentVersion: () => "4.1.0",
        publicKey: () => publicKey,
        updatesDir: () => updatesDir,
        catalogueDir: () => catalogueDir,
        allowInVitest: true,
      });
      restoreCoordinator = setGatewayUpdatesCoordinatorForTests(coordinator);

      const envOffCheck = await dispatch(UPDATES_CHECK_NOW_METHOD, {}, ownerUi);
      expect(envOffCheck.ok).toBe(true);
      expect(feed.requests).toEqual([LATEST_URL, `${LATEST_URL}.sig`]);
      expect(currentCatalogue().revision).toBe(bundledCatalogue().revision);
    });
  });
});
