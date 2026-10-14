import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { AlertCircle, Database, KeyRound, Loader2, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { useForm } from "react-hook-form";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { z } from "zod";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useFoldUnindexed, type FoldUnindexedBlock } from "@/gateway/foldApi";
import { FoldUnindexedStrip } from "@/components/fold/FoldUnindexedStrip";
import { type FoldSource, useFoldSourceActions, useFoldSources } from "@/gateway/foldSourcesApi";
import { useGateway } from "@/gateway/hooks";
import { createVaultApi, type VaultRef } from "@/gateway/vaultApi";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import type { Project } from "@/monitors/projects";
import ProjectKnowledgeStickyHeader, {
  PROJECT_KNOWLEDGE_SCOPE_NOTE_CLASS,
} from "./ProjectKnowledgeStickyHeader";

const PAGE_SIZE = 50;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const foldSourceSchema = z.object({
  displayName: z.string().trim().min(1, "Enter a display name."),
  endpointUrl: z
    .string()
    .trim()
    .min(1, "Enter an endpoint URL.")
    .url("Enter a valid endpoint URL.")
    .refine((value) => {
      try {
        const url = new URL(value);
        const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
        return (
          (url.protocol === "https:" || (loopback && url.protocol === "http:")) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      } catch {
        return false;
      }
    }, "Use HTTPS without credentials, a query or a fragment. HTTP is available for localhost only."),
  foldProjectId: z
    .string()
    .trim()
    .regex(UUID_PATTERN, "Enter the Fold project UUID."),
  apiKey: z.string().optional(), // secret-scan-ok: form schema, not a stored value
  linkToProject: z.boolean(),
});

type FoldSourceFormValues = z.infer<typeof foldSourceSchema>;

type EditorState = { mode: "create" } | { mode: "edit"; source: FoldSource } | null;

function endpointLabel(endpointUrl: string): string {
  try {
    return new URL(endpointUrl).host;
  } catch {
    return endpointUrl;
  }
}

function updatedLabel(updatedAt: string): string | null {
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
  }).format(date);
}

function deleteDescription(source: FoldSource): string {
  const projectScope =
    source.linkedProjectCount > 0
      ? ` from ${source.linkedProjectCount} ${
          source.linkedProjectCount === 1 ? "project" : "projects"
        }`
      : "";
  return (
    `Delete the Player One connection for ‘${source.displayName}’${projectScope}. ` +
    "Its vault item is kept, but this Fold connection loses permission to use it. " +
    `This does not delete the Fold project ‘${source.foldProjectId}’.`
  );
}

function flattenSources(pages: Array<{ items: FoldSource[] }> | undefined): FoldSource[] {
  const byId = new Map<string, FoldSource>();
  for (const page of pages ?? []) {
    for (const source of page.items) byId.set(source.id, source);
  }
  return [...byId.values()];
}

function useDebouncedValue(value: string, delayMs = 250): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs, value]);
  return debounced;
}

