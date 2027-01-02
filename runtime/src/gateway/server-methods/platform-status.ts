import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { expectOwnAccount, isOnFreeTrialOnly } from "../../agents/providers/player-one-plan-news.js";
import { resolveDefaultAgentWorkspaceDirSync } from "../../agents/registry/agent-workspace.js";
import { playerOneWorkspaceStatePath } from "../../canon/paths.js";
import { loadConfig } from "../../config/config.js";
import { isDevFakeProviderEnabled } from "../../dev-fake/gate.js";
import {
  isOnboardingDone,
  setOnboardingDone,
  updateGateCurrentVersion,
  updateGateMainWorkspace,
} from "../../infra/boot-state.js";
import { setOperatorLanguageHint } from "../../infra/operator-language.js";
import { setOperatorTimeZoneHint } from "../../infra/operator-time-zone.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getPlayerOneBuildInfo as getBuildInfo } from "../../platform/build-info.js";
import { ensureGatewayWarmup, getGatewayWarmupState, type GatewayWarmupHost } from "../../platform/gateway-warmup.js";
import { ensureOnboardingKickoffRouteReady } from "../../platform/onboarding-kickoff-route.js";
import { ensureOnboardingKickoff } from "../../platform/onboarding-kickoff.js";
import { declareWelcomeTools } from "../../platform/onboarding-welcome-tools.js";
import { startOwnAccountTurn } from "../../platform/own-account-connected.js";
import {
  clearUpdateGate,
  compareSemver,
  readUpdateStatus,
  skipUpdateGate,
  updateDbPath,
} from "../../update-gate/index.js";
import { resolvePlayerOneShippedUpdatesDir } from "../../update-gate/shipped-updates-dir.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * The platform status surface: `onboarding.status`, `onboarding.kickoff`,
 * `update.status`, `update.clear`, `update.skip`, `update.dev.preview` and
 * `health.ready`.
 *
 * Core handlers since plugin-migration chunk 23 (bodies verbatim from the
 * plugin's `rpc/status.ts`, the file chunk 14 left for this chunk). The
 * scopes are what they resolved to as plugin registrations: `update.*` is
 * ADMIN by prefix, the other three are the WRITE default (`method-scopes.ts`).
 *
 * `onboarding.status` and the `update.*` verbs read the boot-published
 * state in `src/infra/boot-state.ts`, written by the runtime's own boot
 * sequence (`src/gateway/player-one-boot.ts` -- the old `globalThis.__*` bridge
 * retired with the plugin's `boot/init.ts`, chunk 23).
 * The config the default workspace is resolved from is the runtime's cached
 * config rather than the plugin's load-time snapshot.
 *
 * `update.status` reads the update-db off disk so the UI can render a blocking
 * modal; its only write is minting this release's canonical walkthrough session
 * once. `update.clear` records a deferred terminal outcome before releasing the
 * gate; `update.skip` prepends the continuation reminder to main's AGENTS.md
 * first. `update.dev.preview` is dev-fake-only and never touches the real gate
 * database. `health.ready` is the readiness probe target: it kicks the warm-up
 * if idle and reports the warm-up state and uptime.
 */

const log = createSubsystemLogger("platform-status");

type DevUpdatePreview = {
  fromVersion: string;
  toVersion: string;
  workspace: string;
  pending: boolean;
  clearedReason: string | null;
};

function devPreview(): DevUpdatePreview | null {
  return (globalThis as any).__updateGateDevPreview ?? null;
}

function validPreviewVersion(value: unknown): value is string {
  return typeof value === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value);
}

function isDevUpdatePreviewEnabled(): boolean {
  return isDevFakeProviderEnabled();
}

/**
 * Register the health / readiness / onboarding / update RPCs:
 *   - onboarding.status — has the operator completed first-run setup?
 *     (cached in boot-state once true; before that,
 *     re-reads workspace-state.json each call so a mid-pod-life
 *     completion is observed without a runtime restart)
 *   - onboarding.kickoff — idempotently start or recover the fixed onboarding
 *     chat through a durable typed system-entry turn
 *   - update.status — read update-db.json off disk so the UI can render a
 *     blocking modal. The only write it can make is minting this release's
 *     canonical walkthrough session on first use; that is idempotent and the
 *     gate check itself never re-runs here.
 *   - update.clear — explicit operator exit from the reduced update site.
 *     Records a deferred terminal outcome before releasing the gate.
 *   - update.skip — durable UI deferral. Prepends the continuation reminder
 *     to main's AGENTS.md before releasing the gate.
 *   - update.dev.preview — dev-fake-only isolated update preview. It never
 *     touches the real gate database or main workspace.
 *   - health.ready — Kubernetes readiness probe target; kicks the
 *     runtime warmup if idle, then reports current warmup state + uptime
 *
 * `update.status` reads the boot-published main workspace + build version
 * from boot-state's update-gate target, falling back to the config-resolved
 * default agent workspace + `getBuildInfo().version` if boot didn't publish.
 *
 * The agent records every terminal walkthrough through `site_admin`, including
 * partial results. The UI's explicit Skip action uses `update.skip`, which
 * persists the main-agent reminder before the operator returns to the site.
 */
const defaultWorkspace = () => resolveDefaultAgentWorkspaceDirSync(loadConfig());

/**
 * Whether first-run operator onboarding is complete. Cached in boot-state once
 * true (no further disk I/O); before that, re-reads workspace-state.json so a
 * mid-process completion is observed without a restart. Shared by both the
 * `onboarding.status` RPC and the operator `hello-ok` snapshot.
 */
export function isOnboardingCompleted(): boolean {
  if (!isOnboardingDone()) {
    try {
      const statePath = playerOneWorkspaceStatePath(defaultWorkspace());
      const raw = fsSync.readFileSync(statePath, "utf-8");
      if (raw.includes('"setupCompletedAt"')) {
        setOnboardingDone(true);
      }
    } catch {
      /* leave false */
    }
  }
  return isOnboardingDone();
}

/**
 * Async counterpart to `isOnboardingCompleted()` for hot paths (`hello-ok`,
 * `onboarding.status`): returns immediately once `boot-state` records
 * completion, and otherwise reads the single `workspace-state.json` file
 * asynchronously without blocking the event loop or scanning directories.
 */
export async function isOnboardingCompletedAsync(): Promise<boolean> {
  if (!isOnboardingDone()) {
    try {
      const statePath = playerOneWorkspaceStatePath(defaultWorkspace());
      const raw = await fs.readFile(statePath, "utf-8");
      if (raw.includes('"setupCompletedAt"')) {
        setOnboardingDone(true);
      }
    } catch {
      /* leave false */
    }
  }
  return isOnboardingDone();
}

/** The warm-up host: readiness belongs to this process, which IS the runtime. */
const warmupHost: GatewayWarmupHost = { runtime: { process: { isGateway: true } }, logger: log };

export const platformStatusHandlers: GatewayRequestHandlers = {
  "onboarding.status": async ({ respond }) => {
    // While not yet onboarded, re-read workspace-state.json on every call
    // so a completion mid-pod-life is observed without a runtime restart.
    // Once true, the flag is sticky -- no further disk I/O.
    respond(true, { onboarded: await isOnboardingCompletedAsync() });
  },

  "onboarding.kickoff": async ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may trigger onboarding kickoff." });
      return;
    }
    if (isOnboardingCompleted()) {
      respond(true, { ensured: false, reason: "completed" });
      return;
    }
    const raw = params as { retry?: unknown; languageHint?: unknown; timezoneHint?: unknown } | undefined;
    const retry = raw?.retry === true;
    const languageCheck =
      typeof raw?.languageHint === "string" && raw.languageHint.trim()
        ? setOperatorLanguageHint(raw.languageHint)
        : undefined;
    const timezoneCheck =
      typeof raw?.timezoneHint === "string" && raw.timezoneHint.trim()
        ? setOperatorTimeZoneHint(raw.timezoneHint)
        : undefined;
    try {
      respond(
        true,
        await ensureOnboardingKickoff({
          retry,
          ensureRouteReady: () => ensureOnboardingKickoffRouteReady(),
          declareTools: () => declareWelcomeTools(),
          ...(languageCheck?.ok ? { languageHint: languageCheck.language } : {}),
          ...(timezoneCheck?.ok ? { timezoneHint: timezoneCheck.timeZone } : {}),
        }),
      );
    } catch (error) {
      log.warn(`onboarding kickoff failed: ${error instanceof Error ? error.message : String(error)}`);
      respond(false, {
        error: "onboarding_kickoff_failed",
        message: "Could not start onboarding yet",
      });
    }
  },

  /**
   * The "Add AI account" buttons of a chat: `opening` as they open the window, and without it when the window closes
   * and when the chat is opened, which starts the assistant's next turn once an account was connected. Answers whether
   * to offer the button; refused for a connection that may not add accounts, so the page draws none.
   */
  "onboarding.ownAccount": async ({ params, respond, client }) => {
    if (!isOwnerOperatorCaller(client)) {
      respond(false, { error: "owner_only", message: "Only an owner connection may add an AI account." });
      return;
    }
    const raw = params as { sessionKey?: unknown; opening?: unknown } | undefined;
    const sessionKey = typeof raw?.sessionKey === "string" ? raw.sessionKey.trim() : "";
    if (!sessionKey) {
      respond(false, { error: "invalid_request", message: "sessionKey is required." });
      return;
    }
    try {
      if (raw?.opening === true) {
        await expectOwnAccount(sessionKey);
      } else {
        await startOwnAccountTurn(sessionKey);
      }
      respond(true, { freeTrial: isOnFreeTrialOnly() });
    } catch (error) {
      log.warn(`own account news failed: ${error instanceof Error ? error.message : String(error)}`);
      respond(false, { error: "own_account_failed", message: "Could not tell the chat about the account yet." });
    }
  },

  // --- Update gate status (never re-runs the gate check) ---
  // The boot-time drop happens exactly once per runtime process. This RPC just
  // reads update-db.json off disk so the UI can render a blocking modal; the
  // sole mutation it can make is minting the canonical walkthrough session for
  // a pending release, once.
  "update.status": async ({ respond }) => {
    try {
      const preview = devPreview();
      if (preview) {
        respond(true, {
          pending: preview.pending,
          lastVersion: preview.fromVersion,
          currentVersion: preview.toVersion,
          clearedReason: preview.clearedReason,
          clearedOutcome: preview.pending ? null : "operator-deferred",
          disabledReason: null,
          pendingVersions: [preview.toVersion],
          // The preview never mounts a real chat, so it has no canonical
          // walkthrough session to hand the UI.
          walkthroughSessionKey: null,
          inProgress: null,
          devPreview: true,
        });
        return;
      }
      const mainWs = updateGateMainWorkspace() ?? defaultWorkspace();
      const currentVersion = updateGateCurrentVersion() ?? getBuildInfo().version;
      const status = await readUpdateStatus({
        mainWorkspace: mainWs,
        currentVersion,
        shippedUpdatesDir: resolvePlayerOneShippedUpdatesDir(),
        logger: log,
      });
      respond(true, status);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "update.status failed" });
    }
  },

  "update.clear": async ({ respond }) => {
    try {
      const mainWs = updateGateMainWorkspace() ?? defaultWorkspace();
      const currentVersion = updateGateCurrentVersion() ?? getBuildInfo().version;
      const reason = "operator-continued-to-site";
      const result = await clearUpdateGate({
        mainWorkspace: mainWs,
        currentVersion,
        clearedReason: reason,
        outcome: "operator-deferred",
      });
      log.info(
        `[update-gate] operator released reduced site outcome=operator-deferred lastVersion=${result.lastVersion}`,
      );
      respond(true, { ...result, clearedReason: reason });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "update.clear failed" });
    }
  },

  "update.skip": async ({ respond }) => {
    try {
      const preview = devPreview();
      if (preview?.pending) {
        const result = await skipUpdateGate({
          mainWorkspace: preview.workspace,
          currentVersion: preview.toVersion,
        });
        preview.pending = false;
        preview.clearedReason = "dev-preview-operator-skipped";
        respond(true, { ...result, devPreview: true });
        return;
      }
      const mainWs = updateGateMainWorkspace() ?? defaultWorkspace();
      const currentVersion = updateGateCurrentVersion() ?? getBuildInfo().version;
      const result = await skipUpdateGate({ mainWorkspace: mainWs, currentVersion });
      log.info(
        `[update-gate] operator skipped update ${result.fromVersion} -> ${result.lastVersion} ` +
          `outcome=operator-deferred alreadySkipped=${result.alreadySkipped}`,
      );
      respond(true, result);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "update.skip failed" });
    }
  },

  "update.dev.preview": async ({ params: rawParams, respond }) => {
    const params = rawParams as any;
    try {
      if (!isDevUpdatePreviewEnabled()) {
        respond(false, { message: "Update previews are available only in the dev test environment" });
        return;
      }

      const mainWs = updateGateMainWorkspace() ?? defaultWorkspace();
      const workspace = nodePath.join(mainWs, ".1p", "dev-update-preview");
      if (params?.action === "clear") {
        delete (globalThis as any).__updateGateDevPreview;
        await fs.rm(workspace, { recursive: true, force: true });
        respond(true, { ok: true, active: false });
        return;
      }

      const fromVersion = params?.fromVersion ?? "0.3.56";
      const toVersion = params?.toVersion ?? "0.3.87";
      if (
        !validPreviewVersion(fromVersion) ||
        !validPreviewVersion(toVersion) ||
        compareSemver(fromVersion, toVersion) >= 0
      ) {
        respond(false, { message: "Preview versions must be valid and increase from source to target" });
        return;
      }

      await fs.rm(workspace, { recursive: true, force: true });
      await fs.mkdir(nodePath.dirname(updateDbPath(workspace)), { recursive: true });
      await fs.writeFile(
        updateDbPath(workspace),
        `${JSON.stringify({ lastVersion: fromVersion, updatedAt: new Date().toISOString() }, null, 2)}\n`,
        "utf-8",
      );
      await fs.writeFile(nodePath.join(workspace, "AGENTS.md"), "# Isolated update preview\n", "utf-8");
      (globalThis as any).__updateGateDevPreview = {
        fromVersion,
        toVersion,
        workspace,
        pending: true,
        clearedReason: null,
      } satisfies DevUpdatePreview;
      respond(true, { ok: true, active: true, fromVersion, toVersion, reloadRequired: true });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "update.dev.preview failed" });
    }
  },

  // --- Readiness probe ---

  "health.ready": async ({ respond }) => {
    const state = getGatewayWarmupState();
    if (state.status === "idle") {
      void ensureGatewayWarmup(warmupHost);
    }
    const current = getGatewayWarmupState();
    respond(true, {
      ready: current.status === "ready",
      status: current.status,
      error: current.error ?? null,
      elapsedMs: current.elapsedMs ?? null,
      startedAt: current.startedAt ?? null,
      finishedAt: current.finishedAt ?? null,
      uptime: process.uptime(),
      memoryMB: Math.round(process.memoryUsage.rss() / 1024 / 1024),
    });
  },
};
