import type { ReactNode } from "react";
import { AlertCircle, RefreshCw } from "lucide-react";
import { SectionHeader } from "@/components/SectionHeader";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
import { formatDateTime } from "@/components/settings/section-parts";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { Skeleton } from "@/components/ui/skeleton";
import { LOADER_DELAY_MS, useDelayedTrue } from "@/hooks/useDelayedTrue";

export type ComponentVersions = { gateway?: string; fold?: string; voice?: string | null; search?: string };
export type BuildStamp = { version?: string; commit: string; builtAt: string };

/**
 * The Versions read: waiting for its first answer, answered (each part's version, the gateway's falling back to the
 * one the connection reported, and the build), or failed.
 */
export type VersionsState =
  | { kind: "loading" }
  | { kind: "ready"; versions: ComponentVersions; build: BuildStamp | null }
  | { kind: "error" };

const PARTS: ReadonlyArray<{ key: keyof ComponentVersions | "ui"; label: string }> = [
  { key: "gateway", label: "Runtime" },
  { key: "ui", label: "UI" },
  { key: "fold", label: "Fold" },
  { key: "voice", label: "Voice" },
  { key: "search", label: "Search" },
];

const CARD_CLASS = "rounded-xl bg-card shadow-surface";
const GRID_CLASS = "grid grid-cols-2 gap-x-4 gap-y-5 px-4 py-4 sm:grid-cols-3 sm:px-5 lg:grid-cols-5";

function buildLine(build: BuildStamp | null): string | null {
  if (!build || build.commit === "unknown") return null;
  return `Build ${build.commit}${build.builtAt ? `, built ${formatDateTime(build.builtAt)}` : ""}`;
}

/**
 * Versions: what each part of the installation runs (Runtime, UI, Fold, Voice, Search) and the build, the first
 * thing to quote when reporting a problem, so it is open to everyone and not behind Advanced. A part that does not
 * answer says "Not available". The first read shows a skeleton after 300 ms; a failed read says so with Try again;
 * before the runtime is connected there is nothing to ask.
 */
export function RuntimeVersionsSection({
  state,
  uiVersion,
  fallbackRuntimeVersion,
  connected,
  onRetry,
}: {
  state: VersionsState;
  uiVersion: string;
  fallbackRuntimeVersion?: string;
  connected: boolean;
  onRetry: () => void;
}) {
  const showSkeleton = useDelayedTrue(state.kind === "loading" && connected, LOADER_DELAY_MS);

  let body: ReactNode;
  if (state.kind === "error") {
    body = (
      <Notice role="alert" tone="danger" accent>
        <AlertCircle aria-hidden="true" />
        <NoticeText>The versions could not be read. The runtime did not answer.</NoticeText>
        <NoticeEnd>
          <Button type="button" size="sm" variant="outline" className={ADMIN_ACTION_BUTTON_CLASS} onClick={onRetry}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            Try again
          </Button>
        </NoticeEnd>
      </Notice>
    );
  } else if (state.kind === "loading") {
    body = (
      <div className={CARD_CLASS} aria-busy="true" aria-label="Reading the versions">
        {!connected ? (
          <p className="px-4 py-4 text-sm text-muted-foreground sm:px-5">The versions show once the runtime is connected.</p>
        ) : showSkeleton ? (
          <div className={GRID_CLASS}>
            {PARTS.map((part) => (
              <div key={part.key} className="space-y-2">
                <Skeleton className="h-3 w-14 rounded-md" />
                <Skeleton className="h-5 w-20 rounded-md" />
              </div>
            ))}
          </div>
        ) : (
          <div className="h-[84px]" />
        )}
      </div>
    );
  } else {
    const { versions } = state;
    const version = (key: (typeof PARTS)[number]["key"]): string | null | undefined =>
      key === "ui" ? uiVersion : key === "gateway" ? versions.gateway ?? fallbackRuntimeVersion : versions[key];
    const build = buildLine(state.build);
    body = (
      <div className={CARD_CLASS}>
        <dl className={GRID_CLASS}>
          {PARTS.map((part) => {
            const value = version(part.key);
            return (
              <div key={part.key} className="min-w-0" data-runtime-version={part.key}>
                <dt className="text-xs text-muted-foreground">{part.label}</dt>
                <dd className={value ? "mt-0.5 break-all font-mono text-sm text-foreground" : "mt-0.5 text-sm text-muted-foreground"}>
                  {value ? `v${value}` : "Not available"}
                </dd>
              </div>
            );
          })}
        </dl>
        {build ? (
          <p className="border-t border-border px-4 py-2.5 font-mono text-xs text-muted-foreground sm:px-5">{build}</p>
        ) : null}
      </div>
    );
  }

  return (
    <section aria-labelledby="runtime-versions-heading" data-runtime-versions className="space-y-4">
      <SectionHeader
        headingId="runtime-versions-heading"
        title="Versions"
        testId="runtime-versions-header"
        description="What each part of this installation runs. Quote these when you report a problem."
      />
      {body}
    </section>
  );
}
