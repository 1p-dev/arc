import { useContext, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Brain, ChevronLeft, Eye, FileText, Loader2, Lock, Plus, RefreshCw, Trash2, Globe } from "lucide-react";
import ReactMarkdown from "react-markdown";
import PageShell from "@/components/PageShell";
import { useSession } from "@/contexts/SessionContext";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "sonner";
import { GatewayContext } from "@/gateway/store";
import { useMemorySystemList, useMemorySystemsMonitor, useV1EngramCandidate } from "@/monitors/hooks";
import { memorySystemsMonitor } from "@/monitors/instances";
import {
  deleteMemorySystem,
  getMemorySystem,
  setMemorySystemSettings,
  triggerSleep,
  updateMemorySystemAccess,
  upgradeEngram,
  type AccessAgentEntry,
  type AccessJson,
  type MemorySystemDetail,
  type MemorySystemRow,
  type MemorySystemSettings,
} from "@/monitors/memory-systems";

const CREATE_PROMPT = "I'd like to create a new memory system";

export default function Memories() {
  const gw = useContext(GatewayContext);
  const navigate = useNavigate();
  const { resetChat } = useSession();
  const systems = useMemorySystemList();
  const v1Candidate = useV1EngramCandidate();
  const { loading } = useMemorySystemsMonitor();
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);

  async function openCreateChat() {
    // Reset to a fresh main chat. Until the create-skill ships with a proper
    // composer-seed hook, copy the prompt to clipboard so the operator can
    // paste it. (When the create-skill lands, replace this with a direct
    // composer.send via route state.)
    try {
      await navigator.clipboard.writeText(CREATE_PROMPT);
      toast.success("Prompt copied — paste it to start", {
        description: CREATE_PROMPT,
      });
    } catch {
      toast.info("Type this to start", { description: CREATE_PROMPT });
    }
    resetChat();
    navigate("/");
  }

  // Resolve a workspace path so the monitor can detect v1 engram candidates.
  // Fetched once on mount; if there are multiple workspaces we pick the
  // default (`main` if present, otherwise the first).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await gw.request("workspace.list", {});
        if (!res.ok || cancelled) return;
        const list = res.payload as Array<{ id: string; localPath: string }>;
        const main = list.find((w) => w.id === "main") ?? list[0];
        if (main?.localPath) memorySystemsMonitor.setWorkspacePath(main.localPath);
      } catch {
        // workspace.list optional; UI still works without v1-engram detection
      }
    })();
    return () => { cancelled = true; };
  }, [gw]);

  if (selectedSlug) {
    return <MemoryDetail slug={selectedSlug} onBack={() => setSelectedSlug(null)} />;
  }

  return (
    <PageShell maxWidth="full">
      <div className="max-w-5xl mx-auto">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-3">
            <Brain className="w-7 h-7 text-brand-icon" strokeWidth={2} />
            <h1 className="text-2xl font-semibold">Memories</h1>
          </div>
          <Button onClick={openCreateChat}>
            <Plus className="w-4 h-4 mr-2" /> New
          </Button>
        </div>
        <p className="text-sm text-muted-foreground mb-6">
          Storage spaces this instance can read from and write to. Each memory system has its own contract:
          who reads it, who writes, how content is filed. <span className="text-foreground font-medium">Internal</span> memories
          stay private to your instance; <span className="text-foreground font-medium">public</span> ones are surfaced to bots,
          customers, and the world.
        </p>

        {v1Candidate && !systems.some((s) => s.slug === "engram") && (
          <UpgradeEngramCard
            engramRoot={v1Candidate.engram_root}
            workspacePath={v1Candidate.workspace_path}
          />
        )}

        {systems.length === 0 && !loading && !v1Candidate && <EmptyState />}

        {systems.length > 0 && (
          <Card className="overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[180px]">Name</TableHead>
                  <TableHead className="w-[110px]">Audience</TableHead>
                  <TableHead>Purpose</TableHead>
                  <TableHead className="w-[160px]">Updated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {systems.map((s) => (
                  <TableRow
                    key={s.slug}
                    className="cursor-pointer hover:bg-accent/40"
                    onClick={() => setSelectedSlug(s.slug)}
                  >
                    <TableCell className="font-medium">{s.slug}</TableCell>
                    <TableCell><AudienceBadge audience={s.audience} /></TableCell>
                    <TableCell className="text-sm text-muted-foreground line-clamp-1">{s.purpose ?? "—"}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{formatDate(s.updated_at)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        )}
      </div>
    </PageShell>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function AudienceBadge({ audience }: { audience: "internal" | "public" }) {
  if (audience === "public") {
    return (
      <Badge variant="destructive" className="gap-1">
        <Globe className="w-3 h-3" /> public
      </Badge>
    );
  }
  return (
    <Badge variant="secondary" className="gap-1">
      <Lock className="w-3 h-3" /> internal
    </Badge>
  );
}

function formatDate(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  } catch {
    return iso;
  }
}

function EmptyState() {
  return (
    <Card className="p-8 border-dashed text-center">
      <p className="text-sm font-medium mb-1">No memory systems yet</p>
      <p className="text-sm text-muted-foreground">
        Memory systems will appear here once they&apos;re registered. Engram gets registered automatically by the
        v0.2.2 upgrade; new systems are registered when you create them.
      </p>
    </Card>
  );
}

function UpgradeEngramCard({ engramRoot, workspacePath }: { engramRoot: string; workspacePath: string }) {
  const gw = useContext(GatewayContext);
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    try {
      const result = await upgradeEngram(gw, workspacePath, null);
      toast.success(
        `Engram upgraded. Generated ${result.generated.length} file${result.generated.length === 1 ? "" : "s"}` +
          (result.skipped.length > 0 ? `; ${result.skipped.length} already existed.` : "."),
      );
    } catch (e: any) {
      toast.error(e?.message ?? "Engram upgrade failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-5 mb-6 border-2 border-dashed border-primary/30 bg-primary/5">
      <div className="flex items-start gap-4">
        <div className="rounded-full bg-primary/10 p-2.5 shrink-0">
          <RefreshCw className="w-5 h-5 text-primary" />
        </div>
        <div className="flex-1 min-w-0">
          <p className="font-medium mb-1">Engram needs upgrading</p>
          <p className="text-sm text-muted-foreground mb-3">
            Found an engram folder at <code className="text-foreground/80">{engramRoot}</code> without the four
            contract files (README, READ, WRITE, access.json). Generating them lets the new memory tools operate
            on it. Your engram content won&apos;t be moved or changed.
          </p>
          <Button onClick={run} disabled={busy}>
            {busy ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
            Generate contract files
          </Button>
        </div>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Detail view
// ---------------------------------------------------------------------------

function MemoryDetail({ slug, onBack }: { slug: string; onBack: () => void }) {
  const gw = useContext(GatewayContext);
  const [detail, setDetail] = useState<MemorySystemDetail | null>(null);
  const [settings, setSettings] = useState<MemorySystemSettings | null>(null);
  const [inboxCount, setInboxCount] = useState<number>(0);
  const [sleepRunning, setSleepRunning] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // Refetch when the slug changes OR when the monitor fires an update event.
  const systems = useMemorySystemList();
  const lastUpdated = useMemo(() => systems.find((s) => s.slug === slug)?.updated_at, [systems, slug]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getMemorySystem(gw, slug).then(
      (resp) => {
        if (cancelled) return;
        setDetail(resp.system);
        setSettings(resp.settings);
        setInboxCount(resp.inbox_count);
        setSleepRunning(resp.sleep_running);
        setError(null);
        setLoading(false);
      },
      (e) => { if (!cancelled) { setError(e?.message ?? "Failed to load"); setLoading(false); } },
    );
    return () => { cancelled = true; };
  }, [gw, slug, lastUpdated]);

  return (
    <PageShell maxWidth="full">
      <div className="max-w-5xl mx-auto">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4 transition-colors"
        >
          <ChevronLeft className="w-4 h-4" /> Back to all memories
        </button>

        {loading && !detail && (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
          </div>
        )}

        {error && (
          <Card className="p-5 border-destructive/40 bg-destructive/5">
            <p className="text-sm text-destructive">{error}</p>
          </Card>
        )}

        {detail && (
          <MemoryDetailContent
            detail={detail}
            settings={settings}
            inboxCount={inboxCount}
            sleepRunning={sleepRunning}
            onDeleted={onBack}
          />
        )}
      </div>
    </PageShell>
  );
}

function MemoryDetailContent({
  detail,
  settings,
  inboxCount,
  sleepRunning,
  onDeleted,
}: {
  detail: MemorySystemDetail;
  settings: MemorySystemSettings | null;
  inboxCount: number;
  sleepRunning: boolean;
  onDeleted: () => void;
}) {
  const gw = useContext(GatewayContext);

  async function onDelete() {
    if (!confirm(`Remove "${detail.slug}" from the registry?\n\nThis does not delete files on disk; it just unregisters the memory system from the registry. You can re-register it later.`)) return;
    try {
      await deleteMemorySystem(gw, detail.slug);
      toast.success(`"${detail.slug}" unregistered.`);
      onDeleted();
    } catch (e: any) {
      toast.error(e?.message ?? "Delete failed");
    }
  }

  return (
    <>
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <Brain className="w-7 h-7 text-brand-icon" strokeWidth={2} />
          <h1 className="text-2xl font-semibold">{detail.slug}</h1>
          <AudienceBadge audience={detail.audience} />
          {detail.is_legacy_engram && <Badge variant="outline" className="text-xs">legacy engram layout</Badge>}
        </div>
        <Button variant="ghost" size="sm" onClick={onDelete}>
          <Trash2 className="w-4 h-4 mr-2" /> Unregister
        </Button>
      </div>

      {detail.purpose && (
        <p className="text-sm text-muted-foreground mb-5">{detail.purpose}</p>
      )}

      <div className="text-xs text-muted-foreground mb-5 flex flex-wrap gap-x-4 gap-y-1">
        <span><span className="font-medium text-foreground/80">Path:</span> <code>{detail.system_root}</code></span>
        {detail.fold_project && (
          <span><span className="font-medium text-foreground/80">Fold project:</span> <code>{detail.fold_project}</code></span>
        )}
        <span><span className="font-medium text-foreground/80">Categories:</span> {detail.categories.length === 0 ? "—" : detail.categories.join(", ")}</span>
      </div>

      <Tabs defaultValue="readme">
        <TabsList>
          <TabsTrigger value="readme"><FileText className="w-3.5 h-3.5 mr-1.5" />README</TabsTrigger>
          <TabsTrigger value="read"><Eye className="w-3.5 h-3.5 mr-1.5" />READ</TabsTrigger>
          <TabsTrigger value="write"><FileText className="w-3.5 h-3.5 mr-1.5" />WRITE</TabsTrigger>
          <TabsTrigger value="access"><Lock className="w-3.5 h-3.5 mr-1.5" />Access</TabsTrigger>
          <TabsTrigger value="sleep"><RefreshCw className="w-3.5 h-3.5 mr-1.5" />Sleep</TabsTrigger>
        </TabsList>
        <TabsContent value="readme">
          <MarkdownCard text={detail.readme_md} placeholder="README.md missing" />
        </TabsContent>
        <TabsContent value="read">
          <MarkdownCard text={detail.read_md} placeholder="READ.md missing" />
        </TabsContent>
        <TabsContent value="write">
          <MarkdownCard text={detail.write_md} placeholder="WRITE.md missing" />
        </TabsContent>
        <TabsContent value="access">
          <AccessEditor slug={detail.slug} initial={detail.access_json} audience={detail.audience} />
        </TabsContent>
        <TabsContent value="sleep">
          <SleepEditor
            slug={detail.slug}
            settings={settings}
            inboxCount={inboxCount}
            sleepRunning={sleepRunning}
            lastSleepAt={detail.last_sleep_at}
          />
        </TabsContent>
      </Tabs>
    </>
  );
}

function SleepEditor({
  slug,
  settings,
  inboxCount,
  sleepRunning,
  lastSleepAt,
}: {
  slug: string;
  settings: MemorySystemSettings | null;
  inboxCount: number;
  sleepRunning: boolean;
  lastSleepAt: string | null;
}) {
  const gw = useContext(GatewayContext);
  const [thresholdFiles, setThresholdFiles] = useState(settings?.sleep.threshold_files ?? 10);
  const [thresholdMinutes, setThresholdMinutes] = useState(settings?.sleep.threshold_minutes ?? 60);
  const [enabled, setEnabled] = useState(settings?.sleep.enabled ?? true);
  const [saving, setSaving] = useState(false);
  const [triggering, setTriggering] = useState(false);

  // Reset when row updates (e.g. operator-edited settings.json on disk)
  useEffect(() => {
    if (!settings) return;
    setThresholdFiles(settings.sleep.threshold_files);
    setThresholdMinutes(settings.sleep.threshold_minutes);
    setEnabled(settings.sleep.enabled);
  }, [settings]);

  const isDirty =
    settings != null &&
    (thresholdFiles !== settings.sleep.threshold_files ||
      thresholdMinutes !== settings.sleep.threshold_minutes ||
      enabled !== settings.sleep.enabled);

  async function save() {
    setSaving(true);
    try {
      await setMemorySystemSettings(gw, slug, {
        sleep: { threshold_files: thresholdFiles, threshold_minutes: thresholdMinutes, enabled },
      });
      toast.success("Sleep settings saved");
    } catch (e: any) {
      toast.error(e?.message ?? "Save failed");
    } finally {
      setSaving(false);
    }
  }

  async function runNow() {
    setTriggering(true);
    try {
      const result = (await triggerSleep(gw, slug)) as { status?: string; message?: string };
      if (result?.status === "completed") {
        toast.success(`Sleep run finished on "${slug}"`);
      } else if (result?.status === "skipped") {
        toast.info(`Sleep skipped: ${result?.message ?? "another system is sleeping"}`);
      } else {
        toast.error(`Sleep ${result?.status ?? "failed"}: ${result?.message ?? "unknown"}`);
      }
    } catch (e: any) {
      toast.error(e?.message ?? "Sleep trigger failed");
    } finally {
      setTriggering(false);
    }
  }

  return (
    <Card className="p-5 mt-3">
      <blockquote className="border-l-4 border-primary bg-primary/5 px-4 py-3 mb-5 text-sm text-foreground/80">
        Sleep tidies this memory. It reads new entries from the inbox and files them into the right places.{" "}
        <span className="text-foreground/60">Ask your agent for more info!</span>
      </blockquote>

      {sleepRunning && (
        <div className="flex items-center gap-3 rounded-md bg-primary/5 border border-primary/30 px-4 py-3 mb-5">
          <Loader2 className="w-4 h-4 animate-spin text-primary" />
          <div className="text-sm">
            <div className="font-medium text-foreground">Sleeping…</div>
            <div className="text-xs text-muted-foreground">Reading inbox and organising into concepts via engram-style consolidation.</div>
          </div>
        </div>
      )}

      <div className="grid grid-cols-3 gap-4 mb-5 text-sm">
        <div>
          <div className="text-xs text-muted-foreground mb-1">Pending in inbox</div>
          <div className="text-lg font-semibold">{inboxCount}</div>
        </div>
        <div>
          <div className="text-xs text-muted-foreground mb-1">Last sleep</div>
          <div className="text-lg font-semibold">{lastSleepAt ? formatDate(lastSleepAt) : "never"}</div>
        </div>
        <div>
          <div className="text-xs text-muted-foreground mb-1">Status</div>
          <div className="text-lg font-semibold">{sleepRunning ? "running" : enabled ? "scheduled" : "disabled"}</div>
        </div>
      </div>

      <div className="border-t pt-5">
        <div className="flex items-center justify-between mb-4">
          <div>
            <Label htmlFor={`sleep-enabled-${slug}`} className="text-sm font-medium">Sleep enabled</Label>
            <p className="text-xs text-muted-foreground mt-0.5">Off disables sleep entirely for this memory system.</p>
          </div>
          <Switch id={`sleep-enabled-${slug}`} checked={enabled} onCheckedChange={setEnabled} />
        </div>

        <div className="grid grid-cols-2 gap-4 mb-4">
          <div>
            <Label htmlFor={`threshold-files-${slug}`} className="text-xs text-muted-foreground">When inbox has at least</Label>
            <div className="flex items-center gap-2 mt-1">
              <Input
                id={`threshold-files-${slug}`}
                type="number"
                min={1}
                value={thresholdFiles}
                onChange={(e) => setThresholdFiles(Math.max(1, parseInt(e.target.value, 10) || 1))}
                disabled={!enabled}
                className="w-24"
              />
              <span className="text-sm text-muted-foreground">files</span>
            </div>
          </div>
          <div>
            <Label htmlFor={`threshold-minutes-${slug}`} className="text-xs text-muted-foreground">…or every</Label>
            <div className="flex items-center gap-2 mt-1">
              <Input
                id={`threshold-minutes-${slug}`}
                type="number"
                min={1}
                value={thresholdMinutes}
                onChange={(e) => setThresholdMinutes(Math.max(1, parseInt(e.target.value, 10) || 1))}
                disabled={!enabled}
                className="w-24"
              />
              <span className="text-sm text-muted-foreground">minutes</span>
            </div>
          </div>
        </div>

        <p className="text-xs text-muted-foreground mb-5">
          Whichever fires first triggers a sleep pass. One sleep runs at a time across the whole instance.
        </p>

        <div className="flex items-center justify-between pt-4 border-t">
          <Button variant="outline" onClick={runNow} disabled={triggering || sleepRunning}>
            {triggering ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <RefreshCw className="w-4 h-4 mr-2" />}
            Sleep now
          </Button>
          <Button onClick={save} disabled={!isDirty || saving}>
            {saving ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
            Save settings
          </Button>
        </div>
      </div>
    </Card>
  );
}

function MarkdownCard({ text, placeholder }: { text: string | null; placeholder: string }) {
  if (!text) {
    return (
      <Card className="p-6 mt-3 border-dashed">
        <p className="text-sm text-muted-foreground italic">{placeholder}</p>
      </Card>
    );
  }
  return (
    <Card className="p-6 mt-3">
      <div className="prose prose-sm max-w-none dark:prose-invert prose-headings:font-semibold prose-pre:bg-muted prose-code:before:content-none prose-code:after:content-none">
        <ReactMarkdown>{text}</ReactMarkdown>
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Access editor — r/w/p toggles per agent, add/remove agent, save back
// ---------------------------------------------------------------------------

function AccessEditor({
  slug,
  initial,
  audience,
}: {
  slug: string;
  initial: AccessJson;
  audience: "internal" | "public";
}) {
  const gw = useContext(GatewayContext);
  const [draft, setDraft] = useState<AccessJson>(() => deepClone(initial));
  const [newAgent, setNewAgent] = useState("");
  const [saving, setSaving] = useState(false);

  // Reset draft when the row updates underneath us (e.g. another tab edited)
  useEffect(() => { setDraft(deepClone(initial)); }, [initial]);

  const isDirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(initial), [draft, initial]);

  function setFlag(agent: string, flag: keyof AccessAgentEntry, value: boolean) {
    setDraft((d) => ({
      ...d,
      agents: { ...d.agents, [agent]: { ...d.agents[agent], [flag]: value } },
    }));
  }

  function addAgent() {
    const name = newAgent.trim();
    if (!name) return;
    if (draft.agents[name]) {
      toast.error(`"${name}" is already listed`);
      return;
    }
    setDraft((d) => ({
      ...d,
      agents: { ...d.agents, [name]: { r: true, w: false, s: true } },
    }));
    setNewAgent("");
  }

  function removeAgent(agent: string) {
    if (agent === "*") return;
    setDraft((d) => {
      const next = { ...d.agents };
      delete next[agent];
      return { ...d, agents: next };
    });
  }

  async function save() {
    setSaving(true);
    try {
      await updateMemorySystemAccess(gw, slug, draft);
      toast.success("Access updated");
    } catch (e: any) {
      toast.error(e?.message ?? "Save failed");
    } finally {
      setSaving(false);
    }
  }

  const rows = useMemo(() => {
    const entries = Object.entries(draft.agents);
    // "*" pinned to top, rest alphabetical
    entries.sort(([a], [b]) => (a === "*" ? -1 : b === "*" ? 1 : a.localeCompare(b)));
    return entries;
  }, [draft.agents]);

  return (
    <Card className="p-5 mt-3">
      {audience === "public" && (
        <div className="rounded-md bg-destructive/10 text-destructive border border-destructive/30 px-3 py-2 mb-4 text-sm">
          <span className="font-medium">PUBLIC system</span> — content here exits the trust boundary. Be deliberate
          about who writes.
        </div>
      )}

      <blockquote className="border-l-4 border-primary bg-primary/5 px-4 py-3 mb-4 text-sm text-foreground/80 space-y-1">
        <p>
          <span className="font-medium">Read</span> — can this agent read entries from this memory at all (via{" "}
          <code className="text-foreground/70">context_search</code> or by targeting the slug explicitly).
        </p>
        <p>
          <span className="font-medium">Write</span> — can this agent save into this memory via{" "}
          <code className="text-foreground/70">save_memory</code>.
        </p>
        <p>
          <span className="font-medium">Search</span> — include this memory in the agent&apos;s{" "}
          <em>default</em> <code className="text-foreground/70">context_search</code> fan-out. Off means they can
          still query the slug directly if needed, but it won&apos;t auto-surface in their everyday searches — useful
          when you want an agent to be able to look something up here on request without polluting every search
          with another agent&apos;s memories.
        </p>
        <p className="text-foreground/60">
          The <code className="text-foreground/70">*</code> row is the fallback used for any agent not listed.
        </p>
      </blockquote>

      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Agent</TableHead>
            <TableHead className="w-[80px] text-center" title="Can read this memory at all">Read</TableHead>
            <TableHead className="w-[80px] text-center" title="Can save into this memory">Write</TableHead>
            <TableHead className="w-[90px] text-center" title="Include in this agent's default context_search fan-out (off: they can still query the slug explicitly)">Search</TableHead>
            <TableHead className="w-[60px]" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map(([agent, entry]) => (
            <TableRow key={agent}>
              <TableCell className="font-medium">{agent === "*" ? <span className="text-muted-foreground">* (fallback)</span> : agent}</TableCell>
              <TableCell className="text-center"><Switch checked={entry.r} onCheckedChange={(v) => setFlag(agent, "r", v)} /></TableCell>
              <TableCell className="text-center"><Switch checked={entry.w} onCheckedChange={(v) => setFlag(agent, "w", v)} /></TableCell>
              <TableCell className="text-center"><Switch checked={entry.s ?? entry.r} onCheckedChange={(v) => setFlag(agent, "s", v)} disabled={!entry.r} /></TableCell>
              <TableCell>
                {agent !== "*" && (
                  <Button variant="ghost" size="icon" onClick={() => removeAgent(agent)} title="Remove agent">
                    <Trash2 className="w-3.5 h-3.5" />
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>

      <div className="flex items-end gap-2 mt-4 pt-4 border-t">
        <div className="flex-1">
          <Label htmlFor={`add-agent-${slug}`} className="text-xs text-muted-foreground">Add agent</Label>
          <Input
            id={`add-agent-${slug}`}
            placeholder="agent name (e.g. lo, voice-bot)"
            value={newAgent}
            onChange={(e) => setNewAgent(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") addAgent(); }}
          />
        </div>
        <Button variant="outline" onClick={addAgent} disabled={!newAgent.trim()}>
          <Plus className="w-4 h-4 mr-2" /> Add
        </Button>
      </div>

      <div className="flex items-center justify-between mt-5 pt-4 border-t">
        <p className="text-xs text-muted-foreground">
          Owners ({draft.owners.length}): {draft.owners.join(", ") || "—"}. Owners is metadata only — flags above are the gate.
        </p>
        <Button onClick={save} disabled={!isDirty || saving}>
          {saving ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : null}
          Save access
        </Button>
      </div>
    </Card>
  );
}

function deepClone<T>(x: T): T {
  return JSON.parse(JSON.stringify(x));
}
