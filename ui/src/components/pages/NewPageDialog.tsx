import { useState } from "react";
import { AppWindow, LayoutDashboard, LayoutGrid } from "lucide-react";
import type { AppListRow } from "@/components/apps/apps-list-api";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useIsMobile } from "@/hooks/use-mobile";
import type { CreateAppPageParams } from "./apps-pages-api";
import { TabPickerCommand } from "./AddTabDialog";
import { APP_PAGE_TITLE_MAX_CHARS, slugFromTitle, type PageItem } from "./page-types";
import type { TabPickerEntry } from "./tab-picker-items";

export interface NewPageDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  apps: readonly AppListRow[];
  projects: ReadonlyArray<{ id: string; name: string }>;
  onCreate: (params: CreateAppPageParams) => Promise<boolean> | boolean | void;
}

function firstTabIcon(entry: TabPickerEntry | null) {
  if (!entry || entry.kind === "arc-page") {
    return <LayoutDashboard className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />;
  }
  if (entry.kind === "app-view") {
    return <AppWindow className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />;
  }
  return <LayoutGrid className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />;
}

/**
 * New page dialog (bottom Drawer on a phone): Name, Show on the sidebar, optional First tab with Change,
 * and Make page.
 */
export function NewPageDialog({
  open,
  onOpenChange,
  apps,
  projects,
  onCreate,
}: NewPageDialogProps) {
  const phone = useIsMobile();
  const [wasOpen, setWasOpen] = useState(open);
  const [name, setName] = useState("");
  const [onMenu, setOnMenu] = useState(true);
  const [firstTab, setFirstTab] = useState<TabPickerEntry | null>(null);
  const [pickingFirstTab, setPickingFirstTab] = useState(false);
  const [saving, setSaving] = useState(false);

  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setName("");
      setOnMenu(true);
      setFirstTab(null);
      setPickingFirstTab(false);
      setSaving(false);
    }
  }

  const handleSubmit = async () => {
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    const items: PageItem[] = firstTab
      ? [
          {
            id: slugFromTitle(firstTab.title, firstTab.slugBase),
            title: firstTab.title.slice(0, APP_PAGE_TITLE_MAX_CHARS),
            scope: "project",
            what: firstTab.what,
          },
        ]
      : [];
    setSaving(true);
    try {
      const ok = await onCreate({
        title: trimmed.slice(0, APP_PAGE_TITLE_MAX_CHARS),
        onMenu,
        items,
      });
      if (ok !== false) {
        onOpenChange(false);
      }
    } finally {
      setSaving(false);
    }
  };

  const firstTabLabel = firstTab ? `${firstTab.title} · ${firstTab.origin}` : "None (empty page)";

  const formBody = (
    <div className="grid gap-5 py-1">
      <div className="grid gap-2">
        <Label htmlFor="new-page-name">Name</Label>
        <Input
          id="new-page-name"
          value={name}
          maxLength={APP_PAGE_TITLE_MAX_CHARS}
          autoFocus
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void handleSubmit();
            }
          }}
        />
      </div>
      <label className="flex items-center justify-between gap-3 text-sm">
        <span>Show on the sidebar</span>
        <Switch
          checked={onMenu}
          aria-label="Show on the sidebar"
          onCheckedChange={setOnMenu}
        />
      </label>
      <div className="grid gap-2">
        <Label>First tab</Label>
        <button
          type="button"
          aria-label="Change first tab"
          className="flex h-10 w-full items-center gap-2 rounded-lg border border-input bg-background px-3 text-left text-sm transition-colors hover:bg-accent/50"
          onClick={() => setPickingFirstTab(true)}
        >
          {firstTabIcon(firstTab)}
          <span className="flex-1 truncate">{firstTabLabel}</span>
          <span className="text-xs text-muted-foreground">Change</span>
        </button>
        <p className="text-xs text-muted-foreground">
          You can add more tabs once the page is made, or leave it empty for now.
        </p>
      </div>
    </div>
  );

  const pickerBody = (
    <TabPickerCommand
      apps={apps}
      projects={projects}
      allowEmpty
      onPickEmpty={() => {
        setFirstTab(null);
        setPickingFirstTab(false);
      }}
      onPick={(entry) => {
        setFirstTab(entry);
        setPickingFirstTab(false);
      }}
    />
  );

  if (phone) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>{pickingFirstTab ? "Choose first tab" : "New page"}</DrawerTitle>
            <DrawerDescription className="sr-only">
              {pickingFirstTab ? "Choose what the first tab shows." : "Create a new sidebar page."}
            </DrawerDescription>
          </DrawerHeader>
          {pickingFirstTab ? (
            <>
              <div className="overflow-hidden">{pickerBody}</div>
              <DrawerFooter>
                <Button type="button" variant="ghost" onClick={() => setPickingFirstTab(false)}>
                  Back
                </Button>
              </DrawerFooter>
            </>
          ) : (
            <>
              <div className="px-4">{formBody}</div>
              <DrawerFooter>
                <Button
                  type="button"
                  className="w-full"
                  disabled={saving || !name.trim()}
                  onClick={() => void handleSubmit()}
                >
                  Make page
                </Button>
              </DrawerFooter>
            </>
          )}
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {pickingFirstTab ? (
        <DialogContent className="max-w-md gap-0 overflow-hidden p-0" showCloseButton={false}>
          <DialogHeader className="px-5 pt-5 pb-3">
            <DialogTitle>Choose first tab</DialogTitle>
            <DialogDescription className="sr-only">Choose what the first tab shows.</DialogDescription>
          </DialogHeader>
          {pickerBody}
          <DialogFooter className="border-t border-border px-5 py-3">
            <Button type="button" variant="ghost" onClick={() => setPickingFirstTab(false)}>
              Back
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : (
        <DialogContent className="max-w-md" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>New page</DialogTitle>
            <DialogDescription className="sr-only">Create a new sidebar page.</DialogDescription>
          </DialogHeader>
          {formBody}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={saving} onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={saving || !name.trim()}
              onClick={() => void handleSubmit()}
            >
              Make page
            </Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}
