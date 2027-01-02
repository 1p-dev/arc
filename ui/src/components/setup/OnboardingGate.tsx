/* eslint-disable react-refresh/only-export-components */
import { createContext, Suspense, useContext, useEffect, useState, type ReactNode } from "react";
import { Link, useInRouterContext, useLocation, useNavigate } from "react-router-dom";
import { Archive, ArrowLeft } from "lucide-react";
import { useGatewayReadiness, type GatewayReadiness } from "@/gateway/useGatewayReadiness";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import { GateScreen } from "@/components/setup/GateScreen";
import PageHeader from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { BACKUPS_ROUTE_DESCRIPTIONS } from "@/pages/backups/sections";

const ProvidersSection = lazyWithRetry(() =>
  import("@/components/settings/ProvidersSection").then((module) => ({
    default: module.ProvidersSection,
  })),
);

const RestoreTab = lazyWithRetry(() => import("@/pages/backups/restore/RestoreTab"));

export const PRE_ACCOUNT_RESTORE_PATH = "/admin/backups/restore";

/**
 * Only the full Restore page opens before an AI account is connected.
 * `/admin/backups/restore/chosen` stays closed (there is nothing here to merge into).
 */
export function isPreAccountRestorePath(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, "") || "/";
  return normalized === PRE_ACCOUNT_RESTORE_PATH;
}

export function isRouterPanelPath(pathname: string): boolean {
  return /^\/admin\/routers\/[^/]+$/.test(pathname.replace(/\/+$/, "") || "/");
}

function preAccountRestoreTarget(importId: string | null | undefined): string {
  return importId
    ? `${PRE_ACCOUNT_RESTORE_PATH}?import=${encodeURIComponent(importId)}`
    : PRE_ACCOUNT_RESTORE_PATH;
}

// ---------------------------------------------------------------------------
// Readiness context -- lifted above both the gates and the ConnectionManager so
// there is a single readiness probe shared by everyone (the manager needs it to
// drive the "verifying" phase; children read it via useReadiness()).
// ---------------------------------------------------------------------------

const ReadinessContext = createContext<GatewayReadiness>({
  loading: true,
  hasModels: null,
  hasPlugin: null,
  onboarded: null,
  onboardingPending: false,
  canRestoreBeforeAccount: false,
  pendingRestoreImportId: null,
  error: null,
  recheck: () => {},
  forceSetup: () => {},
});

export function useReadiness(): GatewayReadiness {
  return useContext(ReadinessContext);
}

export function ReadinessProvider({ children }: { children: ReactNode }) {
  const readiness = useGatewayReadiness();
  return <ReadinessContext.Provider value={readiness}>{children}</ReadinessContext.Provider>;
}

// ---------------------------------------------------------------------------
// Gate -- once the runtime is connected, decide between the readiness probe
// (handled as the "verifying" phase by ConnectionManager), provider setup, and
// the app. While the probe is in flight we render nothing; the manager's
// overlay covers the gap so we don't mount the whole app behind it.
// ---------------------------------------------------------------------------

export function OnboardingGate({ children }: { children: ReactNode }) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return <OnboardingGateWithRouter>{children}</OnboardingGateWithRouter>;
  }
  const pathname = typeof window !== "undefined" ? window.location.pathname : "/";
  return (
    <OnboardingGateInner pathname={pathname} preferProviderSetup={false} inRouter={false}>
      {children}
    </OnboardingGateInner>
  );
}

