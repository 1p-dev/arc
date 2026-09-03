import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AssistExplainButton } from "@/site-assist/AssistPrompt";
import PageShell from "@/components/PageShell";
import PageHeader from "@/components/PageHeader";
import EmptyState from "@/components/EmptyState";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { useGateway } from "@/gateway/hooks";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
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
import { ChevronDown, Copy, FlaskConical, Info, Loader2, PlugZap, RefreshCw } from "lucide-react";

// ---------------------------------------------------------------------------
// Types (runtime endpoints.list payload)
// ---------------------------------------------------------------------------

type EndpointDescriptor = {
  id: string;
  label: string;
  /** The protocol a caller speaks: which quickstart and env var apply. */
  wire: "openai" | "anthropic";
  /** Whether families other than this wire's own are accepted. */
  translate: boolean;
  basePath: string;
  completionsPath?: string;
  messagesPath?: string;
  countTokensPath?: string;
  modelsPath: string;
  scope: string;
  enabled: boolean;
  modelCount: number;
};

/** The route a caller actually posts to, whichever protocol they speak. */
function primaryPathFor(ep: EndpointDescriptor): string {
  return ep.messagesPath ?? ep.completionsPath ?? ep.modelsPath;
}


// ---------------------------------------------------------------------------
// Runtime helper (same shape as Webhooks.tsx)
// ---------------------------------------------------------------------------

type GwClient = ReturnType<typeof useGateway>;

