import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { AlertCircle, Database, KeyRound, Loader2, Pencil, Plus, Search, Trash2 } from "lucide-react";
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
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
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
import { ENTITY_PROJECTS_CARD_CLASS } from "@/components/projects/EntityProjectRow";
import { SECTION_LIST_CLASS, SectionCount, SectionHeader } from "@/components/SectionHeader";
import { type FoldSource, useFoldSourceActions, useFoldSources } from "@/gateway/foldSourcesApi";
import { useGateway } from "@/gateway/hooks";
import { createVaultApi, type VaultRef } from "@/gateway/vaultApi";
import { useInfiniteSentinel } from "@/hooks/useInfiniteSentinel";
import type { Project } from "@/monitors/projects";
import { ProjectListToolbar } from "./ProjectListToolbar";

const PAGE_SIZE = 50;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Fold Spaces' own rule for a space id. */
const SPACE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

function isEndpointUrl(value: string): boolean {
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
}

const ENDPOINT_RULE = "Use HTTPS without credentials, a query or a fragment. HTTP is available for localhost only.";

const foldSourceSchema = z
  .object({
    displayName: z.string().trim().min(1, "Enter a display name."),
    backend: z.enum(["fold", "fold-spaces"]),
    endpointUrl: z
      .string()
      .trim()
      .min(1, "Enter an endpoint URL.")
      .url("Enter a valid endpoint URL.")
      .refine(isEndpointUrl, ENDPOINT_RULE),
    foldProjectId: z.string().trim(),
    controlUrl: z.string().trim().optional(),
    apiKey: z.string().optional(), // secret-scan-ok: form schema, not a stored value
    /** Whether a token is saved already, so a Fold Space's edit may leave it blank. */
    hasSavedKey: z.boolean(),
    linkToProject: z.boolean(),
  })
  .superRefine((values, context) => {
    const space = values.backend === "fold-spaces";
    if (space ? !SPACE_ID_PATTERN.test(values.foldProjectId) : !UUID_PATTERN.test(values.foldProjectId)) {
      context.addIssue({
        code: "custom",
        path: ["foldProjectId"],
        message: space
          ? "Enter the space id: lower-case letters, digits and hyphens, as Fold Spaces shows it."
          : "Enter the Fold project UUID.",
      });
    }
    if (space && values.controlUrl && !isEndpointUrl(values.controlUrl)) {
      context.addIssue({ code: "custom", path: ["controlUrl"], message: ENDPOINT_RULE });
    }
    if (space && !values.hasSavedKey && !values.apiKey?.trim()) {
      context.addIssue({
        code: "custom",
        path: ["apiKey"],
        message: "A Fold Space needs a personal access token with the fold area.",
      });
    }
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
  const target =
    source.backend === "fold-spaces"
      ? `the Fold Space ‘${source.foldProjectId}’`
      : `the Fold project ‘${source.foldProjectId}’`;
  const projectScope =
    source.linkedProjectCount > 0
      ? ` from ${source.linkedProjectCount} ${
          source.linkedProjectCount === 1 ? "project" : "projects"
        }`
      : "";
  return (
    `Delete the Arc connection for ‘${source.displayName}’${projectScope}. ` +
    "Its vault item is kept, but this Fold connection loses permission to use it. " +
    `This does not delete ${target}.`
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
  const headingId = useId();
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

  const searched = debouncedSearchQuery.trim();

  return (
    <section aria-labelledby={headingId} className="min-w-0 space-y-5" data-testid="fold-sources-section">
      <SectionHeader
        headingId={headingId}
        testId="project-section-header"
        title="Fold Sources you have added"
        description="Standalone only: a source attached to a Memory Space or Workspace follows that resource."
        // No count while the list is out or after it failed.
        count={
          query.isPending || query.error ? undefined : (
            <SectionCount
              value={total}
              label={`${total === 1 ? "Fold Source" : "Fold Sources"}${searched ? ` matching "${searched}"` : ""}`}
            />
          )
        }
      />

      <div className="space-y-4">
        <ProjectListToolbar
          search={{ value: searchQuery, onChange: setSearchQuery, label: "Search added Fold Sources" }}
        >
          <Button
            type="button"
            size="sm"
            className="min-h-11 shrink-0 px-3 text-xs sm:h-8 sm:min-h-8"
            onClick={() => setEditor({ mode: "create" })}
          >
            <Plus className="h-3.5 w-3.5" />
            Add Fold Source
          </Button>
        </ProjectListToolbar>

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
        ) : sources.length === 0 && searched ? (
          <div className={`${ENTITY_PROJECTS_CARD_CLASS} flex flex-col items-center px-4 py-10 text-center`}>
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
          <div className={`${ENTITY_PROJECTS_CARD_CLASS} flex flex-col items-center px-4 py-10 text-center`}>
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
            className={SECTION_LIST_CLASS}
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
      </div>

      <Sheet
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
      >
        <SheetContent
          side="right"
          scrolls
          className="w-full sm:max-w-md"
          bodyClassName="flex flex-col [--window-band:4.75rem] [&_[data-sheet-close]]:flex [&_[data-sheet-close]]:h-11 [&_[data-sheet-close]]:w-11 [&_[data-sheet-close]]:items-center [&_[data-sheet-close]]:justify-center"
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
                        description:
                          values.backend === "fold-spaces"
                            ? `Personal access token for the Fold Space ${values.foldProjectId}.`
                            : `Credential for Fold project ${values.foldProjectId}.`,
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
                      ...(values.backend === "fold-spaces" ? { controlUrl: values.controlUrl ?? "" } : {}),
                      ...(capturedRef ? { credentialRef: capturedRef } : {}),
                      linkToProject: values.linkToProject,
                    });
                    if (currentProjectIdRef.current !== requestProjectId) return;
                    toast.success(`Updated ${values.displayName}.`);
                  } else {
                    await actions.create({
                      displayName: values.displayName,
                      backend: values.backend,
                      endpointUrl: values.endpointUrl,
                      foldProjectId: values.foldProjectId,
                      ...(values.backend === "fold-spaces" && values.controlUrl
                        ? { controlUrl: values.controlUrl }
                        : {}),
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
                : "This removes the Arc connection and any saved API key."}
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
    </section>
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
    <div className="px-4 py-3 first:rounded-t-xl last:rounded-b-xl" role="listitem">
    <div
      className="flex flex-col gap-3 sm:min-h-16 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-sm font-semibold">{source.displayName}</h4>
          <Badge variant={source.linkedToProject ? "default" : "secondary"}>
            {source.linkedToProject ? "In project" : "Not in project"}
          </Badge>
          {source.backend === "fold-spaces" ? <Badge variant="outline">Fold Space</Badge> : null}
          <Badge variant="outline">
            <KeyRound className="mr-1 h-3 w-3" />
            {source.hasApiKey ? "API key saved" : "No API key"}
          </Badge>
        </div>
        <div className="mt-2 grid min-w-0 gap-1 text-xs text-muted-foreground sm:grid-cols-2">
          <p className="truncate" title={source.endpointUrl}>
            Endpoint: {endpointLabel(source.endpointUrl)}
          </p>
          {source.backend === "fold-spaces" ? (
            <p className="truncate">Space: {source.foldProjectId}</p>
          ) : (
            <p className="truncate">
              <Link
                to={`/admin/fold?project=${encodeURIComponent(source.foldProjectId)}`}
                className="text-primary hover:underline"
              >
                View Fold project
              </Link>
            </p>
          )}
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
      backend: source?.backend ?? "fold",
      endpointUrl: source?.endpointUrl ?? "",
      foldProjectId: source?.foldProjectId ?? "",
      controlUrl: source?.controlUrl ?? "",
      apiKey: "",
      hasSavedKey: source?.hasApiKey ?? false,
      linkToProject: source?.linkedToProject ?? true,
    },
  });
  const isSpace = form.watch("backend") === "fold-spaces";

  const submit = form.handleSubmit(async (values) => {
    setSubmitError(null);
    const cleanedValues = {
      ...values,
      displayName: values.displayName.trim(),
      endpointUrl: values.endpointUrl.trim(),
      foldProjectId: values.foldProjectId.trim(),
      controlUrl: values.controlUrl?.trim() || undefined,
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
            {source ? null : (
              <FormField
                control={form.control}
                name="backend"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Kind</FormLabel>
                    <FormControl>
                      <RadioGroup
                        value={field.value}
                        onValueChange={field.onChange}
                        className="grid gap-2 sm:grid-cols-2"
                      >
                        <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm">
                          <RadioGroupItem value="fold" />
                          Fold server
                        </label>
                        <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm">
                          <RadioGroupItem value="fold-spaces" />
                          Fold Space
                        </label>
                      </RadioGroup>
                    </FormControl>
                    <FormDescription>
                      {isSpace
                        ? "A space hosted on Fold Spaces, reached with your personal access token."
                        : "A project on a Fold server, such as this instance's own."}
                    </FormDescription>
                  </FormItem>
                )}
              />
            )}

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
                  <FormLabel>{isSpace ? "Query address" : "Endpoint URL"}</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      className="min-h-11"
                      type="url"
                      inputMode="url"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder={isSpace ? "https://query.fold.example.com" : "https://fold.example.com"}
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
                  <FormLabel>{isSpace ? "Space id" : "Fold project ID"}</FormLabel>
                  <FormControl>
                    <Input
                      {...field}
                      className="min-h-11"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder={isSpace ? "docs-a1b2c3d4" : "Fold project UUID"}
                    />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />

            {isSpace ? (
              <FormField
                control={form.control}
                name="controlUrl"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Control address (optional)</FormLabel>
                    <FormControl>
                      <Input
                        {...field}
                        className="min-h-11"
                        type="url"
                        inputMode="url"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        placeholder="https://control.fold.example.com"
                      />
                    </FormControl>
                    <FormDescription>Where changes to the space will go. Search and reads need only the query address.</FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            ) : null}

            <FormField
              control={form.control}
              name="apiKey"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>{isSpace ? "Personal access token" : "API key (optional)"}</FormLabel>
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
      className={SECTION_LIST_CLASS}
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
