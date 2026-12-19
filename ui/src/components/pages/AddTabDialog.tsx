import { useMemo, useState } from "react";
import { AppWindow, LayoutDashboard, LayoutGrid } from "lucide-react";
import type { AppListRow } from "@/components/apps/apps-list-api";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { AppAddress } from "@/lib/app-routes";
import { WholeSiteConfirmAlertDialog } from "./PageConfirmDialogs";
import { WorksInRadioGroup } from "./WorksInRadioGroup";
import {
  APP_PAGE_TITLE_MAX_CHARS,
  slugFromTitle,
  uniqueSlugId,
  type PageItem,
  type PageItemScope,
  type PageItemWhat,
} from "./page-types";
import type { SiteWideConfirmPrompt } from "./site-wide-confirm";
import { buildTabPickerGroups, type TabPickerEntry } from "./tab-picker-items";

export interface TabPickerCommandProps {
  apps: readonly AppListRow[];
  projects: ReadonlyArray<{ id: string; name: string }>;
  existingItems?: readonly PageItem[];
  onPick: (entry: TabPickerEntry) => void;
  /** Optional "None (empty page)" choice shown when picking the optional first tab of a new page. */
  allowEmpty?: boolean;
  onPickEmpty?: () => void;
}

function entryIcon(kind: TabPickerEntry["kind"]) {
  if (kind === "arc-page") {
    return <LayoutDashboard className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />;
  }
  if (kind === "app-view") {
    return <AppWindow className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />;
  }
  return <LayoutGrid className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />;
}

/**
 * Searchable 3-group Command picker:
 * 1. Arc's pages (Dashboard)
 * 2. Each app's declared views (e.g. Live arc: Activity, Organization, Tasks, Decisions)
 * 3. Apps listing the `page` place (Arc's own and every project's)
 * Filters as you type and navigates with the arrow keys.
 */
export function TabPickerCommand({
  apps,
  projects,
  existingItems,
  onPick,
  allowEmpty = false,
  onPickEmpty,
}: TabPickerCommandProps) {
  const groups = useMemo(
    () => buildTabPickerGroups({ apps, projects, existingItems }),
    [apps, projects, existingItems],
  );

  const renderEntry = (entry: TabPickerEntry) => {
    const trailing = entry.onPage ? `${entry.origin} · On this page` : entry.origin;
    return (
      <CommandItem
        key={entry.key}
        value={`${entry.title} ${entry.origin} ${entry.groupHeading} ${entry.key}`}
        disabled={entry.onPage}
        onSelect={() => {
          if (!entry.onPage) onPick(entry);
        }}
      >
        {entryIcon(entry.kind)}
        <span className="truncate">{entry.title}</span>
        <span className="ml-auto shrink-0 pl-3 text-xs text-muted-foreground">{trailing}</span>
      </CommandItem>
    );
  };

  return (
    <Command className="rounded-none border-t border-border">
      <CommandInput placeholder="Search pages and apps" autoFocus />
      <CommandList className="max-h-[420px]">
        <CommandEmpty>No matching pages or apps.</CommandEmpty>
        {allowEmpty && onPickEmpty ? (
          <CommandGroup heading="Start empty">
            <CommandItem value="none empty page no first tab" onSelect={onPickEmpty}>
              <LayoutDashboard className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              <span>None (empty page)</span>
            </CommandItem>
          </CommandGroup>
        ) : null}
        <CommandGroup heading="Arc's pages">
          {groups.arcPages.map(renderEntry)}
        </CommandGroup>
        {groups.viewGroups.map((viewGroup) => (
          <CommandGroup key={viewGroup.key} heading={viewGroup.heading}>
            {viewGroup.entries.map(renderEntry)}
          </CommandGroup>
        ))}
        {groups.apps.length > 0 ? (
          <CommandGroup heading="Apps">
            {groups.apps.map(renderEntry)}
          </CommandGroup>
        ) : null}
      </CommandList>
    </Command>
  );
}

export interface AddTabDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  apps: readonly AppListRow[];
  projects: ReadonlyArray<{ id: string; name: string }>;
  existingItems: readonly PageItem[];
  onAdd: (item: PageItem) => Promise<boolean> | boolean | void;
  /** Checks whether setting Whole site on this item needs a one-time confirmation dialog. */
  onCheckWholeSiteConfirm?: (item: {
    what: PageItemWhat;
    title: string;
  }) => Promise<SiteWideConfirmPrompt | null> | SiteWideConfirmPrompt | null;
  /** Records the operator's one-time whole-site confirmation (`apps.siteWide.confirm`). */
  onConfirmWholeSite?: (ref: AppAddress) => Promise<boolean> | boolean | void;
}

/**
 * Two-step Add-a-tab dialog:
 * Step 1: 3-group searchable Command picker (Arc's pages, declared app views, apps).
 * Step 2: Tab name input (pre-filled) and Works in (This project / Whole site), with one-time
 * confirmation when Whole site requires it.
 */
