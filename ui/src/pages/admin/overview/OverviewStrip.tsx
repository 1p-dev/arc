import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { ConnectionStatus } from "@/gateway/types";
import { useGatewayStatus, useServerInfo } from "@/gateway/hooks";
import { useJobsApi } from "@/gateway/jobsApi";
import { useSiteName } from "@/contexts/SiteSettingsContext";
import { Skeleton } from "@/components/ui/skeleton";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";

/** The runtime's version read: waiting, answered (maybe with nothing to say), or failed. */
type VersionRead = { kind: "loading" } | { kind: "ready"; version: string | undefined } | { kind: "error" };

const CONNECTING: ReadonlySet<ConnectionStatus> = new Set(["connecting", "challenge", "authenticating", "reconnecting"]);

/** The runtime's state in words, with its dot's tone. */
function runtimeState(status: ConnectionStatus): { text: string; dot: string } {
  if (status === "connected") return { text: "Connected", dot: "bg-[hsl(var(--tone-success))]" };
  if (CONNECTING.has(status)) return { text: "Connecting", dot: "bg-[hsl(var(--tone-warning))]" };
  if (status === "pairing-required") return { text: "Waiting for this browser to be approved", dot: "bg-[hsl(var(--tone-warning))]" };
  return { text: "Not connected", dot: "bg-[hsl(var(--tone-danger))]" };
}

/**
 * The Overview's strip (option C): the installation's name, whether the
 * runtime is up, and the runtime's version, as today's Overview had them. The
 * version is the runtime's own (`platform.versions`), read on arrival and on
 * each reconnect, falling back to the one the connection reported, as the
 * Runtime page does; a skeleton after 300 ms while it is read, and Try again
 * when the read fails.
 */
export function OverviewStrip() {
  const siteName = useSiteName();
  const { status } = useGatewayStatus();
  const serverInfo = useServerInfo();
  const jobsApi = useJobsApi();
  const connected = status === "connected";
  const [version, setVersion] = useState<VersionRead>({ kind: "loading" });

  const readVersion = useCallback(async () => {
    setVersion((before) => (before.kind === "ready" ? before : { kind: "loading" }));
    try {
      const versions = await jobsApi.getComponentVersions();
      setVersion({ kind: "ready", version: versions.gateway });
    } catch {
      setVersion((before) => (before.kind === "ready" ? before : { kind: "error" }));
    }
  }, [jobsApi]);

  useEffect(() => {
    if (connected) void readVersion();
  }, [connected, readVersion]);

  const showSkeleton = useDelayedTrue(connected && version.kind === "loading", LOADER_DELAY_MS);
  const runtime = runtimeState(status);
  const fallback = serverInfo?.version;

  let versionValue: ReactNode;
  if (version.kind === "ready" && (version.version ?? fallback)) {
    versionValue = <span className="tabular-nums">{version.version ?? fallback}</span>;
  } else if (!connected) {
    versionValue = <span className="text-muted-foreground">Shown once the runtime connects</span>;
  } else if (version.kind === "error") {
    versionValue = (
      <span className="flex flex-wrap items-baseline gap-x-2 text-muted-foreground">
        Could not read it
        <button
          type="button"
          onClick={() => void readVersion()}
          className="inline-flex min-h-11 items-center rounded-sm font-medium text-foreground underline underline-offset-4 hover:no-underline sm:min-h-0"
        >
          Try again
        </button>
      </span>
    );
  } else if (version.kind === "ready") {
    versionValue = <span className="text-muted-foreground">Not reported</span>;
  } else {
    versionValue = showSkeleton ? <Skeleton aria-label="Reading the version" className="h-4 w-24" /> : null;
  }

  return (
    <dl
      data-admin-overview-strip
      className="grid grid-cols-[repeat(auto-fit,minmax(min(11rem,100%),1fr))] gap-4 rounded-lg bg-card px-5 py-4 shadow-surface"
    >
      <div className="flex min-w-0 flex-col gap-1">
        <dt className="text-xs font-medium text-muted-foreground">Installation</dt>
        <dd className="truncate text-sm text-foreground">{siteName}</dd>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <dt className="text-xs font-medium text-muted-foreground">Runtime</dt>
        <dd className="flex items-center gap-2 text-sm text-foreground">
          <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full [corner-shape:round] ${runtime.dot}`} />
          {runtime.text}
        </dd>
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <dt className="text-xs font-medium text-muted-foreground">Version</dt>
        <dd className="min-h-5 text-sm text-foreground">{versionValue}</dd>
      </div>
    </dl>
  );
}
