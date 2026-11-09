import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice, NoticeText } from "@/components/ui/notice";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useGateway } from "@/gateway/hooks";
import { captureVaultMaterial } from "@/gateway/vaultApi";
import {
  canDrawSteps,
  firstProblem,
  initialValues,
  optionsFrom,
  safeLink,
  textList,
  type ConnectionField,
  type ConnectionManifest,
  type FieldValues,
  type Requirements,
} from "./connection-model";

const POLL_MS = 2500;

/** The states a sign-in does not come back from, in words for the person. */
const STATUS_WORDS: Record<string, string> = {
  failed: "The sign-in did not finish. Start it again, or ask the assistant to look at what went wrong.",
  expired: "The sign-in took too long and ran out. Start it again.",
  not_found: "This sign-in is no longer known here. Start it again.",
};

type Phase =
  | { kind: "form"; index: number }
  | { kind: "sign-in"; connectionId: string; authorizationUrl: string }
  | { kind: "done"; accountEmail?: string };

/**
 * One connection, drawn step by step from what the server says it needs. `reconnect`
 * names a connection already held: its stored app is used again, so it asks no secret.
 */
export function ConnectDialog({
  manifest,
  ownerAgentId,
  reconnect,
  onClose,
  onConnected,
  onAskAssistant,
}: {
  manifest: ConnectionManifest;
  /** The agent the secret is saved for: this installation's default agent, from the catalogue. */
  ownerAgentId: string;
  reconnect?: { itemId: string };
  onClose: () => void;
  onConnected: () => void;
  onAskAssistant: () => void;
}) {
  const gw = useGateway();
  const steps = useMemo(
    () => manifest.setup.steps.filter((step) => !reconnect || step.stage !== "credentials"),
    [manifest, reconnect],
  );
  const drawable = canDrawSteps(steps);
  const [phase, setPhase] = useState<Phase>({ kind: "form", index: 0 });
  const [values, setValues] = useState<FieldValues>(() => initialValues(steps));
  const [requirements, setRequirements] = useState<Requirements | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(Boolean(reconnect));
  const triedReconnect = useRef(false);

  const begin = async (credentialItemId: string, options: Record<string, unknown>) => {
    const res = await gw.request("connections.start", { adapter: manifest.id, credentialItemId, options });
    if (!res.ok) throw new Error(res.error?.message ?? "The connection could not start.");
    const started = res.payload as { connectionId?: unknown; authorizationUrl?: unknown };
    const authorizationUrl = safeLink(started.authorizationUrl);
    if (!authorizationUrl || typeof started.connectionId !== "string") {
      throw new Error("The server did not give a sign-in address.");
    }
    setPhase({ kind: "sign-in", connectionId: started.connectionId, authorizationUrl });
  };

  // A reconnect first asks nothing: most providers keep all they need in the stored
  // connection. Those that want answers again refuse, and their questions then show.
  useEffect(() => {
    if (!reconnect || triedReconnect.current) return;
    triedReconnect.current = true;
    void begin(reconnect.itemId, {})
      .catch((failure: unknown) => {
        // With no questions to fall back on, the refusal is all there is to say.
        if (steps.length === 0) setError(failure instanceof Error ? failure.message : "That did not work.");
      })
      .finally(() => setPreparing(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, [reconnect]);

  // While the person is with the provider, watch for the answer. The provider's
  // own page says when it is done; this page only has to notice.
  useEffect(() => {
    if (phase.kind !== "sign-in") return;
    let stopped = false;
    const check = async () => {
      const res = await gw.request("connections.status", { adapter: manifest.id, connectionId: phase.connectionId });
      if (stopped || !res.ok) return;
      const status = res.payload as { status?: string; accountEmail?: string; errorCode?: string };
      if (status.status === "complete") {
        setPhase({ kind: "done", accountEmail: status.accountEmail });
        onConnected();
      } else if (status.status && STATUS_WORDS[status.status]) {
        const asked = textList(requirements?.permissions);
        setError(
          status.errorCode === "missing_scopes"
            ? `The app did not grant every permission it needs${asked.length ? `: ${asked.join(", ")}` : ""}. Turn them on in the provider's console and save them, then connect again.`
            : STATUS_WORDS[status.status],
        );
        setPhase({ kind: "form", index: 0 });
      }
    };
    const timer = window.setInterval(() => void check(), POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [gw, manifest.id, onConnected, phase, requirements]);

  const step = phase.kind === "form" ? steps[phase.index] : undefined;

  const submit = async () => {
    if (!step || phase.kind !== "form") return;
    const problem = firstProblem(step, values);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const options = optionsFrom(steps.slice(0, phase.index + 1), values);
      if (reconnect && phase.index === steps.length - 1) {
        await begin(reconnect.itemId, options);
      } else if (step.stage === "options") {
        const res = await gw.request("connections.requirements", { adapter: manifest.id, options });
        if (!res.ok) throw new Error(res.error?.message ?? "These answers could not be used.");
        setRequirements(res.payload as Requirements);
        setPhase({ kind: "form", index: phase.index + 1 });
      } else {
        const held = step.form.fields.find((field) => field.type === "secret");
        const value = held ? values[held.id] : undefined;
        if (!held?.persist || typeof value !== "string") {
          throw new Error("This step has nothing to save.");
        }
        const baseUrl = gw.httpBaseUrl;
        const token = gw.token; // secret-scan-ok
        if (!baseUrl || !token) throw new Error("Reconnect to the runtime and try again.");
        const captured = await captureVaultMaterial(baseUrl, token, value, {
          operation: "user-prompt",
          agentId: ownerAgentId,
          promptId: `connections-page:${manifest.id}`,
          fieldId: held.id,
          fieldLabel: held.label,
          persist: held.persist,
        });
        setValues((current) => ({ ...current, [held.id]: "" }));
        const itemId = captured.persisted?.ref.id;
        if (!itemId) throw new Error("The secret was not saved.");
        await begin(itemId, optionsFrom(steps, values));
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  };

  const title = phase.kind === "form" && step ? step.form.title : `Connect ${manifest.label}`;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-lg" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{phase.kind === "done" ? `${manifest.label} is connected` : title}</DialogTitle>
          {phase.kind === "form" && step?.form.description && <DialogDescription>{step.form.description}</DialogDescription>}
        </DialogHeader>

        {!drawable ? (
          <p className="text-sm text-muted-foreground">
            This one needs answers this page cannot ask yet. The assistant can take you through it.
          </p>
        ) : preparing ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            Getting the sign-in ready
          </p>
        ) : phase.kind === "done" ? (
          <p className="text-sm text-muted-foreground">
            {phase.accountEmail ? `Signed in as ${phase.accountEmail}.` : "You are signed in."} Your agents can use it now.
          </p>
        ) : phase.kind === "sign-in" ? (
          <div className="space-y-3 text-sm">
            <p className="text-muted-foreground">
              Sign in with {manifest.label} in a new tab. This window notices when you are done.
            </p>
            <Button asChild size="sm">
              <a href={phase.authorizationUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                Continue to {manifest.label}
              </a>
            </Button>
            <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              Waiting for you to finish signing in
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {step?.stage === "credentials" && requirements && <WhatToSetUp requirements={requirements} />}
            {step?.form.fields.map((field) => (
              <FieldInput
                key={field.id}
                field={field}
                value={values[field.id]}
                onChange={(value) => setValues((current) => ({ ...current, [field.id]: value }))}
              />
            ))}
          </div>
        )}

        {error && (
          <Notice tone="danger" accent compact>
            <NoticeText>{error}</NoticeText>
          </Notice>
        )}

        <DialogFooter className="gap-2">
          {phase.kind === "done" ? (
            <Button size="sm" onClick={onClose}>Done</Button>
          ) : (
            <>
              <Button size="sm" variant="ghost" onClick={onAskAssistant}>Set up with the assistant</Button>
              {drawable && !preparing && phase.kind === "form" && step && (
                <Button size="sm" disabled={busy} onClick={() => void submit()}>
                  {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  {step?.form.submitLabel ?? "Continue"}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** What the person has to do at the provider before the secret exists: all of it comes from the server. */
export function WhatToSetUp({ requirements }: { requirements: Requirements }) {
  const consoleUrl = safeLink(requirements.consoleUrl);
  const callbackUrl = typeof requirements.callbackUrl === "string" ? requirements.callbackUrl : null;
  const notes = textList(requirements.notes);
  const asked = [...textList(requirements.permissions), ...textList(requirements.apis)];
  return (
    <div className="space-y-3 rounded-md bg-muted/50 p-3 text-xs">
      {callbackUrl && (
        <div className="space-y-1">
          <div className="font-medium text-foreground">Redirect address</div>
          <CopyLine value={callbackUrl} />
        </div>
      )}
      {consoleUrl && (
        <a className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline" href={consoleUrl} target="_blank" rel="noopener noreferrer">
          <ExternalLink className="h-3 w-3" aria-hidden="true" />
          Open the provider's console
        </a>
      )}
      {notes.length > 0 && (
        <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
          {notes.map((note) => <li key={note}>{note}</li>)}
        </ol>
      )}
      {asked.length > 0 && (
        <div className="space-y-1">
          <div className="font-medium text-foreground">Turn on</div>
          <div className="break-words font-mono text-muted-foreground">{asked.join(", ")}</div>
        </div>
      )}
    </div>
  );
}

function CopyLine({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 break-all rounded bg-background px-2 py-1 font-mono">{value}</code>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7 shrink-0 px-2 text-xs"
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => setCopied(true));
        }}
      >
        {copied ? <Check className="h-3 w-3" aria-hidden="true" /> : <Copy className="h-3 w-3" aria-hidden="true" />}
        <span className="ml-1">{copied ? "Copied" : "Copy"}</span>
      </Button>
    </div>
  );
}

export function FieldInput({
  field,
  value,
  onChange,
}: {
  field: ConnectionField;
  value: FieldValues[string] | undefined;
  onChange: (value: FieldValues[string]) => void;
}) {
  const id = `connection-field-${field.id}`;
  const hint = field.description ? <p className="text-xs text-muted-foreground">{field.description}</p> : null;

  if (field.type === "confirm") {
    return (
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <Label htmlFor={id}>{field.label}</Label>
          {hint}
        </div>
        <Switch id={id} checked={value === true} onCheckedChange={onChange} />
      </div>
    );
  }

  if (field.type === "choice") {
    return (
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{field.label}</legend>
        {hint}
        <RadioGroup value={typeof value === "string" ? value : ""} onValueChange={onChange}>
          {(field.options ?? []).map((option) => (
            <div key={option.value} className="flex items-center gap-2">
              <RadioGroupItem value={option.value} id={`${id}-${option.value}`} />
              <Label htmlFor={`${id}-${option.value}`} className="font-normal">{option.label}</Label>
            </div>
          ))}
        </RadioGroup>
      </fieldset>
    );
  }

  if (field.type === "multi-choice") {
    const picked = Array.isArray(value) ? value : [];
    return (
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{field.label}</legend>
        {hint}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(field.options ?? []).map((option) => (
            <div key={option.value} className="flex items-center gap-2">
              <Checkbox
                id={`${id}-${option.value}`}
                checked={picked.includes(option.value)}
                onCheckedChange={(checked) =>
                  onChange(checked === true ? [...picked, option.value] : picked.filter((entry) => entry !== option.value))
                }
              />
              <Label htmlFor={`${id}-${option.value}`} className="font-normal">{option.label}</Label>
            </div>
          ))}
        </div>
      </fieldset>
    );
  }

  const text = typeof value === "string" ? value : "";
  const isSecret = field.type === "secret";
  // Password managers stay out of a client secret: the manifests ask for this on every secret field.
  const managers = isSecret ? { autoComplete: "off", "data-1p-ignore": true, "data-lpignore": true } : {};
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{field.label}</Label>
      {hint}
      {field.variant === "longText" ? (
        <>
          <Textarea
            id={id}
            rows={5}
            value={text}
            spellCheck={false}
            placeholder={field.placeholder}
            className={isSecret ? "font-mono text-xs" : undefined}
            onChange={(event) => onChange(event.target.value)}
            {...managers}
          />
          {isSecret && (
            <input
              type="file"
              aria-label={`Choose a file for ${field.label}`}
              className="block w-full text-xs text-muted-foreground file:mr-2 file:rounded file:border-0 file:bg-muted file:px-2 file:py-1 file:text-xs"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void file.text().then((content) => onChange(content));
              }}
            />
          )}
        </>
      ) : (
        <Input
          id={id}
          type={isSecret ? "password" : "text"}
          value={text}
          placeholder={field.placeholder}
          onChange={(event) => onChange(event.target.value)}
          {...managers}
        />
      )}
    </div>
  );
}