export function AddTabDialog({
  open,
  onOpenChange,
  apps,
  projects,
  existingItems,
  onAdd,
  onCheckWholeSiteConfirm,
  onConfirmWholeSite,
}: AddTabDialogProps) {
  const [wasOpen, setWasOpen] = useState(open);
  const [selected, setSelected] = useState<TabPickerEntry | null>(null);
  const [tabTitle, setTabTitle] = useState("");
  const [scope, setScope] = useState<PageItemScope>("project");
  const [saving, setSaving] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<{
    prompt: SiteWideConfirmPrompt;
    item: PageItem;
  } | null>(null);
  const [confirming, setConfirming] = useState(false);

  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setSelected(null);
      setTabTitle("");
      setScope("project");
      setSaving(false);
      setPendingConfirm(null);
      setConfirming(false);
    } else {
      setPendingConfirm(null);
      setConfirming(false);
    }
  }

  const handlePick = (entry: TabPickerEntry) => {
    setSelected(entry);
    setTabTitle(entry.title.slice(0, APP_PAGE_TITLE_MAX_CHARS));
    setScope("project");
  };

  const commitAdd = async (nextItem: PageItem) => {
    setSaving(true);
    try {
      const ok = await onAdd(nextItem);
      if (ok !== false) {
        onOpenChange(false);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = async () => {
    if (!selected || saving) return;
    const trimmed = tabTitle.trim();
    if (!trimmed) return;
    const existingIds = new Set(existingItems.map((item) => item.id));
    const id = uniqueSlugId(slugFromTitle(trimmed, selected.slugBase), existingIds);
    const nextItem: PageItem = {
      id,
      title: trimmed.slice(0, APP_PAGE_TITLE_MAX_CHARS),
      scope,
      what: selected.what,
    };

    if (scope === "site" && onCheckWholeSiteConfirm) {
      setSaving(true);
      let prompt: SiteWideConfirmPrompt | null = null;
      try {
        prompt = await onCheckWholeSiteConfirm({ what: nextItem.what, title: selected.title });
      } finally {
        setSaving(false);
      }
      if (prompt) {
        setPendingConfirm({ prompt, item: nextItem });
        return;
      }
    }

    await commitAdd(nextItem);
  };

  const handleConfirmWholeSite = async () => {
    if (!pendingConfirm || confirming) return;
    const current = pendingConfirm;
    setConfirming(true);
    try {
      const confirmed = onConfirmWholeSite ? await onConfirmWholeSite(current.prompt.appRef) : true;
      if (confirmed === false) {
        setPendingConfirm(null);
        return;
      }
      const ok = await onAdd(current.item);
      setPendingConfirm(null);
      if (ok !== false) {
        onOpenChange(false);
      }
    } finally {
      setConfirming(false);
    }
  };

  return (
    <>
      <Dialog
        open={open && pendingConfirm === null}
        onOpenChange={(nextOpen) => {
          if (pendingConfirm !== null) return;
          onOpenChange(nextOpen);
        }}
      >
        {selected ? (
          <DialogContent className="max-w-md" showCloseButton={false}>
            <DialogHeader>
              <DialogTitle>Add {selected.title}</DialogTitle>
              <DialogDescription>{selected.description}</DialogDescription>
            </DialogHeader>
            <div className="grid gap-5 py-1">
              <div className="grid gap-2">
                <Label htmlFor="add-tab-title">Tab name</Label>
                <Input
                  id="add-tab-title"
                  value={tabTitle}
                  maxLength={APP_PAGE_TITLE_MAX_CHARS}
                  autoFocus
                  onChange={(event) => setTabTitle(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleSubmit();
                    }
                  }}
                />
              </div>
              <div className="grid gap-2">
                <Label>Works in</Label>
                <WorksInRadioGroup value={scope} onValueChange={setScope} disabled={saving} />
              </div>
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={saving}
                onClick={() => setSelected(null)}
              >
                Back
              </Button>
              <Button
                type="button"
                disabled={saving || !tabTitle.trim()}
                onClick={() => void handleSubmit()}
              >
                Add tab
              </Button>
            </DialogFooter>
          </DialogContent>
        ) : (
          <DialogContent className="max-w-md gap-0 overflow-hidden p-0" showCloseButton={false}>
            <DialogHeader className="px-5 pt-5 pb-3">
              <DialogTitle>Add a tab</DialogTitle>
              <DialogDescription>Choose what the tab shows.</DialogDescription>
            </DialogHeader>
            <TabPickerCommand
              apps={apps}
              projects={projects}
              existingItems={existingItems}
              onPick={handlePick}
            />
          </DialogContent>
        )}
      </Dialog>
      {pendingConfirm ? (
        <WholeSiteConfirmAlertDialog
          open
          reason={pendingConfirm.prompt.reason}
          appTitle={pendingConfirm.prompt.appTitle}
          projectName={pendingConfirm.prompt.projectName}
          busy={confirming}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPendingConfirm(null);
          }}
          onKeep={() => {
            setPendingConfirm(null);
            setScope("project");
          }}
          onConfirm={handleConfirmWholeSite}
        />
      ) : null}
    </>
  );
}
