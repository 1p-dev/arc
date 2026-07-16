import { useCallback, useEffect, useRef, useState } from "react";
import { Upload, CheckCircle2, AlertCircle, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useGateway } from "@/gateway/hooks";
import {
  useBackupApi,
  type CollisionResolution,
  type EntityDiff,
  type ImportDiff,
  type ImportPlan,
  type ImportRecord,
  type ImportResolution,
} from "@/gateway/backupApi";
import { toast } from "sonner";
import { useProject } from "@/contexts/ProjectContext";

function describePlanWarning(warning: ImportPlan["warnings"][number]): string {
  if (
    warning.code === "fold_source_missing" ||
    warning.code === "fold_source_ambiguous"
  ) {
    const sourceName = warning.sourceName?.trim();
    const sourceSlug = warning.foldProjectSlug?.trim();
    const source = sourceName
      ? `‘${sourceName}’${sourceSlug && sourceSlug !== sourceName ? ` (${sourceSlug})` : ""}`
      : sourceSlug
        ? `‘${sourceSlug}’`
        : "this archived source";
    if (warning.code === "fold_source_missing") {
      return `The import will skip the knowledge-source connection for ${source}: no matching Fold source exists on this instance.`;
    }
    const candidateCount = warning.candidateSourceIds?.length;
    const matches = candidateCount
      ? `${candidateCount} local Fold sources match it`
      : "more than one local Fold source matches it";
    return `The import will skip the knowledge-source connection for ${source}: ${matches}.`;
  }
  return `${warning.code}: ${warning.entityKey ?? warning.sourceProjectId ?? "archive"}`;
}

interface UploadSlot {
  file: File;
  progress: number;
  done: boolean;
  error?: string;
}

const ENTITY_TYPE_LABELS: Record<EntityDiff["type"], string> = {
  agent: "Agent",
  skill: "Skill",
  projectSkill: "Project skill",
  systemNote: "System note",
  workspace: "Workspace",
  job: "Job",
  flow: "Flow",
  flowProvider: "Flow provider",
  memorySystem: "Memory Space",
  scheduledTask: "Scheduled Task",
  contactList: "Contact list",
  chat: "Chat",
  projects: "Legacy project snapshot",
};

