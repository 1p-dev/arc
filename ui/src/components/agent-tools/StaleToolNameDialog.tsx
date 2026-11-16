import { useContext, useEffect, useState } from "react";
import { AlertTriangle, Loader2, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Notice, NoticeText } from "@/components/ui/notice";
import { GatewayContext } from "@/gateway/store";
import {
  previewStaleToolName,
  removeStaleToolName,
  type StaleToolNameAgent,
  type StaleToolNamePreview,
  type StaleToolNameResult,
} from "@/monitors/hooks";

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Refetch the current agent after a removal that may have touched it. */
  onRemoved?: () => void;
};

/**
 * Remove one tool name from every agent's policy (#658).
 *
 * A tool rename leaves the old name behind in `alsoAllow` (and the other
 * policy lists) on every agent that had it. It grants nothing and it warns at
 * every agent construction, and before this the operator could only delete it
 * one agent at a time. Preview first, then confirm: the preview is what makes
 * a bulk edit across every agent on the instance a decision rather than a leap.
 */
export function StaleToolNameDialog({ open, onOpenChange, onRemoved }: Props) {
  const gw = useContext(GatewayContext);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<StaleToolNamePreview | null>(null);
  const [result, setResult] = useState<StaleToolNameResult | null>(null);

  useEffect(() => {
    if (!open) {
      setName("");
      setBusy(false);
      setError(null);
      setPreview(null);
      setResult(null);
    }
  }, [open]);

  const onPreview = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setPreview(await previewStaleToolName(gw, name));
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : "Could not look for that tool name.");
    } finally {
      setBusy(false);
    }
  };

  const onRemove = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const next = await removeStaleToolName(gw, preview.name);
      setResult(next);
      setPreview(null);
      onRemoved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove that tool name.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Remove a stale tool name</DialogTitle>
          <DialogDescription>
            Takes one tool name out of every agent's tool policy on this instance. Use it for a name
            a tool rename left behind, which matches no tool and warns at every startup.
          </DialogDescription>
        </DialogHeader>

        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void onPreview();
          }}
        >
          <label className="sr-only" htmlFor="stale-tool-name">
            Tool name
          </label>
          <Input
            id="stale-tool-name"
            value={name}
            placeholder="host_site"
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
            onChange={(e) => {
              setName(e.target.value);
              setPreview(null);
              setResult(null);
            }}
          />
          <Button type="submit" variant="outline" disabled={busy || name.trim().length === 0}>
            {busy && !preview ? (
              <Loader2 aria-hidden="true" className="mr-1 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Search aria-hidden="true" className="mr-1 h-3.5 w-3.5" />
            )}
            Find
          </Button>
        </form>

        {error ? (
          <Notice role="alert" tone="danger" accent>
            <AlertTriangle aria-hidden="true" />
            <NoticeText>{error}</NoticeText>
          </Notice>
        ) : null}

        {preview ? <PreviewBody preview={preview} /> : null}
        {result ? <ResultBody result={result} /> : null}

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {result ? "Done" : "Cancel"}
          </Button>
          {preview && preview.removableCount > 0 ? (
            <Button variant="destructive" onClick={() => void onRemove()} disabled={busy}>
              {busy ? <Loader2 aria-hidden="true" className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}
              Remove from {preview.removableCount} agent{preview.removableCount === 1 ? "" : "s"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function classificationLine(preview: StaleToolNamePreview): string {
  if (preview.classification === "registered") {
    return `A tool named ${preview.name} is registered on this instance. Removing it takes that tool away from the agents below.`;
  }
  if (preview.classification === "alias") {
    return `${preview.name} is the former name of ${preview.aliasOf}. It matches no tool, so removing it takes nothing away.`;
  }
  return `No tool is registered as ${preview.name}. It matches nothing and grants nothing.`;
}

function agentLine(agent: StaleToolNameAgent): string {
  const where = agent.occurrences.map((o) => `${o.store}.${o.list}`).join(", ");
  if (!agent.restoredByResolution) {
    return where;
  }
  const source = agent.restoredFrom === "dynamic-tool" ? "one of its dynamic tools" : `the ${agent.group} group template`;
  return `${where} — kept by ${source}, so it cannot be removed here`;
}

function PreviewBody({ preview }: { preview: StaleToolNamePreview }) {
  if (preview.agentCount === 0) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        No agent's tool policy names <code className="font-mono">{preview.name}</code>.
      </p>
    );
  }
  return (
    <div role="status" className="space-y-2">
      <p
        className={
          preview.classification === "registered"
            ? "text-sm text-amber-700 dark:text-amber-300"
            : "text-sm text-muted-foreground"
        }
      >
        {classificationLine(preview)}
      </p>
      <p className="text-sm">
        {preview.agentCount} agent{preview.agentCount === 1 ? "" : "s"}, {preview.occurrenceCount}{" "}
        list{preview.occurrenceCount === 1 ? "" : "s"}.
      </p>
      {/* Bounded by its own scroll, so the rounding never clips an unbounded body. */}
      <ul className="max-h-56 space-y-1 overflow-y-auto rounded-lg bg-sidebar p-2 text-xs">
        {preview.agents.map((agent) => (
          <li key={agent.agentId} className="flex flex-wrap items-baseline gap-x-2">
            <code className="font-mono text-foreground">{agent.agentId}</code>
            <span className="text-muted-foreground">{agentLine(agent)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ResultBody({ result }: { result: StaleToolNameResult }) {
  return (
    <div role="status" className="space-y-2 text-sm">
      <p>
        Removed <code className="font-mono">{result.name}</code> from {result.removed.length} agent
        {result.removed.length === 1 ? "" : "s"}.
      </p>
      {result.skipped.length > 0 ? (
        <p className="text-muted-foreground">
          Left in place on {result.skipped.map((s) => s.agentId).join(", ")}: the name is part of
          the agent's group or is a protected system agent.
        </p>
      ) : null}
      {result.failed.length > 0 ? (
        <div className="space-y-1 text-destructive">
          <p>Could not write {result.failed.length} agent{result.failed.length === 1 ? "" : "s"}:</p>
          <ul className="space-y-0.5 text-xs">
            {result.failed.map((f) => (
              <li key={f.agentId}>
                <code className="font-mono">{f.agentId}</code> — {f.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
