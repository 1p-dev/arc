import { useCallback, useState } from "react";
import { useSearchParams } from "react-router-dom";

import type { EngramCoordinatorSnapshot } from "@/gateway/engramCoordinatorApi";
import { useUnsavedChangesWarning } from "@/hooks/useUnsavedChangesWarning";
import { EngramSafetySection } from "./EngramSafetySection";
import { EngramSchedulingForm } from "./EngramSchedulingForm";
import { EngramSpaceSchedules } from "./EngramSpaceSchedules";

/**
 * The Settings tab: Scheduling (saved together), the Safety circuit with its
 * operator-only recovery, and each Memory Space's own schedule (saved row by
 * row). Leaving with anything unsaved asks first.
 */
export function EngramSettings({
  snapshot,
  refresh,
}: {
  snapshot: EngramCoordinatorSnapshot;
  refresh: () => void;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [coordinatorDirty, setCoordinatorDirty] = useState(false);
  const [dirtySpaceSlugs, setDirtySpaceSlugs] = useState<Set<string>>(() => new Set());
  const query = searchParams.get("q") ?? "";
  const setQuery = (next: string) => {
    const updated = new URLSearchParams(searchParams);
    if (next) updated.set("q", next);
    else updated.delete("q");
    setSearchParams(updated, { replace: true });
  };
  const reportSpaceDirty = useCallback((slug: string, dirty: boolean) => {
    setDirtySpaceSlugs((current) => {
      const alreadyDirty = current.has(slug);
      if (alreadyDirty === dirty) return current;
      const next = new Set(current);
      if (dirty) next.add(slug);
      else next.delete(slug);
      return next;
    });
  }, []);
  const hasUnsavedChanges = coordinatorDirty || dirtySpaceSlugs.size > 0;
  useUnsavedChangesWarning(
    hasUnsavedChanges,
    "You have unsaved Engram settings. Leave this page and discard them?",
  );

  return (
    <div className="space-y-10">
      <EngramSchedulingForm
        key={snapshot.settings.updatedAt}
        settings={snapshot.settings}
        refresh={refresh}
        onDirtyChange={setCoordinatorDirty}
      />
      <EngramSafetySection snapshot={snapshot} refresh={refresh} />
      <EngramSpaceSchedules
        snapshot={snapshot}
        refresh={refresh}
        query={query}
        onQueryChange={setQuery}
        onDirtyChange={reportSpaceDirty}
      />
    </div>
  );
}
