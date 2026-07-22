import * as nodePath from "path";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { getWorkspacesDir, workspaceStatePath } from "../openclaw-paths.js";

import { getBuildInfo } from "../build-info.js";
import { ensureGatewayWarmup, getGatewayWarmupState } from "../gateway-warmup.js";
import { clearUpdateGate, readUpdateStatus } from "../update-gate.js";

/**
 * Register the health / readiness / onboarding / update RPCs:
 *   - onboarding.status — has the operator completed first-run setup?
 *     (cached on `globalThis.__onboardingDone` once true; before that,
 *     re-reads workspace-state.json each call so a mid-pod-life
 *     completion is observed without a gateway restart)
 *   - update.status — read update-db.json off disk so the UI can render a
 *     blocking modal. Never mutates.
 *   - update.clear — explicit operator exit from the reduced update site.
 *     Records a deferred terminal outcome before releasing the gate.
 *   - health.ready — Kubernetes readiness probe target; kicks the
 *     gateway warmup if idle, then reports current warmup state + uptime
 *
 * `update.status` reads the boot-time-captured main workspace + plugin
 * version from `globalThis.__updateGateMainWorkspace` /
 * `__updateGateCurrentVersion`, falling back to ~/.openclaw +
 * `getBuildInfo().version` if the gate didn't run.
 *
 * The agent records every terminal walkthrough through `site_admin`, including
 * partial results. The UI's explicit Continue action uses `update.clear` so an
 * operator can always return to the full site while follow-up work remains.
 */
export function registerStatusRpcs(api: OpenClawPluginApi): void {
  // --- Onboarding status (cached -- instant response) ---

  api.registerGatewayMethod("onboarding.status", async ({ respond }: any) => {
    // While not yet onboarded, re-read workspace-state.json on every call
    // so a completion mid-pod-life is observed without a gateway restart.
    // Once true, the flag is sticky -- no further disk I/O.
    const g = globalThis as any;
    if (!g.__onboardingDone) {
      try {
        const fsSync = require("fs");
        const wsDir = nodePath.join(getWorkspacesDir(), "main");
        const statePath = workspaceStatePath(wsDir);
        const raw = fsSync.readFileSync(statePath, "utf-8");
        if (raw.includes('"setupCompletedAt"')) g.__onboardingDone = true;
      } catch { /* leave false */ }
    }
    respond(true, { onboarded: !!g.__onboardingDone });
  });

  // --- Update gate status (read-only; never re-runs the gate check) ---
  // The boot-time drop happens exactly once per gateway process. This RPC
  // just reads UPDATE.md + update-db.json off disk so the UI can render a
  // blocking modal without triggering any mutation.
  api.registerGatewayMethod("update.status", async ({ respond }: any) => {
    try {
      const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
        ?? nodePath.join(getWorkspacesDir(), "main");
      const currentVersion = (globalThis as any).__updateGateCurrentVersion as string | undefined
        ?? getBuildInfo().version;
      const status = await readUpdateStatus({ mainWorkspace: mainWs, currentVersion });
      respond(true, status);
    } catch (err: any) {
      respond(false, { message: err?.message ?? "update.status failed" });
    }
  });

  api.registerGatewayMethod("update.clear", async ({ respond }: any) => {
    try {
      const mainWs = (globalThis as any).__updateGateMainWorkspace as string | undefined
        ?? nodePath.join(getWorkspacesDir(), "main");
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
