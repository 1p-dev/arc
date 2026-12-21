import { useMemo, useRef, useState } from "react";
import {
  AppWindow,
  ArrowDown,
  ArrowUp,
  Check,
  GripVertical,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import type { AppListRow } from "@/components/apps/apps-list-api";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { useIsMobile } from "@/hooks/use-mobile";
import type { AppAddress } from "@/lib/app-routes";
import { cn } from "@/lib/utils";
import type { UpdateAppPageParams } from "./apps-pages-api";
import {
  DeletePageAlertDialog,
  ResetDashboardAlertDialog,
  WholeSiteConfirmAlertDialog,
} from "./PageConfirmDialogs";
import { WorksInRadioGroup } from "./WorksInRadioGroup";
import {
  APP_PAGE_TITLE_MAX_CHARS,
  DEFAULT_DASHBOARD_PAGE_ID,
  pageAppRefKey,
  type AppPage,
  type PageItem,
  type PageItemScope,
  type PageItemWhat,
} from "./page-types";
import type { SiteWideConfirmPrompt } from "./site-wide-confirm";
import { describePageItemOrigin, pageItemScopeLabel } from "./tab-picker-items";

export interface EditPageSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  page: AppPage;
  apps: readonly AppListRow[];
  projects: ReadonlyArray<{ id: string; name: string }>;
  onUpdate: (params: UpdateAppPageParams) => Promise<unknown> | void;
  onAddTab: () => void;
  onReset?: () => Promise<unknown> | void;
  onDelete?: () => Promise<unknown> | void;
  /** Checks whether setting Whole site on a tab needs a one-time confirmation dialog. */
  onCheckWholeSiteConfirm?: (item: {
    what: PageItemWhat;
    title: string;
  }) => Promise<SiteWideConfirmPrompt | null> | SiteWideConfirmPrompt | null;
  /** Records the operator's one-time whole-site confirmation (`apps.siteWide.confirm`). */
  onConfirmWholeSite?: (ref: AppAddress) => Promise<boolean> | boolean | void;
}

function reorderItems(items: readonly PageItem[], fromIndex: number, toIndex: number): PageItem[] {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= items.length || toIndex >= items.length) {
    return [...items];
  }
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

interface EditTabRowProps {
  item: PageItem;
  detail: string;
  index: number;
  total: number;
  phone: boolean;
  renaming: boolean;
  dragging: boolean;
  dropTarget: boolean;
  onStartRename: () => void;
  onCommitRename: (nextTitle: string) => void;
  onCancelRename: () => void;
  onChangeScope: (nextScope: PageItemScope) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
  onDragStart: () => void;
  onDragOver: () => void;
  onDrop: () => void;
  onDragEnd: () => void;
}