async function gwCall<T = Record<string, unknown>>(gw: GwClient, method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await gw.request(method, params);
  if (res.ok) return (res.payload ?? {}) as T;
  const payload = (res.payload ?? {}) as { error?: string; message?: string };
  const msg = payload.message ?? payload.error ?? res.error?.message ?? `${method} failed`;
  throw new Error(msg);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Base URL to paste into SDKs and agent CLIs. OpenAI clients expect the /v1
 * suffix on their baseURL. Raw HTTP callers use the full paths instead.
 */
function sdkBaseUrlFor(ep: EndpointDescriptor, origin: string): string {
  return `${origin}${ep.basePath}`;
}

/** Env var most coding agents read their base URL from (for the hint line). */
function baseUrlEnvVar(ep: EndpointDescriptor): string {
  return ep.wire === "anthropic" ? "ANTHROPIC_BASE_URL" : "OPENAI_BASE_URL";
}

function buildQuickstart(ep: EndpointDescriptor, origin: string): { curl: string; sdkLabel: string; sdk: string; agents: string; note?: string } {
  if (ep.wire === "anthropic") {
    return buildAnthropicQuickstart(ep, origin);
  }
  return {
    curl: [
      `curl ${origin}${ep.completionsPath} \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "Authorization: Bearer ek_..." \\`,
      `  -d '{`,
      `    "model": "<model>",`,
      `    "messages": [{ "role": "user", "content": "Hello" }]`,
      `  }'`,
    ].join("\n"),
    sdkLabel: "OpenAI SDK",
    sdk: [
      `import OpenAI from "openai";`,
      ``,
      `const client = new OpenAI({`,
      `  baseURL: "${sdkBaseUrlFor(ep, origin)}",`,
      `  apiKey: "ek_...",`,
      `});`,
    ].join("\n"),
    agents: [
      `# Codex CLI, Aider, Roo Code, Cline and other OpenAI-compatible agents:`,
      `export OPENAI_BASE_URL="${sdkBaseUrlFor(ep, origin)}"`,
      `export OPENAI_API_KEY="ek_..."`,
      `# GUI tools: paste the base URL and key into the app's provider settings instead.`,
    ].join("\n"),
  };
}

/**
 * The Anthropic-wire quickstart.
 *
 * Claude Code takes the base URL and its own credential variable and needs
 * nothing else, so that block comes first: it is the whole setup. The strict
 * endpoint names Claude models plainly, the translating one names them
 * provider/model, which is the difference a reader has to see.
 */
function buildAnthropicQuickstart(
  ep: EndpointDescriptor,
  origin: string,
): { curl: string; sdkLabel: string; sdk: string; agents: string; note?: string } {
  const messagesUrl = `${origin}${primaryPathFor(ep)}`;
  const baseUrl = sdkBaseUrlFor(ep, origin);
  return {
    curl: [
      `curl ${messagesUrl} \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -H "x-api-key: ek_..." \\`,
      `  -H "anthropic-version: 2023-06-01" \\`,
      `  -d '{`,
      `    "model": "<model>",`,
      `    "max_tokens": 1024,`,
      `    "messages": [{ "role": "user", "content": "Hello" }]`,
      `  }'`,
    ].join("\n"),
    sdkLabel: "Anthropic SDK",
    sdk: [
      `import Anthropic from "@anthropic-ai/sdk";`,
      ``,
      `const client = new Anthropic({`,
      `  baseURL: "${baseUrl}",`,
      `  apiKey: "ek_...",`,
      `});`,
    ].join("\n"),
    agents: ep.translate
      ? [
          `# Claude Code:`,
          `export ANTHROPIC_BASE_URL="${baseUrl}"`,
          `export ANTHROPIC_AUTH_TOKEN="ek_..."`,
          `export ANTHROPIC_MODEL="<provider/model>"`,
          `# Then run: claude`,
          ``,
          `# Claude Code drives only model ids its own release knows, so map`,
          `# the qualified id in ~/.claude/settings.json. The id is still sent`,
          `# verbatim; behavesAs decides client-side handling only.`,
          `{`,
          `  "modelPicker": {`,
          `    "options": [`,
          `      { "model": "<provider/model>", "behavesAs": "claude-sonnet-4-6" }`,
          `    ]`,
          `  }`,
          `}`,
        ].join("\n")
      : [
          `# Claude Code:`,
          `export ANTHROPIC_BASE_URL="${baseUrl}"`,
          `export ANTHROPIC_AUTH_TOKEN="ek_..."`,
          `# Then run: claude`,
        ].join("\n"),
    note: ep.translate
      ? "This endpoint serves every connected model family, so ids are qualified (provider/model) and features Anthropic has that the chosen family does not are dropped, named in an x-easy-proxy-unsupported response header."
      : "This endpoint serves Claude models only, under their plain Anthropic ids, and forwards your request and its anthropic-beta headers to the provider unchanged.",
  };
}

// ---------------------------------------------------------------------------
// Site assist
// ---------------------------------------------------------------------------

const ENDPOINTS_ASSIST_DEF = defineAssist({
  id: "endpoints",
  title: "LLM Endpoints",
  coverage: {
    level: "info",
    notes:
      "The assistant can explain the endpoints, quickstarts and keys. Creating and revoking keys is an operator-only security action; no agent action tool is wired for this page.",
  },
  summary:
    "The LLM Endpoints page: OpenAI-compatible and Anthropic-compatible HTTP endpoints that give external apps direct access to every model " +
    "connected to this installation. These are raw model streams, " +
    "not Easy agents or their sandboxed sessions. The endpoint card shows its base URL for SDKs and agents, the raw " +
    "endpoint paths, model count and a copy-paste quickstart; the table below manages the keys (create, expiry, revoke).",
  skills: ["ui-endpoints"],
  panel: {
    autoOpen: true,
    title: "LLM Endpoints",
    placeholder: "Ask about endpoints…",
  },
  prompts: [
    {
      id: "configure-endpoint-client",
      label: "Connect an external app",
      mode: "draft",
      prompt: "Help me connect this external app to the Easy LLM endpoint: ",
    },
    {
      id: "explain-endpoint-keys",
      label: "Explain endpoint keys",
      prompt: "Explain how endpoint keys, expiry and revocation work, including what I need to save when creating one.",
    },
  ],
});

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function Endpoints() {
  useAssistDefinition(ENDPOINTS_ASSIST_DEF, "page");
  const gw = useGateway();

  const [endpoints, setEndpoints] = useState<EndpointDescriptor[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const origin = gw.httpBaseUrl || "";

  const refresh = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const eps = await gwCall<{ endpoints: EndpointDescriptor[] }>(gw, "endpoints.list");
      setEndpoints(Array.isArray(eps.endpoints) ? eps.endpoints : []);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [gw]);

  useEffect(() => { void refresh(); }, [refresh]);

  const copy = useCallback((text: string, label: string) => {
    navigator.clipboard.writeText(text)
      .then(() => toast.success(label))
      .catch(() => {
        // older browsers / insecure context — fall back to a prompt the
        // user can manually copy from
        window.prompt("Copy this:", text);
      });
  }, []);

  const missingMethod = error !== null && /unknown method/i.test(error);

  return (
    <PageShell padding="p-0">
      <div className="flex flex-col gap-6 px-[var(--page-gutter)] py-4 md:py-6" data-assist-surface="LLM Endpoints">
        <PageHeader
          icon={PlugZap}
          title="LLM Endpoints"
          titleAction={(
            <AssistExplainButton
              prompt="Explain LLM endpoints: what the OpenAI-compatible and Anthropic-compatible endpoints are for, which to pick, and how to connect an external app or Claude Code to one."
              title="Help with LLM endpoints"
            />
          )}
          description="OpenAI-compatible and Anthropic-compatible endpoints for external apps. They provide raw model streams from your registered providers, not Easy agents or their sandboxed sessions."
          actions={
            <Button
              variant="outline"
              size="sm"
              onClick={() => void refresh()}
              disabled={loading}
            >
              <RefreshCw className={loading ? "animate-spin" : ""} />
              Refresh
            </Button>
          }
        />

        <div className="flex items-start gap-2.5 rounded-lg border border-[hsl(var(--status-info)/0.3)] bg-[hsl(var(--status-info)/0.1)] px-4 py-2.5">
          <FlaskConical className="mt-0.5 h-9 w-9 shrink-0 text-[hsl(var(--status-info))]" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-foreground">Early access</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              LLM Endpoints is still in active development. It works, but please don't depend on it
              for mission-critical work just yet.
            </p>
          </div>
        </div>

        {missingMethod ? (
          <div className="rounded-lg border border-[hsl(var(--status-warn)/0.3)] bg-[hsl(var(--status-warn)/0.08)] px-4 py-3">
            <div className="text-sm font-semibold text-foreground">Your runtime doesn't support endpoints yet</div>
            <div className="text-xs text-muted-foreground mt-0.5">
              This page needs a newer version of the Easy runtime. Update the runtime, then reload this page.
            </div>
          </div>
        ) : error ? (
          <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 flex items-start gap-3">
            <div className="flex-1 min-w-0">
              <div className="text-sm font-semibold text-foreground">Couldn't load endpoints</div>
              <div className="text-xs text-muted-foreground mt-0.5">{error}</div>
            </div>
            <Button variant="outline" size="sm" className="shrink-0" onClick={() => void refresh()}>
              Try again
            </Button>
          </div>
        ) : null}

        {!missingMethod && (
          <>
            {/* The keys moved to Security. An operator who came here for them
                needs a way on, not a page that simply no longer mentions them. */}
            <div className="flex items-start gap-2.5 rounded-lg border border-brand-icon/25 bg-brand-icon/5 px-3 py-2.5 text-xs text-muted-foreground">
              <Info aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-brand-icon" />
              <span>
                The keys apps authenticate with live on{" "}
                <Link
                  to="/admin/api-keys"
                  className="font-medium text-foreground underline underline-offset-2 hover:text-brand-icon"
                >
                  API keys
                </Link>
                , under Security. Create one there before connecting an app.
              </span>
            </div>

            {/* Endpoint cards -- genuinely heterogeneous per-protocol panels,
                so cards are warranted here. */}
            <section className="space-y-2">
              <h2 className="text-base font-semibold">LLM Endpoints</h2>
              {endpoints === null && loading ? (
                <div className="flex items-center gap-2 text-sm text-muted-foreground py-4">
                  <Loader2 className="animate-spin" size={16} /> Loading endpoints…
                </div>
              ) : (endpoints ?? []).length === 0 ? (
                <p className="text-sm text-muted-foreground py-2">The runtime reported no endpoints.</p>
              ) : (
                <div className="grid gap-4 md:grid-cols-2">
                  {(endpoints ?? []).map((ep) => (
                    <EndpointCard key={ep.id} endpoint={ep} origin={origin} onCopy={copy} />
                  ))}
                </div>
              )}
            </section>

          </>
        )}
      </div>

    </PageShell>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function EndpointCard({
  endpoint: ep,
  origin,
  onCopy,
}: {
  endpoint: EndpointDescriptor;
  origin: string;
  onCopy: (text: string, label: string) => void;
}) {
  const [showQuickstart, setShowQuickstart] = useState(false);
  const completionsUrl = `${origin}${primaryPathFor(ep)}`;
  const modelsUrl = `${origin}${ep.modelsPath}`;
  const sdkBaseUrl = sdkBaseUrlFor(ep, origin);
  const qs = buildQuickstart(ep, origin);

  return (
    <div className={`rounded-lg border border-border bg-card shadow-sm p-4 ${ep.enabled ? "" : "opacity-60"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{ep.label}</Badge>
        {!ep.enabled && (
          <span className="text-xs text-muted-foreground">Disabled in runtime config</span>
        )}
        <span className="ml-auto text-xs text-muted-foreground">
          {ep.modelCount} model{ep.modelCount === 1 ? "" : "s"} available
        </span>
      </div>

      <div className="mt-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            Base URL — paste into your app or agent
          </span>
          <code className="shrink-0 text-[10px] text-muted-foreground">{baseUrlEnvVar(ep)}</code>
        </div>
        <div className="mt-1 flex items-center gap-1">
          <code
            className="min-w-0 flex-1 truncate rounded bg-muted/60 px-2 py-1.5 font-mono text-xs"
            title={sdkBaseUrl}
          >
            {sdkBaseUrl}
          </code>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7 shrink-0"
            title="Copy base URL"
            onClick={() => onCopy(sdkBaseUrl, "Base URL copied")}
          >
            <Copy />
          </Button>
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">
          SDKs and agents append their own paths — use this base URL, not a full path.
        </p>
      </div>

      <div className="mt-1.5 flex items-center gap-1">
        <code className="min-w-0 flex-1 truncate px-2 font-mono text-[11px] text-muted-foreground" title={completionsUrl}>
          {completionsUrl}
        </code>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          title="Copy endpoint URL (raw HTTP)"
          onClick={() => onCopy(completionsUrl, "Endpoint URL copied")}
        >
          <Copy />
        </Button>
      </div>
      <div className="mt-1 flex items-center gap-1">
        <code className="min-w-0 flex-1 truncate px-2 font-mono text-[11px] text-muted-foreground" title={modelsUrl}>
          {modelsUrl}
        </code>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          title="Copy models URL"
          onClick={() => onCopy(modelsUrl, "Models URL copied")}
        >
          <Copy />
        </Button>
      </div>

      <button
        type="button"
        onClick={() => setShowQuickstart((v) => !v)}
        className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        <ChevronDown className={`transition-transform ${showQuickstart ? "rotate-180" : ""}`} size={14} />
        Quickstart
      </button>

      {showQuickstart && (
        <div className="mt-2 space-y-3">
          <SnippetBlock label="curl" code={qs.curl} onCopy={onCopy} />
          <SnippetBlock label="Coding agents" code={qs.agents} onCopy={onCopy} />
          <SnippetBlock label={qs.sdkLabel} code={qs.sdk} onCopy={onCopy} />
          <p className="text-[11px] text-muted-foreground">
            Replace <code className="font-mono">&lt;model&gt;</code> with an id from the models URL above.
            {qs.note ? ` ${qs.note}` : ""}
          </p>
        </div>
      )}
    </div>
  );
}

function SnippetBlock({
  label,
  code,
  onCopy,
}: {
  label: string;
  code: string;
  onCopy: (text: string, label: string) => void;
}) {
  return (
    <div>
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{label}</span>
        <button
          type="button"
          onClick={() => onCopy(code, `${label} snippet copied`)}
          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
          title="Copy snippet"
        >
          <Copy size={12} /> Copy
        </button>
      </div>
      <pre className="mt-1 overflow-x-auto rounded-md bg-muted/60 p-2.5 font-mono text-[11px] leading-relaxed">{code}</pre>
    </div>
  );
}

