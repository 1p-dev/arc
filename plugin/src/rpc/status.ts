import * as nodePath from "path";
import * as fs from "node:fs/promises";
import type { OpenClawPluginApi } from "easy/plugin-sdk";
import { workspaceStatePath } from "easy/plugin-sdk/easy-paths";
import { resolveDefaultAgentWorkspaceDirSync } from "easy/plugin-sdk/easy-agent-workspace";

import { getBuildInfo } from "easy/plugin-sdk/easy-platform";
import { ensureGatewayWarmup, getGatewayWarmupState } from "easy/plugin-sdk/easy-gateway-warmup";
import { clearUpdateGate, compareSemver, readUpdateStatus, skipUpdateGate, updateDbPath } from "easy/plugin-sdk/update-gate";
import { resolveShippedUpdatesDir } from "../updates.js";
import { ensureOnboardingKickoff } from "./onboarding-kickoff.js";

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
  return (process.env.EASY_DEV_FAKE_PROVIDER ?? "").trim() === "1";
}

/**
 * Register the health / readiness / onboarding / update RPCs:
 *   - onboarding.status — has the operator completed first-run setup?
 *     (cached on `globalThis.__onboardingDone` once true; before that,
 *     re-reads workspace-state.json each call so a mid-pod-life
 *     completion is observed without a gateway restart)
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
 *     gateway warmup if idle, then reports current warmup state + uptime
 *
 * `update.status` reads the boot-time-captured main workspace + plugin
 * version from `globalThis.__updateGateMainWorkspace` /
 * `__updateGateCurrentVersion`, falling back to ~/.openclaw +
 * `getBuildInfo().version` if the gate didn't run.
 *
 * The agent records every terminal walkthrough through `site_admin`, including
 * partial results. The UI's explicit Skip action uses `update.skip`, which
 * persists the main-agent reminder before the operator returns to the site.
 */
export function registerStatusRpcs(api: OpenClawPluginApi): void {
  const defaultWorkspace = () => resolveDefaultAgentWorkspaceDirSync(api.config);

  const onboardingCompleted = (): boolean => {
    const g = globalThis as any;
    if (!g.__onboardingDone) {
      try {
        const fsSync = require("fs");
        const statePath = workspaceStatePath(defaultWorkspace());
        const raw = fsSync.readFileSync(statePath, "utf-8");
        if (raw.includes('"setupCompletedAt"')) g.__onboardingDone = true;
      } catch { /* leave false */ }
    }
    return !!g.__onboardingDone;
  };

  // --- Onboarding status (cached -- instant response) ---

  api.registerGatewayMethod("onboarding.status", async ({ respond }: any) => {
    // While not yet onboarded, re-read workspace-state.json on every call
    // so a completion mid-pod-life is observed without a gateway restart.
    // Once true, the flag is sticky -- no further disk I/O.
    respond(true, { onboarded: onboardingCompleted() });
  });

  api.registerGatewayMethod("onboarding.kickoff", async ({ respond }: any) => {
    if (onboardingCompleted()) {
      respond(true, { ensured: false, reason: "completed" });
      return;
    }
    try {
      respond(true, await ensureOnboardingKickoff(api));
    } catch (error) {
      api.logger.warn(
        `onboarding kickoff failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      respond(false, {
        error: "onboarding_kickoff_failed",
        message: "Could not start onboarding yet",
      });
    }
  });

  // --- Update gate status (never re-runs the gate check) ---
  // The boot-time drop happens exactly once per gateway process. This RPC just
  // reads update-db.json off disk so the UI can render a blocking modal; the
  // sole mutation it can make is minting the canonical walkthrough session for
  // a pending release, once.
  api.registerGatewayMethod("update.status", async ({ respond }: any) => {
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
      const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
        ?? defaultWorkspace();
      const currentVersion = (globalThis as any).__updateGateCurrentVersion as string | undefined
        ?? getBuildInfo().version;
      const status = await readUpdateStatus({
        mainWorkspace: mainWs,
        currentVersion,
        shippedUpdatesDir: resolveShippedUpdatesDir(),
        logger: api.logger,
      });
      respond(true, status);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "update.status failed" });
    }
  });

  api.registerGatewayMethod("update.clear", async ({ respond }: any) => {
    try {
      const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
        ?? defaultWorkspace();
      const currentVersion = (globalThis as any).__updateGateCurrentVersion as string | undefined
        ?? getBuildInfo().version;
      const reason = "operator-continued-to-site";
      const result = await clearUpdateGate({
        mainWorkspace: mainWs,
        currentVersion,
        clearedReason: reason,
        outcome: "operator-deferred",
      });
      api.logger.info(
        `[update-gate] operator released reduced site outcome=operator-deferred lastVersion=${result.lastVersion}`,
      );
      respond(true, { ...result, clearedReason: reason });
    } catch (err: any) {
      respond(false, { message: err?.message ?? "update.clear failed" });
    }
  });

  api.registerGatewayMethod("update.skip", async ({ respond }: any) => {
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
      const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
        ?? defaultWorkspace();
      const currentVersion = (globalThis as any).__updateGateCurrentVersion as string | undefined
        ?? getBuildInfo().version;
      const result = await skipUpdateGate({ mainWorkspace: mainWs, currentVersion });
      api.logger.info(
        `[update-gate] operator skipped update ${result.fromVersion} -> ${result.lastVersion} ` +
          `outcome=operator-deferred alreadySkipped=${result.alreadySkipped}`,
      );
      respond(true, result);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "update.skip failed" });
    }
  });

  api.registerGatewayMethod("update.dev.preview", async ({ params, respond }: any) => {
    try {
      if (!isDevUpdatePreviewEnabled()) {
        respond(false, { message: "Update previews are available only in the dev test environment" });
        return;
      }

      const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
        ?? defaultWorkspace();
      const workspace = nodePath.join(mainWs, ".openclaw", "dev-update-preview");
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
  });

  // --- Readiness probe ---

  api.registerGatewayMethod("health.ready", async ({ respond }: any) => {
    const state = getGatewayWarmupState();
    if (state.status === "idle") {
      void ensureGatewayWarmup(api);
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
  });
}