function EditTabRow({
  item,
  detail,
  index,
  total,
  phone,
  renaming,
  dragging,
  dropTarget,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onChangeScope,
  onMove,
  onRemove,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
}: EditTabRowProps) {
  const [draftTitle, setDraftTitle] = useState(item.title);
  const [wasRenaming, setWasRenaming] = useState(renaming);
  const [menuOpen, setMenuOpen] = useState(false);

  if (wasRenaming !== renaming) {
    setWasRenaming(renaming);
    if (renaming) {
      setDraftTitle(item.title);
    }
  }

  const commit = () => {
    const trimmed = draftTitle.trim();
    if (!trimmed) {
      onCancelRename();
      return;
    }
    onCommitRename(trimmed.slice(0, APP_PAGE_TITLE_MAX_CHARS));
  };

  return (
    <li
      draggable={!phone && !renaming}
      onDragStart={(event) => {
        if (phone || renaming) return;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", item.id);
        onDragStart();
      }}
      onDragOver={(event) => {
        if (phone || renaming) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        onDragOver();
      }}
      onDrop={(event) => {
        if (phone || renaming) return;
        event.preventDefault();
        onDrop();
      }}
      onDragEnd={onDragEnd}
      className={cn(
        "flex items-center gap-2 py-2.5",
        dragging && "opacity-50",
        dropTarget && "bg-accent/60",
      )}
    >
      {phone ? null : (
        <GripVertical
          className="h-4 w-4 shrink-0 cursor-grab text-muted-foreground"
          aria-label={`Drag ${item.title}`}
        />
      )}
      {renaming ? (
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Input
            aria-label={`Rename ${item.title}`}
            value={draftTitle}
            maxLength={APP_PAGE_TITLE_MAX_CHARS}
            autoFocus
            className="h-8 text-sm"
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commit();
              } else if (event.key === "Escape") {
                event.preventDefault();
                onCancelRename();
              }
            }}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 shrink-0"
            aria-label="Save tab name"
            title="Save tab name"
            onClick={commit}
          >
            <Check className="h-4 w-4" aria-hidden />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-8 w-8 shrink-0"
            aria-label="Cancel rename"
            title="Cancel rename"
            onClick={onCancelRename}
          >
            <X className="h-4 w-4" aria-hidden />
          </Button>
        </div>
      ) : (
        <>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{item.title}</p>
            <p className="truncate text-xs text-muted-foreground">{detail}</p>
          </div>
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen} modal={false}>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0"
                aria-label={`${item.title}: tab menu`}
                title={`${item.title}: tab menu`}
              >
                <MoreHorizontal className="h-4 w-4" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuItem disabled={index === 0} onSelect={() => onMove(-1)}>
                <ArrowUp className="mr-2 h-4 w-4" aria-hidden />
                Move up
              </DropdownMenuItem>
              <DropdownMenuItem disabled={index === total - 1} onSelect={() => onMove(1)}>
                <ArrowDown className="mr-2 h-4 w-4" aria-hidden />
                Move down
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onStartRename}>
                <Pencil className="mr-2 h-4 w-4" aria-hidden />
                Rename
              </DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <AppWindow className="mr-2 h-4 w-4" aria-hidden />
                  <span>Works in: {pageItemScopeLabel(item.scope)}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-64 p-3">
                  <WorksInRadioGroup
                    value={item.scope}
                    ariaLabel={`Works in for ${item.title}`}
                    onValueChange={(nextScope) => {
                      setMenuOpen(false);
                      onChangeScope(nextScope);
                    }}
                  />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onSelect={onRemove}
              >
                <Trash2 className="mr-2 h-4 w-4" aria-hidden />
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
    </li>
  );
}

/**
 * Edit page surface: side Sheet on desktop, bottom Drawer on a phone (ui-responsive's one-sheet rule).
 * Holds Name, Show on the sidebar, and flat divider-separated tab rows with desktop drag handles and
 * keyboard-accessible Move up / Move down / Rename / Remove menus. Every change saves immediately.
 */