export default function ImportsPanel() {
  const api = useBackupApi();
  const gateway = useGateway();
  const { projects } = useProject();
  const [importId, setImportId] = useState<string | null>(null);
  const [status, setStatus] = useState<ImportRecord | null>(null);
  const [slots, setSlots] = useState<UploadSlot[]>([]);
  const [diff, setDiff] = useState<ImportDiff | null>(null);
  const [resolutions, setResolutions] = useState<Record<string, CollisionResolution>>({});
  const [selectedEntities, setSelectedEntities] = useState<Set<string>>(new Set());
  const [projectIdMap, setProjectIdMap] = useState<Record<string, string>>({});
  const [projectCreateNames, setProjectCreateNames] = useState<Record<string, string>>({});
  const [entityIdMap, setEntityIdMap] = useState<Record<string, string>>({});
  const [targetProjectId, setTargetProjectId] = useState("");
  const [linkExisting, setLinkExisting] = useState<Set<string>>(new Set());
  const [reviewedPlan, setReviewedPlan] = useState<{ key: string; plan: ImportPlan } | null>(null);
  const [applying, setApplying] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const reset = () => {
    setImportId(null);
    setStatus(null);
    setSlots([]);
    setDiff(null);
    setResolutions({});
    setSelectedEntities(new Set());
    setProjectIdMap({});
    setProjectCreateNames({});
    setEntityIdMap({});
    setTargetProjectId("");
    setLinkExisting(new Set());
    setReviewedPlan(null);
  };

  const pollStatus = useCallback(async () => {
    if (!importId) return;
    const s = await api.getImportStatus(importId);
    if (s) setStatus(s);
  }, [api, importId]);

  useEffect(() => {
    if (
      !importId ||
      status?.status === "applied" ||
      status?.status === "failed" ||
      status?.status === "needs_attention"
    ) return;
    const t = setInterval(pollStatus, 2000);
    return () => clearInterval(t);
  }, [importId, status?.status, pollStatus]);

  const onFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const arr = Array.from(files).filter((f) => f.name.endsWith(".zip"));
    if (arr.length === 0) {
      toast.error("Select one or more .zip parts");
      return;
    }

    // Create import session if not yet created
    let id = importId;
    if (!id) {
      try {
        const created = await api.createImport();
        id = created.importId;
        setImportId(id);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
        return;
      }
    }

    const nextSlots: UploadSlot[] = arr.map((f) => ({ file: f, progress: 0, done: false }));
    setSlots((prev) => [...prev, ...nextSlots]);

    for (let i = 0; i < nextSlots.length; i++) {
      const slot = nextSlots[i];
      try {
        await uploadBackupPart(gateway, id!, slot.file, (p) => {
          setSlots((prev) => {
            const next = [...prev];
            const idx = next.findIndex((s) => s.file === slot.file);
            if (idx >= 0) next[idx] = { ...next[idx], progress: p };
            return next;
          });
        });
        setSlots((prev) => {
          const next = [...prev];
          const idx = next.findIndex((s) => s.file === slot.file);
          if (idx >= 0) next[idx] = { ...next[idx], progress: 1, done: true };
          return next;
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setSlots((prev) => {
          const next = [...prev];
          const idx = next.findIndex((s) => s.file === slot.file);
          if (idx >= 0) next[idx] = { ...next[idx], error: msg };
          return next;
        });
        toast.error(`Upload failed: ${msg}`);
      }
    }
    await pollStatus();
  };

  const runPreview = async () => {
    if (!importId) return;
    try {
      const d = await api.previewImport(importId);
      setDiff(d);
      setReviewedPlan(null);
      setSelectedEntities(new Set(d.entities.map((entity) => `${entity.type}:${entity.id}`)));
      setProjectIdMap(Object.fromEntries(
        d.projectMappings
          .filter((mapping) => mapping.status === "automatic" || mapping.status === "create")
          .flatMap((mapping) => mapping.targetProjectId
            ? [[mapping.sourceProjectId, mapping.targetProjectId] as const]
            : []),
      ));
      setProjectCreateNames(Object.fromEntries(
        d.projects.map((project) => [project.sourceId, project.name]),
      ));
      // Merge, never destroy: default every COLLISION to "skip" so an import
      // leaves existing items untouched. New items are created regardless;
      // overwriting an existing item is an explicit per-item opt-in.
      const res: Record<string, CollisionResolution> = {};
      for (const e of d.entities) {
        res[`${e.type}:${e.id}`] = "skip";
      }
      setResolutions(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const runApply = async () => {
    if (!importId || !diff) return;
    // What the apply will actually write: every NEW item is created; an EXISTING
    // (collision) item is written only if you chose "overwrite". Missing-dep
    // items are skipped. This mirrors the merge-by-default behaviour.
    const created = diff.entities.filter((e) => e.action === "new").length;
    const overwritten = diff.entities.filter(
      (e) => e.action === "collision" && resolutions[`${e.type}:${e.id}`] === "overwrite",
    ).length;
    const skipped = diff.entities.length - created - overwritten;
    if (
      !window.confirm(
        `Apply import?\n\n• ${created} new item(s) created\n• ${overwritten} existing item(s) overwritten\n• ${skipped} left untouched\n\nNothing else is changed or deleted.`,
      )
    )
      return;
    setApplying(true);
    try {
      const result = await api.applyImport(importId, {
        ...currentResolution(),
        ...(reviewedPlan?.key === planKey ? { expectedPlan: reviewedPlan.plan } : {}),
      });
      toast.success(`Applied ${result.applied}, skipped ${result.skipped}`);
      await pollStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  const currentResolution = (): ImportResolution => ({
    perEntity: resolutions,
    missingDeps: "skip",
    selectedEntityKeys: [...selectedEntities].sort(),
    projectIdMap,
    projectCreateNames,
    entityIdMap,
    ...(targetProjectId ? { targetProjectId } : {}),
    linkExistingToProjects: [...linkExisting].sort(),
  });
  const planKey = JSON.stringify(currentResolution());
  const currentPlan = reviewedPlan?.key === planKey ? reviewedPlan.plan : null;
  const mappingsIncomplete = diff?.projectMappings.some(
    (mapping) => !projectIdMap[mapping.sourceProjectId],
  ) ?? false;
  const runPlan = async () => {
    if (!importId) return;
    try {
      const plan = await api.planImport(importId, currentResolution());
      if (!plan) {
        toast.info("Legacy V1 imports use the target-project fallback instead of a V2 graph plan");
        return;
      }
      setReviewedPlan({ key: planKey, plan });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="space-y-4">
      <Card className="rounded-lg border-border shadow-sm p-6">
        <h2 className="text-lg font-semibold mb-1">Upload Backup</h2>
        <p className="text-xs text-muted-foreground mb-4">
          Select all zip parts from a previous export. Drag them in or pick them together.
        </p>
        <div
          className="rounded-lg border-2 border-dashed border-border bg-card/40 p-10 text-center hover:border-primary hover:bg-sidebar-accent/40 transition-colors cursor-pointer"
          onClick={() => fileInputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
          }}
          onDrop={(e) => {
            e.preventDefault();
            onFiles(e.dataTransfer.files);
          }}
        >
          <div className="w-12 h-12 rounded-lg bg-sidebar-accent flex items-center justify-center mx-auto mb-3">
            <Upload className="w-6 h-6 text-brand-icon" strokeWidth={1.75} />
          </div>
          <div className="text-sm">
            <span className="text-primary font-semibold">Choose files</span>
            <span className="text-muted-foreground"> or drag and drop</span>
          </div>
          <div className="text-xs text-muted-foreground mt-1">.zip parts only</div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip"
            multiple
            className="hidden"
            onChange={(e) => onFiles(e.target.files)}
          />
        </div>
        {slots.length > 0 && (
          <div className="mt-4 space-y-2">
            {slots.map((s, i) => (
              <div key={`${s.file.name}-${i}`} className="flex items-center gap-3 text-sm">
                {s.error ? (
                  <XCircle className="w-4 h-4 text-destructive shrink-0" />
                ) : s.done ? (
                  <CheckCircle2 className="w-4 h-4 text-[hsl(var(--status-done))] shrink-0" />
                ) : (
                  <div className="w-4 h-4 border-2 border-primary border-t-transparent rounded-full animate-spin shrink-0" />
                )}
                <span className="flex-1 truncate font-mono">{s.file.name}</span>
                <span className="text-xs text-muted-foreground w-12 text-right">
                  {Math.round(s.progress * 100)}%
                </span>
              </div>
            ))}
          </div>
        )}
        {status && (
          <div className="mt-3 text-sm text-muted-foreground">
            Status: <span className="font-medium text-foreground">{status.status}</span>
            {status.partCount != null && (
              <> · {status.partsReceived}/{status.partCount} parts</>
            )}
          </div>
        )}
        {status?.status === "staged" && !diff && (
          <div className="mt-3">
            <Button onClick={runPreview}>Preview Diff</Button>
          </div>
        )}
        {(importId || slots.length > 0) && (
          <div className="mt-3">
            <Button variant="ghost" size="sm" onClick={reset}>
              Reset
            </Button>
          </div>
        )}
      </Card>

      {diff && (
        <Card className="rounded-lg border-border shadow-sm p-6">
          <h2 className="text-lg font-semibold mb-1">Preview</h2>
          <p className="text-sm text-muted-foreground mb-3">
            Export {diff.exportId} · {diff.partCount} parts · {diff.entities.length} entities ·{" "}
            {diff.schemaVersionOk ? (
              <span className="text-[hsl(var(--status-done))]">schema ok</span>
            ) : (
              <span className="text-destructive">schema mismatch</span>
            )}
          </p>
          <DiffTable
            entities={diff.entities}
            resolutions={resolutions}
            setResolutions={setResolutions}
            selected={selectedEntities}
            setSelected={setSelectedEntities}
            linkExisting={linkExisting}
            setLinkExisting={setLinkExisting}
            entityIdMap={entityIdMap}
            setEntityIdMap={setEntityIdMap}
          />
          {(diff.projectMappings.length > 0 || diff.requiresTargetProject) && (
            <>
              <Separator className="my-4" />
              <ProjectMappings
                diff={diff}
                projects={projects}
                projectIdMap={projectIdMap}
                setProjectIdMap={setProjectIdMap}
                createNames={projectCreateNames}
                setCreateNames={setProjectCreateNames}
                targetProjectId={targetProjectId}
                setTargetProjectId={setTargetProjectId}
              />
            </>
          )}
          <Separator className="my-4" />
          {diff.schemaVersion >= 2 && (
            <div className="rounded-lg border border-border bg-muted/30 p-3 text-sm mb-4">
              {currentPlan ? (
                <div className="space-y-1">
                  <div className="font-medium">Exact import plan</div>
                  <div className="text-xs text-muted-foreground">
                    {currentPlan.entities.filter((entity) => entity.operation === "create").length} create ·{" "}
                    {currentPlan.entities.filter((entity) => entity.operation === "overwrite").length} overwrite ·{" "}
                    {currentPlan.entities.filter((entity) => entity.operation === "keep").length} use existing ·{" "}
                    {currentPlan.entities.filter((entity) => entity.operation === "skip").length} skip ·{" "}
                    {currentPlan.memberships.length} project link
                    {currentPlan.memberships.length === 1 ? "" : "s"} ·{" "}
                    {currentPlan.foldSourceConnections?.length ?? 0} knowledge-source connection
                    {(currentPlan.foldSourceConnections?.length ?? 0) === 1 ? "" : "s"}
                  </div>
                  {currentPlan.entities.some((entity) => entity.addedBy === "dependency") && (
                    <div className="text-xs text-muted-foreground">
                      Required dependencies are included and labelled in this reviewed plan.
                    </div>
                  )}
                  {currentPlan.warnings.map((warning, index) => (
                    <div key={`${warning.code}-${index}`} className={warning.blocking ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                      {describePlanWarning(warning)}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">
                  Review the server-generated plan after choosing resources, mappings and collision actions.
                </div>
              )}
            </div>
          )}
          <div className="flex items-center gap-2">
            {diff.schemaVersion >= 2 && (
              <Button
                variant="outline"
                onClick={runPlan}
                disabled={selectedEntities.size === 0 || mappingsIncomplete}
              >
                {currentPlan ? "Plan reviewed" : "Review exact plan"}
              </Button>
            )}
            <Button
              onClick={runApply}
              disabled={
                applying ||
                !diff.schemaVersionOk ||
                selectedEntities.size === 0 ||
                mappingsIncomplete ||
                (diff.requiresTargetProject && !targetProjectId) ||
                (diff.schemaVersion >= 2 && (!currentPlan || currentPlan.warnings.some((warning) => warning.blocking)))
              }
            >
              {applying ? "Applying…" : "Apply Import"}
            </Button>
          </div>
        </Card>
      )}
    </div>
  );
}

function DiffTable({
  entities,
  resolutions,
  setResolutions,
  selected,
  setSelected,
  linkExisting,
  setLinkExisting,
  entityIdMap,
  setEntityIdMap,
}: {
  entities: EntityDiff[];
  resolutions: Record<string, CollisionResolution>;
  setResolutions: (r: Record<string, CollisionResolution>) => void;
  selected: Set<string>;
  setSelected: (next: Set<string>) => void;
  linkExisting: Set<string>;
  setLinkExisting: (next: Set<string>) => void;
  entityIdMap: Record<string, string>;
  setEntityIdMap: (next: Record<string, string>) => void;
}) {
  const setRes = (key: string, value: CollisionResolution) => {
    setResolutions({ ...resolutions, [key]: value });
  };
  return (
    <div className="space-y-1 max-h-96 overflow-y-auto">
      {entities.map((e) => {
        const key = `${e.type}:${e.id}`;
        const actionColor =
          e.action === "new"
            ? "text-[hsl(var(--status-done))]"
            : e.action === "collision"
            ? "text-[hsl(var(--status-warn))]"
            : "text-destructive";
        return (
          <div key={key} className="border-b border-border/50 py-1">
          <div className="flex items-center gap-3 text-sm">
            <Checkbox
              checked={selected.has(key)}
              onCheckedChange={(checked) => {
                const next = new Set(selected);
                if (checked) next.add(key);
                else next.delete(key);
                setSelected(next);
              }}
              aria-label={`Import ${e.name}`}
            />
            <span className="text-xs uppercase text-muted-foreground w-28">
              {ENTITY_TYPE_LABELS[e.type]}
            </span>
            <span className="flex-1 truncate">{e.name}</span>
            <span className={`text-xs ${actionColor} w-24`}>
              {e.action === "missing_dep" ? (
                <span title={e.missing?.join(", ")}>
                  <AlertCircle className="w-3 h-3 inline mr-1" />
                  missing dep
                </span>
              ) : (
                e.action
              )}
            </span>
            {e.action === "collision" ? (
              <div className="flex items-center gap-2">
                <select
                  value={resolutions[key] ?? "skip"}
                  onChange={(ev) => setRes(key, ev.target.value as CollisionResolution)}
                  className="text-xs border border-border rounded px-1.5 py-1 bg-background"
                >
                  <option value="skip">keep existing</option>
                  <option value="overwrite">overwrite</option>
                </select>
                {(resolutions[key] ?? "skip") === "skip" && (
                  <label className="flex items-center gap-1 text-xs text-muted-foreground whitespace-nowrap">
                    <Checkbox
                      checked={linkExisting.has(key)}
                      onCheckedChange={(checked) => {
                        const next = new Set(linkExisting);
                        if (checked) next.add(key);
                        else next.delete(key);
                        setLinkExisting(next);
                      }}
                    />
                    add to project
                  </label>
                )}
              </div>
            ) : (
              <span className="text-xs text-muted-foreground w-28 text-right">
                {e.action === "new" ? "will create" : "skipped"}
              </span>
            )}
          </div>
          {e.action === "missing_dep" && (e.missing ?? []).map((dependency) => (
            <div key={dependency} className="ml-8 mt-1 flex items-center gap-2 text-xs text-muted-foreground">
              <span className="min-w-48 truncate" title={dependency}>{dependency}</span>
              <Input
                value={entityIdMap[dependency] ?? ""}
                onChange={(event) => setEntityIdMap({
                  ...entityIdMap,
                  [dependency]: event.target.value,
                })}
                placeholder="Compatible live target ID"
                className="h-7 max-w-64 text-xs"
                aria-label={`Live target ID for ${dependency}`}
              />
            </div>
          ))}
          {e.addedBy === "dependency" && (
            <div className="ml-8 mt-1 flex items-center gap-2 text-xs text-muted-foreground">
              <span className="min-w-48 truncate" title={e.dependencyReason}>
                {e.dependencyReason ?? "Required dependency"}
              </span>
              <Input
                value={entityIdMap[key] ?? ""}
                onChange={(event) => setEntityIdMap({
                  ...entityIdMap,
                  [key]: event.target.value,
                })}
                placeholder="Use compatible live target ID"
                className="h-7 max-w-64 text-xs"
                aria-label={`Live target ID for ${key}`}
              />
            </div>
          )}
          </div>
        );
      })}
    </div>
  );
}

function ProjectMappings({
  diff,
  projects,
  projectIdMap,
  setProjectIdMap,
  createNames,
  setCreateNames,
  targetProjectId,
  setTargetProjectId,
}: {
  diff: ImportDiff;
  projects: Array<{ id: string; name: string }>;
  projectIdMap: Record<string, string>;
  setProjectIdMap: (next: Record<string, string>) => void;
  createNames: Record<string, string>;
  setCreateNames: (next: Record<string, string>) => void;
  targetProjectId: string;
  setTargetProjectId: (value: string) => void;
}) {
  const sourceById = new Map(diff.projects.map((project) => [project.sourceId, project]));
  if (diff.requiresTargetProject) {
    return (
      <div className="space-y-1.5">
        <Label htmlFor="legacy-target-project">Target project for V1 resources</Label>
        <Select
          value={targetProjectId}
          onValueChange={setTargetProjectId}
        >
          <SelectTrigger id="legacy-target-project" className="w-full max-w-md">
            <SelectValue placeholder="Choose a target project…" />
          </SelectTrigger>
          <SelectContent>
            {projects.map((project) => (
              <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    );
  }
  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">Project mapping</h3>
        <p className="text-xs text-muted-foreground">
          Same-name matches require confirmation. Creating a project uses the editable target name below.
        </p>
      </div>
      {diff.projectMappings.map((mapping) => {
        const source = sourceById.get(mapping.sourceProjectId);
        const selectedTarget = projectIdMap[mapping.sourceProjectId] ?? "";
        const creating = selectedTarget === mapping.sourceProjectId &&
          !projects.some((project) => project.id === selectedTarget);
        return (
          <div key={mapping.sourceProjectId} className="grid gap-2 rounded-lg border border-border p-3 sm:grid-cols-2">
            <div>
              <div className="text-sm font-medium">{source?.name ?? mapping.sourceProjectId}</div>
              <div className="text-xs text-muted-foreground">{mapping.status}</div>
            </div>
            <div className="space-y-2">
              <Select
                value={selectedTarget}
                disabled={mapping.status === "automatic"}
                onValueChange={(value) => setProjectIdMap({
                  ...projectIdMap,
                  [mapping.sourceProjectId]: value,
                })}
              >
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Choose a target…" />
                </SelectTrigger>
                <SelectContent>
                  {!projects.some((project) => project.id === mapping.sourceProjectId) && (
                    <SelectItem value={mapping.sourceProjectId}>Create a new project</SelectItem>
                  )}
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {creating && (
                <Input
                  value={createNames[mapping.sourceProjectId] ?? source?.name ?? ""}
                  onChange={(event) => setCreateNames({
                    ...createNames,
                    [mapping.sourceProjectId]: event.target.value,
                  })}
                  aria-label={`Name for imported project ${source?.name ?? mapping.sourceProjectId}`}
                />
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Backup-part upload (chunked, reuses workspace-upload endpoints with a
// backup-import target).
// ---------------------------------------------------------------------------

interface GatewayClientLike {
  httpBaseUrl: string | null | undefined;
  token: string | null | undefined;
}

async function uploadBackupPart(
  gateway: GatewayClientLike,
  importId: string,
  file: File,
  onProgress: (fraction: number) => void,
): Promise<void> {
  const token = gateway.token;
  if (!token) throw new Error("Gateway not connected");

  // Relative same-origin paths: dev Vite proxies /__jobs__ to the instance and
  // the deployed UI shares the gateway origin, so neither needs CORS. An
  // absolute httpBaseUrl URL (localhost:3248 -> host.example.com) is cross-origin and
  // would be blocked, exactly like the serve-file download was.
  const startRes = await fetch("/__jobs__/workspace-upload/start", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      totalBytes: file.size,
      target: { type: "backup-import", importId, filename: file.name },
    }),
  });
  if (!startRes.ok) {
    const text = await startRes.text();
    throw new Error(`start failed: ${text}`);
  }
  const { uploadId } = (await startRes.json()) as { uploadId: string };

  const chunkSize = 8 * 1024 * 1024;
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(offset + chunkSize, file.size);
    const chunk = file.slice(offset, end);
    const chunkUrl = `/__jobs__/workspace-upload/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${offset}`;
    const res = await fetch(chunkUrl, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
      },
      body: chunk,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`chunk failed: ${text}`);
    }
    const { receivedBytes } = (await res.json()) as { receivedBytes: number };
    offset = receivedBytes;
    onProgress(offset / file.size);
  }

  const completeRes = await fetch("/__jobs__/workspace-upload/complete", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ uploadId }),
  });
  if (!completeRes.ok) {
    const text = await completeRes.text();
    throw new Error(`complete failed: ${text}`);
  }
}