export default function FoldSourcesPanel({ project }: { project: Project }) {
  const gateway = useGateway();
  const vault = useMemo(
    () => createVaultApi(gateway, { projectId: project.id }),
    [gateway, project.id],
  );
  const [searchQuery, setSearchQuery] = useState("");
  const debouncedSearchQuery = useDebouncedValue(searchQuery);
  const query = useFoldSources(project.id, debouncedSearchQuery, PAGE_SIZE);
  const actions = useFoldSourceActions(project.id);
  // One cached read for the panel, shared by every row. Not polled: the sweep
  // refreshes every fifteen minutes, so a faster reader returns the same numbers.
  const unindexed = useFoldUnindexed();
  const sources = useMemo(() => flattenSources(query.data?.pages), [query.data]);
  const total = query.data?.pages[0]?.total ?? 0;
  const [editor, setEditor] = useState<EditorState>(null);
  const [deleteTarget, setDeleteTarget] = useState<FoldSource | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [stateProjectId, setStateProjectId] = useState(project.id);
  const currentProjectIdRef = useRef(project.id);
  const sentinelRef = useRef<HTMLDivElement>(null);

  if (stateProjectId !== project.id) {
    setStateProjectId(project.id);
    currentProjectIdRef.current = project.id;
    setEditor(null);
    setDeleteTarget(null);
    setDeleting(false);
    setSearchQuery("");
  }

  const editingSource = editor?.mode === "edit" ? editor.source : null;
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = query;
  const loadNextPage = useCallback(() => {
    if (!hasNextPage || isFetchingNextPage) return;
    void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  useInfiniteSentinel(
    sentinelRef,
    null,
    loadNextPage,
    Boolean(hasNextPage) && !isFetchingNextPage,
  );

  const deleteSource = async (source: FoldSource) => {
    const requestProjectId = project.id;
    setDeleting(true);
    try {
      await actions.remove({ id: source.id, confirm: source.id });
      if (currentProjectIdRef.current !== requestProjectId) return;
      setDeleteTarget(null);
      toast.success(`Deleted ${source.displayName}.`);
    } catch (error) {
      if (currentProjectIdRef.current !== requestProjectId) return;
      toast.error(error instanceof Error ? error.message : "The Fold source could not be deleted.");
    } finally {
      if (currentProjectIdRef.current === requestProjectId) setDeleting(false);
    }
  };

  return (
    <div className="min-w-0">
      <ProjectKnowledgeStickyHeader className="pr-6">
        <div className="flex min-w-0 flex-col gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
          <p className={PROJECT_KNOWLEDGE_SCOPE_NOTE_CLASS}>
            Manually added standalone Fold sources only. Sources attached to a Memory Space or
            Workspace follow that resource and do not appear here.
          </p>
          <span
            className="shrink-0 whitespace-nowrap text-xs text-muted-foreground"
            aria-live="polite"
          >
            {total} result{total === 1 ? "" : "s"}
          </span>
        </div>
        <div className="mt-2 flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative min-w-0 flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              type="search"
              value={searchQuery}
              className="h-11 pl-10 pr-11 sm:h-8"
              aria-label="Search Fold sources"
              placeholder="Search Fold sources"
              autoComplete="off"
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery ? (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="absolute right-0 top-1/2 h-11 w-11 -translate-y-1/2 bg-transparent text-muted-foreground hover:bg-transparent hover:text-foreground sm:h-8 sm:w-8"
                aria-label="Clear Fold source search"
                onClick={() => setSearchQuery("")}
              >
                <span className="flex h-7 w-7 items-center justify-center rounded-full bg-muted sm:h-6 sm:w-6">
                  <X className="h-3.5 w-3.5" />
                </span>
              </Button>
            ) : null}
          </div>
          <Button
            type="button"
            size="sm"
            className="min-h-11 shrink-0 px-3 text-xs sm:h-8 sm:min-h-8"
            onClick={() => setEditor({ mode: "create" })}
          >
            <Plus className="h-3.5 w-3.5" />
            Add Fold Source
          </Button>
        </div>
      </ProjectKnowledgeStickyHeader>

      {query.error ? (
        <Alert variant="destructive">
          <AlertCircle aria-hidden="true" />
          <AlertTitle>Fold sources could not be loaded</AlertTitle>
          <AlertDescription className="space-y-3">
            <p>
              {query.error instanceof Error ? query.error.message : "Try loading the list again."}
            </p>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => void query.refetch()}
            >
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      ) : query.isPending ? (
        <FoldSourcesSkeleton />
      ) : sources.length === 0 && debouncedSearchQuery.trim() ? (
        <div className="flex flex-col items-center py-10 pl-6 pr-12 text-center">
          <Search className="h-5 w-5 text-muted-foreground" />
          <h4 className="mt-4 text-base font-semibold">No matching Fold sources</h4>
          <p className="mt-1 max-w-md text-sm text-muted-foreground">
            Try another name, endpoint or Fold project ID.
          </p>
          <Button
            type="button"
            variant="outline"
            className="mt-4 min-h-11"
            onClick={() => setSearchQuery("")}
          >
            Clear search
          </Button>
        </div>
      ) : sources.length === 0 ? (
        <div className="flex flex-col items-center py-10 pl-6 pr-12 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <Database className="h-5 w-5" />
          </span>
          <h4 className="mt-4 text-base font-semibold">No standalone Fold sources</h4>
          <p className="mt-1 max-w-md text-sm text-muted-foreground">
            Add a Fold endpoint and project ID when this project needs knowledge that is not
            attached to a Memory Space or Workspace.
          </p>
        </div>
      ) : (
        <div
          className="divide-y divide-border"
          role="list"
          aria-label="Standalone Fold sources"
        >
          {sources.map((source) => (
            <FoldSourceRow
              key={source.id}
              source={source}
              unindexed={unindexed.byProjectId.get(source.foldProjectId) ?? null}
              onRetried={unindexed.refresh}
              onEdit={() => setEditor({ mode: "edit", source })}
              onDelete={() => setDeleteTarget(source)}
            />
          ))}
          <div ref={sentinelRef} className="h-px" aria-hidden="true" />
          {isFetchingNextPage ? (
            <div
              className="flex min-h-11 items-center justify-center gap-2 text-xs text-muted-foreground"
              role="status"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Loading more…
            </div>
          ) : null}
        </div>
      )}

      <Sheet
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
      >
        <SheetContent
          side="right"
          className="flex w-full flex-col overflow-y-auto pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:max-w-md [&>button]:flex [&>button]:h-11 [&>button]:w-11 [&>button]:items-center [&>button]:justify-center"
        >
          {editor ? (
            <FoldSourceEditor
              key={editingSource?.id ?? "new-fold-source"}
              projectName={project.name}
              source={editingSource}
              onCancel={() => setEditor(null)}
              onSave={async (values) => {
                const requestProjectId = project.id;
                let capturedRef: VaultRef | undefined;
                try {
                  if (values.apiKey) {
                    const captured = await vault.create(
                      {
                        kind: "api-key",
                        title: `${values.displayName} Fold credential`,
                        description: `Credential for Fold project ${values.foldProjectId}.`,
                        tags: ["fold", "context-source"],
                        aliases: [values.displayName, values.foldProjectId, endpointLabel(values.endpointUrl)],
                        provenance: {
                          sourceType: "fold-source-ui-capture",
                          sourceName: values.displayName,
                          provider: "fold",
                          consumers: ["fold-source"],
                        },
                      },
                      values.apiKey,
                    );
                    capturedRef = captured.item.ref;
                  }
                  if (editingSource) {
                    await actions.update({
                      id: editingSource.id,
                      displayName: values.displayName,
                      endpointUrl: values.endpointUrl,
                      foldProjectId: values.foldProjectId,
                      ...(capturedRef ? { credentialRef: capturedRef } : {}),
                      linkToProject: values.linkToProject,
                    });
                    if (currentProjectIdRef.current !== requestProjectId) return;
                    toast.success(`Updated ${values.displayName}.`);
                  } else {
                    await actions.create({
                      displayName: values.displayName,
                      endpointUrl: values.endpointUrl,
                      foldProjectId: values.foldProjectId,
                      ...(capturedRef ? { credentialRef: capturedRef } : {}),
                      linkToProject: values.linkToProject,
                    });
                    if (currentProjectIdRef.current !== requestProjectId) return;
                    toast.success(`Added ${values.displayName}.`);
                  }
                } catch (error) {
                  if (capturedRef) await vault.delete(capturedRef).catch(() => {});
                  throw error;
                }
                setEditor(null);
              }}
            />
          ) : null}
        </SheetContent>
      </Sheet>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Fold source?</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget
                ? deleteDescription(deleteTarget)
                : "This removes the Player One connection and any saved API key."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="min-h-11" disabled={deleting}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              className="min-h-11 bg-destructive text-destructive-foreground hover:bg-destructive/90"
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault();
                if (deleteTarget) void deleteSource(deleteTarget);
              }}
            >
              {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {deleting ? "Deleting…" : "Delete connection"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function FoldSourceRow({
  source,
  unindexed,
  onRetried,
  onEdit,
  onDelete,
}: {
  source: FoldSource;
  /** The sweep's cached reading for this source's Fold project, when it has one. */
  unindexed?: FoldUnindexedBlock | null;
  onRetried?: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const updated = updatedLabel(source.updatedAt);

  return (
    <div className="py-3 pl-3 pr-6 sm:pl-4" role="listitem">
    <div
      className="flex flex-col gap-3 sm:min-h-16 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-sm font-semibold">{source.displayName}</h4>
          <Badge variant={source.linkedToProject ? "default" : "secondary"}>
            {source.linkedToProject ? "In project" : "Not in project"}
          </Badge>
          <Badge variant="outline">
            <KeyRound className="mr-1 h-3 w-3" />
            {source.hasApiKey ? "API key saved" : "No API key"}
          </Badge>
        </div>
        <div className="mt-2 grid min-w-0 gap-1 text-xs text-muted-foreground sm:grid-cols-2">
          <p className="truncate" title={source.endpointUrl}>
            Endpoint: {endpointLabel(source.endpointUrl)}
          </p>
          <p className="truncate">
            <Link
              to={`/admin/fold?project=${encodeURIComponent(source.foldProjectId)}`}
              className="text-primary hover:underline"
            >
              View Fold project
            </Link>
          </p>
          <p>
            Used in {source.linkedProjectCount} project
            {source.linkedProjectCount === 1 ? "" : "s"}
          </p>
          {updated ? <p>Updated {updated}</p> : null}
        </div>
      </div>
      <div className="flex shrink-0 gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 flex-1 px-3 text-xs sm:h-8 sm:min-h-8 sm:flex-none"
          aria-label={`Edit ${source.displayName}`}
          title={`Edit ${source.displayName}`}
          onClick={onEdit}
        >
          <Pencil className="h-3.5 w-3.5" />
          Edit
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-11 w-11 shrink-0 text-muted-foreground hover:text-destructive sm:h-8 sm:w-8"
          aria-label={`Delete ${source.displayName}`}
          title={`Delete ${source.displayName}`}
          onClick={onDelete}
        >
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
    </div>
    <FoldUnindexedStrip
      block={unindexed}
      projectName={source.displayName}
      runtimeId={unindexed?.runtime_id ?? null}
      onRetried={onRetried}
      className="mt-3"
    />
    </div>
  );
}

function FoldSourceEditor({
  projectName,
  source,
  onCancel,
  onSave,
}: {
  projectName: string;
  source: FoldSource | null;
  onCancel: () => void;
  onSave: (values: FoldSourceFormValues) => Promise<void>;
}) {
  const [submitError, setSubmitError] = useState<string | null>(null);
  const form = useForm<FoldSourceFormValues>({
    resolver: zodResolver(foldSourceSchema),
    defaultValues: {
      displayName: source?.displayName ?? "",
      endpointUrl: source?.endpointUrl ?? "",
      foldProjectId: source?.foldProjectId ?? "",
      apiKey: "",
      linkToProject: source?.linkedToProject ?? true,
    },
  });

  const submit = form.handleSubmit(async (values) => {
    setSubmitError(null);
    const cleanedValues = {
      ...values,
      displayName: values.displayName.trim(),
      endpointUrl: values.endpointUrl.trim(),
      foldProjectId: values.foldProjectId.trim(),
      apiKey: values.apiKey?.trim() || undefined, // secret-scan-ok: transient operator input
    };
    try {
      await onSave(cleanedValues);
      form.reset({ ...cleanedValues, apiKey: "" });
    } catch (error) {
      setSubmitError(
        error instanceof Error ? error.message : "The Fold source could not be saved.",
      );
    }
  });

  return (
    <>
      <SheetHeader className="pr-12">
        <SheetTitle>{source ? "Edit Fold Source" : "Add Fold Source"}</SheetTitle>
        <SheetDescription>
          {source
            ? "Update this standalone connection. The saved API key is never shown."
            : `Connect a standalone Fold project to ${projectName}.`}
        </SheetDescription>
      </SheetHeader>

      <Form {...form}>
        <form className="flex flex-1 flex-col" onSubmit={submit}>
          <div className="mt-6 space-y-5">
            <FormField
              control={form.control}
              name="displayName"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Display name</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      className="min-h-11"
                      autoComplete="off"
                      autoFocus
                      placeholder="Company knowledge"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="endpointUrl"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Endpoint URL</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      className="min-h-11"
                      type="url"
                      inputMode="url"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="https://fold.example.com"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="foldProjectId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Fold project ID</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      className="min-h-11"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="Fold project UUID"
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="apiKey"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>API key (optional)</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      className="min-h-11"
                      type="password"
                      autoComplete="new-password"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder={
                        source?.hasApiKey ? "Leave blank to keep the saved key" : "Enter an API key"
                      }
                    />
                  </FormControl>
                  <FormDescription>
                    {source?.hasApiKey
                      ? "A key is saved. Enter a replacement or leave this blank."
                      : "Sent directly to the encrypted vault and never shown again."}
                  </FormDescription>
                  <FormMessage />
                </FormItem>
              )}
            />

            <FormField
              control={form.control}
              name="linkToProject"
              render={({ field }) => (
                <FormItem className="flex min-h-14 items-center justify-between gap-4 rounded-lg border px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <FormLabel className="flex min-h-11 cursor-pointer items-center text-sm">
                      Use in {projectName}
                    </FormLabel>
                    <FormDescription>
                      Make this source available to agents working in this project.
                    </FormDescription>
                  </div>
                  <FormControl>
                    <Switch checked={field.value} onCheckedChange={field.onChange} />
                  </FormControl>
                </FormItem>
              )}
            />

            {submitError ? (
              <Alert variant="destructive">
                <AlertCircle aria-hidden="true" />
                <AlertTitle>Fold source not saved</AlertTitle>
                <AlertDescription>{submitError}</AlertDescription>
              </Alert>
            ) : null}
          </div>

          <SheetFooter className="mt-auto gap-2 border-t pt-6 sm:space-x-0">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={form.formState.isSubmitting}
              onClick={onCancel}
            >
              Cancel
            </Button>
            <Button type="submit" className="min-h-11" disabled={form.formState.isSubmitting}>
              {form.formState.isSubmitting ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {form.formState.isSubmitting
                ? "Saving…"
                : source
                  ? "Save changes"
                  : "Add Fold Source"}
            </Button>
          </SheetFooter>
        </form>
      </Form>
    </>
  );
}

function FoldSourcesSkeleton() {
  return (
    <div
      className="divide-y divide-border"
      role="status"
      aria-label="Loading Fold sources"
    >
      <span className="sr-only">Loading Fold sources</span>
      {[0, 1, 2].map((item) => (
        <div key={item} className="space-y-3 p-4">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-4 w-full max-w-lg" />
        </div>
      ))}
    </div>
  );
}