export function EditPageSheet({
  open,
  onOpenChange,
  page,
  apps,
  projects,
  onUpdate,
  onAddTab,
  onReset,
  onDelete,
  onCheckWholeSiteConfirm,
  onConfirmWholeSite,
}: EditPageSheetProps) {
  const phone = useIsMobile();
  const isDashboard = page.id === DEFAULT_DASHBOARD_PAGE_ID;

  const [nameDraft, setNameDraft] = useState(page.title);
  const [syncedPageKey, setSyncedPageKey] = useState(`${page.id}:${page.title}`);
  const [renamingItemId, setRenamingItemId] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [pendingScopeConfirm, setPendingScopeConfirm] = useState<{
    prompt: SiteWideConfirmPrompt;
    itemId: string;
  } | null>(null);
  const [confirmingScope, setConfirmingScope] = useState(false);
  const resetButtonRef = useRef<HTMLButtonElement | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null);

  const pageSyncKey = `${page.id}:${page.title}`;
  if (syncedPageKey !== pageSyncKey) {
    setSyncedPageKey(pageSyncKey);
    setNameDraft(page.title);
  }

  const appsByKey = useMemo(() => new Map(apps.map((app) => [app.key, app])), [apps]);
  const projectNames = useMemo(() => new Map(projects.map((project) => [project.id, project.name])), [projects]);

  const commitPageName = () => {
    if (isDashboard) return;
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      setNameDraft(page.title);
      return;
    }
    if (trimmed !== page.title) {
      void onUpdate({ id: page.id, title: trimmed.slice(0, APP_PAGE_TITLE_MAX_CHARS) });
    }
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    const nextItems = reorderItems(page.items, index, index + delta);
    void onUpdate({ id: page.id, items: nextItems });
  };

  const handleRenameItem = (itemId: string, nextTitle: string) => {
    setRenamingItemId(null);
    const current = page.items.find((item) => item.id === itemId);
    if (!current || current.title === nextTitle) return;
    const nextItems = page.items.map((item) => (item.id === itemId ? { ...item, title: nextTitle } : item));
    void onUpdate({ id: page.id, items: nextItems });
  };

  const handleRemoveItem = (itemId: string) => {
    if (renamingItemId === itemId) setRenamingItemId(null);
    const nextItems = page.items.filter((item) => item.id !== itemId);
    void onUpdate({ id: page.id, items: nextItems });
  };

  const applyItemScope = (itemId: string, nextScope: PageItemScope) => {
    const nextItems = page.items.map((item) =>
      item.id === itemId ? { ...item, scope: nextScope } : item,
    );
    return onUpdate({ id: page.id, items: nextItems });
  };

  const handleChangeScope = async (itemId: string, nextScope: PageItemScope) => {
    const current = page.items.find((item) => item.id === itemId);
    if (!current || current.scope === nextScope) return;
    if (nextScope === "site" && onCheckWholeSiteConfirm) {
      const appTitle =
        current.what.kind === "app"
          ? appsByKey.get(pageAppRefKey(current.what.ref))?.title || current.title
          : current.title;
      const prompt = await onCheckWholeSiteConfirm({ what: current.what, title: appTitle });
      if (prompt) {
        setPendingScopeConfirm({ prompt, itemId });
        return;
      }
    }
    void applyItemScope(itemId, nextScope);
  };

  const handleConfirmScope = async () => {
    if (!pendingScopeConfirm || confirmingScope) return;
    const current = pendingScopeConfirm;
    setConfirmingScope(true);
    try {
      const confirmed = onConfirmWholeSite ? await onConfirmWholeSite(current.prompt.appRef) : true;
      if (confirmed !== false) {
        await applyItemScope(current.itemId, "site");
      }
      setPendingScopeConfirm(null);
    } finally {
      setConfirmingScope(false);
    }
  };

  const handleDrop = (targetIndex: number) => {
    if (dragIndex === null || dragIndex === targetIndex) {
      setDragIndex(null);
      setOverIndex(null);
      return;
    }
    const nextItems = reorderItems(page.items, dragIndex, targetIndex);
    setDragIndex(null);
    setOverIndex(null);
    void onUpdate({ id: page.id, items: nextItems });
  };

  const body = (
    <>
      <div className="grid gap-2">
        <Label htmlFor="edit-page-name">Name</Label>
        <Input
          id="edit-page-name"
          value={isDashboard ? page.title : nameDraft}
          disabled={isDashboard}
          maxLength={APP_PAGE_TITLE_MAX_CHARS}
          className={cn(isDashboard && "disabled:text-foreground disabled:opacity-75")}
          onChange={(event) => setNameDraft(event.target.value)}
          onBlur={commitPageName}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitPageName();
            }
          }}
        />
      </div>
      <label className="flex items-center justify-between gap-3 text-sm">
        <span>Show on the sidebar</span>
        <Switch
          checked={isDashboard ? true : page.onMenu}
          disabled={isDashboard}
          aria-label="Show on the sidebar"
          onCheckedChange={(checked) => {
            if (!isDashboard) {
              void onUpdate({ id: page.id, onMenu: checked });
            }
          }}
        />
      </label>
      <div className="grid min-h-0 gap-2">
        <div className="flex items-center justify-between">
          <Label>Tabs</Label>
          <Button type="button" variant="ghost" size="sm" className="h-8" onClick={onAddTab}>
            <Plus className="mr-1 h-4 w-4" aria-hidden />
            Add a tab
          </Button>
        </div>
        {/* Flat rows on the sheet's own ground with dividers: no card inside the sheet. */}
        <ul aria-label="Page tabs" className="divide-y divide-border overflow-auto border-y border-border">
          {page.items.length === 0 ? (
            <li className="py-3 text-xs text-muted-foreground">No tabs yet.</li>
          ) : (
            page.items.map((item, index) => (
              <EditTabRow
                key={item.id}
                item={item}
                detail={describePageItemOrigin(item, appsByKey, projectNames)}
                index={index}
                total={page.items.length}
                phone={phone}
                renaming={renamingItemId === item.id}
                dragging={dragIndex === index}
                dropTarget={overIndex === index && dragIndex !== null && dragIndex !== index}
                onStartRename={() => setRenamingItemId(item.id)}
                onCommitRename={(nextTitle) => handleRenameItem(item.id, nextTitle)}
                onCancelRename={() => setRenamingItemId(null)}
                onChangeScope={(nextScope) => void handleChangeScope(item.id, nextScope)}
                onMove={(delta) => handleMove(index, delta)}
                onRemove={() => handleRemoveItem(item.id)}
                onDragStart={() => setDragIndex(index)}
                onDragOver={() => setOverIndex(index)}
                onDrop={() => handleDrop(index)}
                onDragEnd={() => {
                  setDragIndex(null);
                  setOverIndex(null);
                }}
              />
            ))
          )}
        </ul>
      </div>
    </>
  );

  const foot = isDashboard ? (
    <Button
      ref={resetButtonRef}
      type="button"
      variant="ghost"
      className="mr-auto"
      onClick={() => setConfirmResetOpen(true)}
    >
      <RotateCcw className="mr-1.5 h-4 w-4" aria-hidden />
      Reset
    </Button>
  ) : (
    <Button
      ref={deleteButtonRef}
      type="button"
      variant="ghost"
      className="mr-auto text-destructive hover:text-destructive"
      onClick={() => setConfirmDeleteOpen(true)}
    >
      <Trash2 className="mr-1.5 h-4 w-4" aria-hidden />
      Delete page
    </Button>
  );

  const confirmDialogs = (
    <>
      {isDashboard ? (
        <ResetDashboardAlertDialog
          open={confirmResetOpen}
          onOpenChange={setConfirmResetOpen}
          returnFocusTo={resetButtonRef}
          onConfirm={() => {
            setConfirmResetOpen(false);
            return onReset?.();
          }}
        />
      ) : (
        <DeletePageAlertDialog
          open={confirmDeleteOpen}
          pageTitle={page.title}
          onOpenChange={setConfirmDeleteOpen}
          returnFocusTo={deleteButtonRef}
          onConfirm={() => {
            setConfirmDeleteOpen(false);
            return onDelete?.();
          }}
        />
      )}
      {pendingScopeConfirm ? (
        <WholeSiteConfirmAlertDialog
          open
          reason={pendingScopeConfirm.prompt.reason}
          appTitle={pendingScopeConfirm.prompt.appTitle}
          projectName={pendingScopeConfirm.prompt.projectName}
          busy={confirmingScope}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPendingScopeConfirm(null);
          }}
          onKeep={() => setPendingScopeConfirm(null)}
          onConfirm={handleConfirmScope}
        />
      ) : null}
    </>
  );

  if (phone) {
    return (
      <>
        <Drawer open={open} onOpenChange={onOpenChange}>
          <DrawerContent>
            <DrawerHeader className="text-left">
              <DrawerTitle>Edit page</DrawerTitle>
              <DrawerDescription>Changes are saved as you make them.</DrawerDescription>
            </DrawerHeader>
            <div className="grid gap-4 overflow-auto px-4">{body}</div>
            <DrawerFooter className="flex-row">{foot}</DrawerFooter>
          </DrawerContent>
        </Drawer>
        {confirmDialogs}
      </>
    );
  }

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" className="flex w-[400px] flex-col gap-5 sm:max-w-[400px]">
          <SheetHeader>
            <SheetTitle>Edit page</SheetTitle>
            <SheetDescription>Changes are saved as you make them.</SheetDescription>
          </SheetHeader>
          {body}
          <SheetFooter className="mt-auto">{foot}</SheetFooter>
        </SheetContent>
      </Sheet>
      {confirmDialogs}
    </>
  );
}
