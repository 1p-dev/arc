import { useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";
import { AppsRequestError, type AppListRow } from "@/components/apps/apps-list-api";
import { APPS_CHANGED_EVENT } from "@/components/apps/apps-registry-api";
import { useProject } from "@/contexts/ProjectContext";
import type { GatewayClient } from "@/gateway/client";
import { useGateway } from "@/gateway/hooks";
import type { AppAddress } from "@/lib/app-routes";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";
import { pageAppRefKey, type PageItemWhat } from "./page-types";

/**
 * Client helpers for one-time whole-site confirmation (`apps.siteWide.confirm`, `ui.prefs` key `apps.siteWide`,
 * and `arc.target` pretend-project detection). Mirrors the runtime rules in `runtime/src/apps/site-wide-confirm.ts`:
 * - an app already recorded in `apps.siteWide` needs no second confirmation;
 * - an app from elsewhere (`trust` neither `"arc"` nor `"project"`) asks `"external_app"`;
 * - an app whose effective project is a pretend project asks `"pretend_project"`.
 */

export const APPS_SITE_WIDE_CONFIRM = "apps.siteWide.confirm";
export const APPS_SITE_WIDE_PREFS_KEY = "apps.siteWide";
export const SITE_WIDE_NOT_CONFIRMED_CODE = "site_wide_not_confirmed";

export type SiteWideConfirmReason = "external_app" | "pretend_project";

export type SiteWideConfirmPrompt = {
  reason: SiteWideConfirmReason;
  appRef: AppAddress;
  appTitle: string;
  projectName?: string;
};

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** Whether an app entry came from outside this installation (not `"arc"` or `"project"`). */
export function isExternalApp(app?: Pick<AppListRow, "trust"> | null): boolean {
  const trust = app?.trust?.trim();
  return Boolean(trust && trust !== "arc" && trust !== "project");
}

/**
 * Mirrors `runtime/src/apps/site-wide-confirm.ts` (`siteWideConfirmReason`) verbatim:
 * same inputs, same two reasons, same order (`external_app` first, then `pretend_project`).
 * The runtime's `site_wide_not_confirmed` refusal at mint remains the final word.
 */
export function siteWideConfirmReason(params: {
  ref: AppAddress;
  scopeProjectId: string;
  isThisInstallations: (ref: AppAddress) => boolean;
  isPretendProject: (projectId: string) => boolean;
}): SiteWideConfirmReason | null {
  if (!params.isThisInstallations(params.ref)) {
    return "external_app";
  }
  const effectiveProjectId = params.ref.source === "project" ? params.ref.projectId : params.scopeProjectId;
  if (params.isPretendProject(effectiveProjectId)) {
    return "pretend_project";
  }
  return null;
}

/** Reads a valid `SiteWideConfirmReason` from a runtime `site_wide_not_confirmed` refusal. */
export function readSiteWideConfirmReason(value: unknown): SiteWideConfirmReason {
  return value === "pretend_project" ? "pretend_project" : "external_app";
}

/** Parses confirmed app keys from a `ui.prefs.get` payload (`prefs["apps.siteWide"].confirmed`). */
export function readSiteWideConfirmedKeys(payload: unknown): Set<string> {
  const prefs = record(record(payload).prefs);
  const confirmed = record(record(prefs[APPS_SITE_WIDE_PREFS_KEY]).confirmed);
  const keys = new Set<string>();
  for (const [key, entry] of Object.entries(confirmed)) {
    const row = record(entry);
    if (
      key.length > 0 &&
      row.appKey === key &&
      typeof row.confirmedAt === "string" &&
      row.confirmedAt.length > 0 &&
      typeof row.deviceId === "string" &&
      row.deviceId.trim().length > 0
    ) {
      keys.add(key);
    }
  }
  return keys;
}

export async function fetchSiteWideConfirmedKeys(
  gateway: Pick<GatewayClient, "request">,
): Promise<Set<string>> {
  try {
    const res = await gateway.request("ui.prefs.get", {});
    return res.ok ? readSiteWideConfirmedKeys(res.payload) : new Set();
  } catch {
    return new Set();
  }
}

export async function isProjectPretend(
  gateway: Pick<GatewayClient, "request">,
  projectId: string,
): Promise<boolean> {
  try {
    const res = await gateway.request("arc.target", { projectId });
    const payload = record(res.payload);
    return res.ok && payload.ok === true && payload.pretend === true;
  } catch {
    return false;
  }
}

/** Records the operator's one-time whole-site confirmation for `ref` via `apps.siteWide.confirm`. */
export async function confirmAppSiteWide(
  gateway: Pick<GatewayClient, "request">,
  ref: AppAddress,
): Promise<void> {
  const res = await gateway.request(APPS_SITE_WIDE_CONFIRM, { ref });
  const payload = record(res.payload);
  if (!res.ok) {
    throw new AppsRequestError(res.error?.message || "Arc could not record the whole-site confirmation.");
  }
  if (payload.ok === false) {
    throw new AppsRequestError(text(payload.message) || "Arc could not record the whole-site confirmation.");
  }
}

export async function resolveSiteWideConfirmPrompt(params: {
  gateway: Pick<GatewayClient, "request">;
  what: PageItemWhat;
  app?: Pick<AppListRow, "title" | "trust"> | null;
  fallbackTitle: string;
  currentProjectId?: string;
  projects: ReadonlyArray<{ id: string; name: string }>;
  confirmedKeys?: ReadonlySet<string>;
}): Promise<SiteWideConfirmPrompt | null> {
  if (params.what.kind !== "app") return null;
  const appRef = params.what.ref;
  const appKey = pageAppRefKey(appRef);
  const confirmed = params.confirmedKeys ?? (await fetchSiteWideConfirmedKeys(params.gateway));
  if (confirmed.has(appKey)) return null;

  const appTitle = params.app?.title || params.fallbackTitle || appRef.name;
  const scopeProjectId = params.currentProjectId || DEFAULT_PROJECT_ID;
  const effectiveProjectId = appRef.source === "project" ? appRef.projectId : scopeProjectId;
  const isThisInstall = !isExternalApp(params.app);
  const pretend = isThisInstall ? await isProjectPretend(params.gateway, effectiveProjectId) : false;
  const reason = siteWideConfirmReason({
    ref: appRef,
    scopeProjectId,
    isThisInstallations: () => isThisInstall,
    isPretendProject: () => pretend,
  });
  if (!reason) return null;
  if (reason === "pretend_project") {
    const projectName =
      params.projects.find((project) => project.id === effectiveProjectId)?.name || "Harness Testing";
    return { reason, appRef, appTitle, projectName };
  }
  return { reason, appRef, appTitle };
}

/**
 * Shared hook wiring one-time whole-site confirmation checks and `apps.siteWide.confirm` calls
 * for `AddTabDialog` and `EditPageSheet`. Keeps a local cache of confirmed keys invalidated on `apps.changed`.
 */
export function useWholeSiteConfirm(apps: readonly AppListRow[]) {
  const gateway = useGateway();
  const { scopeProjectId, lastProjectId, projects } = useProject();
  const confirmedCacheRef = useRef<Set<string> | null>(null);

  useEffect(() => {
    const clear = () => {
      confirmedCacheRef.current = null;
    };
    const offs = [
      gateway.on(APPS_CHANGED_EVENT, clear),
      gateway.onStatus((status) => {
        if (status === "connected") clear();
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [gateway]);

  const checkWholeSiteConfirm = useCallback(
    async (item: { what: PageItemWhat; title: string }): Promise<SiteWideConfirmPrompt | null> => {
      if (item.what.kind !== "app") return null;
      const appKey = pageAppRefKey(item.what.ref);
      const app = apps.find((entry) => entry.key === appKey) ?? null;
      if (confirmedCacheRef.current === null) {
        confirmedCacheRef.current = await fetchSiteWideConfirmedKeys(gateway);
      }
      return resolveSiteWideConfirmPrompt({
        gateway,
        what: item.what,
        app,
        fallbackTitle: item.title,
        currentProjectId: scopeProjectId || lastProjectId || DEFAULT_PROJECT_ID,
        projects,
        confirmedKeys: confirmedCacheRef.current,
      });
    },
    [apps, gateway, lastProjectId, projects, scopeProjectId],
  );

  const confirmWholeSite = useCallback(
    async (ref: AppAddress): Promise<boolean> => {
      try {
        await confirmAppSiteWide(gateway, ref);
        const key = pageAppRefKey(ref);
        if (confirmedCacheRef.current) {
          confirmedCacheRef.current.add(key);
        } else {
          confirmedCacheRef.current = new Set([key]);
        }
        return true;
      } catch (error) {
        toast.error(
          error instanceof Error && error.message
            ? error.message
            : "Could not confirm whole-site access.",
        );
        return false;
      }
    },
    [gateway],
  );

  return { checkWholeSiteConfirm, confirmWholeSite };
}
