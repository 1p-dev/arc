import { useId, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronDown, Copy } from "lucide-react";
import { StateTag } from "@/components/api-keys/StateTag";
import { KEYS_ACTION_BUTTON_CLASS, KEYS_ROW_CLASS } from "@/components/api-keys/page-classes";
import { Button } from "@/components/ui/button";
import { copyText } from "@/lib/copy-text";
import { cn } from "@/lib/utils";
import {
  baseUrlEnvVar,
  buildQuickstart,
  endpointPurpose,
  primaryPathFor,
  sdkBaseUrlFor,
  type EndpointDescriptor,
} from "./endpoint-quickstart";

/** A URL in a code field, wrapping on a phone rather than running off it, with its copy button. */
function UrlField({ label, url, copyWhat, hint }: { label: string; url: string; copyWhat: string; hint?: string }) {
  return (
    <div className="grid gap-x-4 gap-y-1.5 sm:grid-cols-[6.5rem_minmax(0,1fr)] sm:items-start">
      <dt className="text-xs font-medium text-muted-foreground sm:pt-2">{label}</dt>
      <dd className="min-w-0 space-y-1">
        <div className="flex items-start gap-2">
          <code className="min-w-0 flex-1 break-all rounded-lg bg-muted px-2.5 py-1.5 font-mono text-xs leading-5 text-foreground">
            {url}
          </code>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={cn(KEYS_ACTION_BUTTON_CLASS, "shrink-0")}
            aria-label={`Copy the ${copyWhat}`}
            title={`Copy the ${copyWhat}`}
            onClick={() => copyText(url, capitalise(copyWhat))}
          >
            <Copy className="h-4 w-4" aria-hidden="true" />
            <span className="hidden sm:inline">Copy</span>
          </Button>
        </div>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </dd>
    </div>
  );
}

/** One quickstart snippet: its name and copy button over the code, which scrolls inside itself, never the page. */
function Snippet({ label, code }: { label: string; code: string }) {
  return (
    <figure className="min-w-0 space-y-1.5" aria-label={label}>
      <div className="flex items-center justify-between gap-2">
        <figcaption className="text-xs font-medium text-foreground">{label}</figcaption>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(KEYS_ACTION_BUTTON_CLASS, "-mr-2 text-muted-foreground hover:text-foreground")}
          aria-label={`Copy the ${label} snippet`}
          onClick={() => copyText(code, `${label} snippet`)}
        >
          <Copy className="h-4 w-4" aria-hidden="true" />
          Copy
        </Button>
      </div>
      <pre className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-[11px] leading-relaxed text-foreground">{code}</pre>
    </figure>
  );
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * One endpoint: its name and state, who it is for, the base URL an app wants
 * with the raw route and the model list under it, and a quickstart that opens
 * in place. An endpoint the runtime's settings turn off, or one no connected
 * account serves, says so beside its name and in a line under it.
 */
export function EndpointRow({ endpoint: ep, origin }: { endpoint: EndpointDescriptor; origin: string }) {
  const [showQuickstart, setShowQuickstart] = useState(false);
  const quickstartId = useId();
  const sdkBaseUrl = sdkBaseUrlFor(ep, origin);
  const primaryUrl = `${origin}${primaryPathFor(ep)}`;
  const modelsUrl = `${origin}${ep.modelsPath}`;
  const qs = buildQuickstart(ep, origin);
  const noModels = ep.enabled && ep.modelCount === 0;

  return (
    <article data-endpoint-id={ep.id} aria-labelledby={`${quickstartId}-name`} className={cn(KEYS_ROW_CLASS, "space-y-4 py-4")}>
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h2 id={`${quickstartId}-name`} className={cn("min-w-0 break-words text-sm font-semibold", ep.enabled ? "text-foreground" : "text-muted-foreground")}>
            {ep.label}
          </h2>
          {/* What decides whether it serves comes first, then what it is. */}
          {!ep.enabled ? (
            <StateTag tone="intent" title="Turned off in the runtime's settings">
              Off
            </StateTag>
          ) : null}
          {noModels ? (
            <StateTag tone="automatic" title="No connected account serves this endpoint">
              No models
            </StateTag>
          ) : (
            <StateTag>
              {ep.modelCount} model{ep.modelCount === 1 ? "" : "s"}
            </StateTag>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{endpointPurpose(ep)}</p>
        {!ep.enabled ? (
          <p className="text-xs text-muted-foreground">Turned off in the runtime&rsquo;s settings, so it answers no calls.</p>
        ) : noModels ? (
          <p className="text-xs text-muted-foreground">
            No connected account serves it yet. Connect one on{" "}
            <Link to="/admin/accounts" className="font-medium text-foreground underline underline-offset-2 [@media(pointer:coarse)]:inline-block [@media(pointer:coarse)]:min-h-6">
              Accounts
            </Link>
            ; a new key will not help.
          </p>
        ) : null}
      </div>

      <dl className="space-y-3">
        <UrlField
          label="Base URL"
          url={sdkBaseUrl}
          copyWhat="base URL"
          hint={`Set it as ${baseUrlEnvVar(ep)}. Apps add their own paths, so give them this, not a full path.`}
        />
        <UrlField label="Raw HTTP" url={primaryUrl} copyWhat="endpoint URL" />
        <UrlField label="Model list" url={modelsUrl} copyWhat="models URL" />
      </dl>

      <div className="space-y-3">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn(KEYS_ACTION_BUTTON_CLASS, "-ml-3 text-muted-foreground hover:text-foreground")}
          aria-expanded={showQuickstart}
          aria-controls={`${quickstartId}-quickstart`}
          onClick={() => setShowQuickstart((open) => !open)}
        >
          <ChevronDown className={cn("h-4 w-4 transition-transform duration-150", showQuickstart && "rotate-180")} aria-hidden="true" />
          Quickstart
        </Button>
        {showQuickstart ? (
          <div id={`${quickstartId}-quickstart`} className="space-y-4">
            <Snippet label="Coding agents" code={qs.agents} />
            <Snippet label={qs.sdkLabel} code={qs.sdk} />
            <Snippet label="curl" code={qs.curl} />
            <p className="text-xs text-muted-foreground">
              Replace <code className="font-mono">&lt;model&gt;</code> with an id from the model list above.
              {qs.note ? ` ${qs.note}` : ""}
            </p>
          </div>
        ) : null}
      </div>
    </article>
  );
}