function OnboardingGateWithRouter({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const readiness = useReadiness();
  const state = location.state as { preferProviderSetup?: unknown } | null;
  const preferProviderSetup = state?.preferProviderSetup === true;
  const canRestore = readiness.hasModels === false && readiness.canRestoreBeforeAccount === true;
  const pendingImportId = canRestore ? (readiness.pendingRestoreImportId ?? null) : null;
  const shouldRedirectToPendingRestore =
    Boolean(pendingImportId) &&
    !preferProviderSetup &&
    !isPreAccountRestorePath(location.pathname) &&
    !isRouterPanelPath(location.pathname);

  // When a full restore without an AI account restarted with an unreleased hold
  // (or is still awaiting restart) and the owner lands on `/` (or reloads another
  // route), keep the browser URL on the Restore page for that import so reloads
  // stay on the restore result and Go live rather than falling back under the
  // provider setup screen.
  useEffect(() => {
    if (!shouldRedirectToPendingRestore || !pendingImportId) return;
    navigate(preAccountRestoreTarget(pendingImportId), { replace: true });
  }, [navigate, pendingImportId, shouldRedirectToPendingRestore]);

  return (
    <OnboardingGateInner
      pathname={location.pathname}
      preferProviderSetup={preferProviderSetup}
      inRouter
    >
      {children}
    </OnboardingGateInner>
  );
}

function PreAccountRestoreScreen({
  inRouter,
  pendingImportId,
  onGoLiveDone,
}: {
  inRouter: boolean;
  pendingImportId: string | null;
  onGoLiveDone: () => void;
}) {
  const [restoreFinished, setRestoreFinished] = useState(false);
  const linkClass =
    "inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground [@media(pointer:coarse)]:min-h-11";
  const linkContent = restoreFinished ? (
    "Connect a provider"
  ) : (
    <>
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />
      Connect a provider instead
    </>
  );

  return (
    <GateScreen
      className="page-backdrop px-4 pt-6 sm:px-[var(--page-gutter)] sm:pt-10"
      contentClassName="mx-auto my-0 self-start max-w-4xl space-y-6 pb-10"
    >
      <div data-pre-account-restore className="space-y-6">
        <nav aria-label={restoreFinished ? "Connect a provider" : "Back to provider setup"}>
          {inRouter ? (
            <Link
              to="/"
              state={{ preferProviderSetup: true }}
              data-restore-back-link
              className={linkClass}
            >
              {linkContent}
            </Link>
          ) : (
            <a href="/" data-restore-back-link className={linkClass}>
              {linkContent}
            </a>
          )}
        </nav>
        <PageHeader
          icon={Archive}
          title="Restore"
          description={BACKUPS_ROUTE_DESCRIPTIONS.restore}
          sectionBackLink={false}
        />
        <Suspense fallback={null}>
          <RestoreTab
            intent="restore"
            preAccount
            fallbackImportId={pendingImportId ?? undefined}
            onGoLiveDone={onGoLiveDone}
            onRestoreFinishedChange={setRestoreFinished}
          />
        </Suspense>
      </div>
    </GateScreen>
  );
}

function OnboardingGateInner({
  children,
  pathname,
  preferProviderSetup,
  inRouter,
}: {
  children: ReactNode;
  pathname: string;
  preferProviderSetup: boolean;
  inRouter: boolean;
}) {
  const readiness = useReadiness();
  const { loading, hasModels } = readiness;
  const [addDialogOpen, setAddDialogOpen] = useState(false);

  // Still probing -- ConnectionManager shows the "Checking runtime" card.
  if (loading || hasModels === null) {
    return null;
  }

  // No credentials configured -- for the signed-in owner/admin, either open the
  // standalone Restore page (no menus, ribbon, tabs, or help panel that would
  // lead nowhere before an account exists), or show provider setup with a quiet
  // path to Restore. Non-owners get provider setup only, with nothing new.
  if (hasModels === false || addDialogOpen) {
    if (isRouterPanelPath(pathname)) {
      return <>{children}</>;
    }
    const canRestore = readiness.canRestoreBeforeAccount === true;
    const pendingImportId = canRestore ? (readiness.pendingRestoreImportId ?? null) : null;
    const showPreAccountRestore =
      canRestore &&
      (isPreAccountRestorePath(pathname) || (Boolean(pendingImportId) && !preferProviderSetup));

    if (showPreAccountRestore) {
      return (
        <PreAccountRestoreScreen
          inRouter={inRouter}
          pendingImportId={pendingImportId}
          onGoLiveDone={readiness.recheck}
        />
      );
    }

    const restoreHref = preAccountRestoreTarget(pendingImportId);
    return (
      <GateScreen contentClassName={canRestore ? "max-w-4xl space-y-6" : "max-w-4xl"}>
        <Suspense fallback={null}>
          <ProvidersSection
            embedded
            firstRun
            onProviderAdded={readiness.recheck}
            onAddDialogOpenChange={setAddDialogOpen}
          />
          {canRestore ? (
            <div
              data-first-screen-restore
              className="flex flex-col items-center gap-3 text-center"
            >
              <p className="max-w-2xl text-sm text-muted-foreground">
                Moving from another Arc, or have a backup? Restore it before you connect an AI account.
              </p>
              <Button asChild variant="outline" size="sm">
                {inRouter ? (
                  <Link to={restoreHref} data-restore-backup-button>
                    <Archive className="h-4 w-4" aria-hidden="true" />
                    Restore a backup
                  </Link>
                ) : (
                  <a href={restoreHref} data-restore-backup-button>
                    <Archive className="h-4 w-4" aria-hidden="true" />
                    Restore a backup
                  </a>
                )}
              </Button>
            </div>
          ) : null}
        </Suspense>
      </GateScreen>
    );
  }

  // Credentials available -- render the app. Model choice is handled by the
  // router/catalogue path, not by onboarding-specific defaults.
  return <>{children}</>;
}
