import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ClipboardList,
  Copy,
  ExternalLink,
  FileCheck2,
  Info,
  Loader2,
  Sparkles,
  Upload,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice, NoticeText } from "@/components/ui/notice";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useGateway } from "@/gateway/hooks";
import { captureVaultMaterial } from "@/gateway/vaultApi";
import { cn } from "@/lib/utils";
import {
  canDrawSteps,
  fieldShown,
  firstProblem,
  guideAsText,
  guideSteps,
  initialValues,
  optionsFrom,
  safeAccent,
  safeIcon,
  safeLink,
  textList,
  type ConnectionField,
  type ConnectionManifest,
  type ConnectionStep,
  type FieldValues,
  type GuideStep,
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

/** The provider's look: its mark, its own name and its colour, all from the catalogue. */
type Brand = {
  label: string;
  name: string;
  icon: string | null;
  accent: string | null;
  optionIcons: Record<string, string>;
};

function brandOf(manifest: ConnectionManifest): Brand {
  const presentation = manifest.presentation;
  const optionIcons: Record<string, string> = {};
  for (const [value, icon] of Object.entries(presentation?.optionIcons ?? {})) {
    const safe = safeIcon(icon);
    if (safe) optionIcons[value] = safe;
  }
  return {
    label: manifest.label,
    name: presentation?.brand?.trim() || manifest.label,
    icon: safeIcon(presentation?.iconUrl),
    accent: safeAccent(presentation?.accent),
    optionIcons,
  };
}

/**
 * One connection, step by step, drawn from what the server says it needs and
 * dressed in the provider's own mark and colour. `reconnect` names a connection
 * already held: its stored app is used again, so it asks no secret.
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
  const brand = useMemo(() => brandOf(manifest), [manifest]);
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

  const title =
    phase.kind === "done"
      ? `${brand.label} is connected`
      : phase.kind === "form" && step
        ? step.form.title
        : `Sign in with ${brand.name}`;
  const description = phase.kind === "form" && step?.form.description ? step.form.description : undefined;
  // Without a colour of its own the accents fall back to the theme's ring, which reads in both themes.
  const style = { "--brand": brand.accent ?? "hsl(var(--ring))" } as CSSProperties;
  const stage = phase.kind === "form" ? phase.index : phase.kind === "sign-in" ? steps.length : steps.length + 1;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
        style={style}
        aria-describedby={undefined}
      >
        <div className="h-1 w-full shrink-0 bg-[var(--brand)]" aria-hidden="true" />
        <DialogHeader className="shrink-0 space-y-3 px-5 pb-4 pt-5 text-left sm:px-6">
          <div className="flex items-center gap-3 pr-6">
            <BrandMark brand={brand} />
            <div className="min-w-0">
              <DialogTitle className="text-lg leading-tight">{title}</DialogTitle>
              {description && <DialogDescription className="mt-1">{description}</DialogDescription>}
            </div>
          </div>
          {drawable && phase.kind !== "done" && <Progress steps={steps} stage={stage} brand={brand} />}
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto border-t px-5 py-5 sm:px-6">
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
            <Connected brand={brand} accountEmail={phase.accountEmail} steps={steps} values={values} />
          ) : phase.kind === "sign-in" ? (
            <SignIn brand={brand} authorizationUrl={phase.authorizationUrl} />
          ) : step?.stage === "credentials" ? (
            <CredentialsStep
              brand={brand}
              step={step}
              requirements={requirements}
              values={values}
              onChange={(id, value) => setValues((current) => ({ ...current, [id]: value }))}
            />
          ) : step ? (
            <OptionsStep
              brand={brand}
              step={step}
              values={values}
              onChange={(id, value) => setValues((current) => ({ ...current, [id]: value }))}
            />
          ) : null}

          {error && (
            <Notice tone="danger" accent compact className="mt-4">
              <NoticeText>{error}</NoticeText>
            </Notice>
          )}
        </div>

        <div className="flex shrink-0 flex-col-reverse gap-2 border-t bg-muted/30 px-5 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          {phase.kind === "done" ? (
            <span />
          ) : (
            <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={onAskAssistant}>
              <Sparkles className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              Set up with the assistant
            </Button>
          )}
          <div className="flex gap-2 sm:justify-end">
            {phase.kind === "form" && phase.index > 0 && !reconnect && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setPhase({ kind: "form", index: phase.index - 1 });
                }}
              >
                Back
              </Button>
            )}
            {phase.kind === "done" ? (
              <BrandButton branded={Boolean(brand.accent)} onClick={onClose}>Done</BrandButton>
            ) : (
              drawable && !preparing && phase.kind === "form" && step && (
                <BrandButton branded={Boolean(brand.accent)} disabled={busy} onClick={() => void submit()}>
                  {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                  {step.form.submitLabel ?? "Continue"}
                </BrandButton>
              )
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The primary action, in the provider's colour when it has one, else the theme's own. */
function BrandButton({
  children,
  branded,
  disabled,
  onClick,
}: {
  children: ReactNode;
  branded: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      size="sm"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "min-w-24 flex-1 sm:flex-none",
        branded && "bg-[var(--brand)] text-white hover:bg-[var(--brand)] hover:opacity-90",
      )}
    >
      {children}
    </Button>
  );
}

/** The provider's mark on a white tile, as the brands draw themselves, in either theme. */
function BrandMark({ brand, size = "md" }: { brand: Brand; size?: "md" | "lg" }) {
  const box = size === "lg" ? "h-16 w-16 rounded-2xl" : "h-11 w-11 rounded-xl";
  const mark = size === "lg" ? "h-9 w-9" : "h-6 w-6";
  return (
    <div className={cn("flex shrink-0 items-center justify-center border border-black/5 bg-white shadow-sm", box)}>
      {brand.icon ? (
        <img src={brand.icon} alt="" className={mark} />
      ) : (
        <span className="text-base font-semibold text-neutral-700">{brand.label.charAt(0)}</span>
      )}
    </div>
  );
}

/** Where the person is: choose, set up at the provider, sign in. */
function Progress({ steps, stage, brand }: { steps: ConnectionStep[]; stage: number; brand: Brand }) {
  const labels = [
    ...steps.map((step) => (step.stage === "credentials" ? `Set up ${brand.name}` : "Choose")),
    "Sign in",
  ];
  return (
    <ol className="flex items-center gap-1.5 text-xs" aria-label="Steps">
      {labels.map((label, index) => {
        const done = index < stage;
        const current = index === stage;
        return (
          <li key={`${label}-${index}`} className="flex min-w-0 items-center gap-1.5">
            {index > 0 && <span className="h-px w-3 shrink-0 bg-border sm:w-5" aria-hidden="true" />}
            <span
              className={cn(
                "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold",
                done || current ? "bg-[var(--brand)] text-white" : "bg-muted text-muted-foreground",
              )}
              aria-hidden="true"
            >
              {done ? <Check className="h-3 w-3" /> : index + 1}
            </span>
            <span
              className={cn("truncate", current ? "font-medium text-foreground" : "text-muted-foreground")}
              aria-current={current ? "step" : undefined}
            >
              {label}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The choices: products as tiles with their marks, two-way choices as a switch
 * between two, and what most people never need behind "More options".
 */
function OptionsStep({
  brand,
  step,
  values,
  onChange,
}: {
  brand: Brand;
  step: ConnectionStep;
  values: FieldValues;
  onChange: (id: string, value: FieldValues[string]) => void;
}) {
  const [more, setMore] = useState(false);
  const shown = step.form.fields.filter((field) => fieldShown(field, values));
  const main = shown.filter((field) => !field.advanced);
  const advanced = shown.filter((field) => field.advanced);
  const advancedOptions = shown.filter((field) => field.type === "multi-choice" && field.options?.some((option) => option.advanced));
  const hasMore = advanced.length > 0 || advancedOptions.length > 0;

  const draw = (field: ConnectionField, onlyAdvanced = false) => (
    <StepField
      key={`${field.id}${onlyAdvanced ? "-more" : ""}`}
      brand={brand}
      field={field}
      value={values[field.id]}
      onlyAdvanced={onlyAdvanced}
      onChange={(value) => onChange(field.id, value)}
    />
  );

  return (
    <div className="space-y-6">
      {main.map((field) => draw(field))}
      {hasMore && (
        <div className="rounded-xl border">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-medium"
            aria-expanded={more}
            onClick={() => setMore((open) => !open)}
          >
            More options
            <ChevronDown className={cn("h-4 w-4 text-muted-foreground transition-transform", more && "rotate-180")} aria-hidden="true" />
          </button>
          {more && (
            <div className="space-y-5 border-t px-4 py-4">
              {advancedOptions.map((field) => draw(field, true))}
              {advanced.map((field) => draw(field))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function StepField({
  brand,
  field,
  value,
  onlyAdvanced,
  onChange,
}: {
  brand: Brand;
  field: ConnectionField;
  value: FieldValues[string] | undefined;
  onlyAdvanced: boolean;
  onChange: (value: FieldValues[string]) => void;
}) {
  if (field.type === "multi-choice") {
    return <ChoiceTiles brand={brand} field={field} value={value} onlyAdvanced={onlyAdvanced} onChange={onChange} />;
  }
  if (field.type === "choice" && (field.options?.length ?? 0) === 2) {
    return <Segmented field={field} value={value} onChange={onChange} />;
  }
  if (field.type === "confirm") {
    return (
      <div className="flex items-start justify-between gap-4 rounded-xl border px-4 py-3">
        <div className="space-y-1">
          <Label htmlFor={`connection-field-${field.id}`} className="text-sm font-medium">{field.label}</Label>
          {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
        </div>
        <Switch
          id={`connection-field-${field.id}`}
          checked={value === true}
          onCheckedChange={onChange}
          className="data-[state=checked]:bg-[var(--brand)]"
        />
      </div>
    );
  }
  return <FieldInput field={field} value={value} onChange={onChange} />;
}

/** A choice of several, as tiles; with the provider's marks when it has them. */
function ChoiceTiles({
  brand,
  field,
  value,
  onlyAdvanced,
  onChange,
}: {
  brand: Brand;
  field: ConnectionField;
  value: FieldValues[string] | undefined;
  onlyAdvanced: boolean;
  onChange: (value: FieldValues[string]) => void;
}) {
  const picked = Array.isArray(value) ? value : [];
  const options = (field.options ?? []).filter((option) => Boolean(option.advanced) === onlyAdvanced);
  if (options.length === 0) return null;
  const everyValue = options.map((option) => option.value);
  const allPicked = everyValue.every((entry) => picked.includes(entry));
  const toggle = (entry: string) =>
    onChange(picked.includes(entry) ? picked.filter((current) => current !== entry) : [...picked, entry]);

  return (
    <fieldset className="space-y-3">
      <div className="flex items-end justify-between gap-3">
        <div className="space-y-1">
          <legend className="text-sm font-medium">{onlyAdvanced ? "Also available" : field.label}</legend>
          {!onlyAdvanced && field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
        </div>
        {!onlyAdvanced && options.length > 2 && (
          <button
            type="button"
            className="shrink-0 text-xs font-medium text-[var(--brand)] hover:underline"
            onClick={() =>
              onChange(allPicked ? picked.filter((entry) => !everyValue.includes(entry)) : [...new Set([...picked, ...everyValue])])
            }
          >
            {allPicked ? "Clear" : "Choose all"}
          </button>
        )}
      </div>
      <div className={cn("grid gap-2", onlyAdvanced ? "grid-cols-1" : "grid-cols-2 sm:grid-cols-3")}>
        {options.map((option) => {
          const on = picked.includes(option.value);
          const icon = brand.optionIcons[option.value];
          return (
            <button
              key={option.value}
              type="button"
              role="checkbox"
              aria-checked={on}
              onClick={() => toggle(option.value)}
              className={cn(
                "relative flex min-h-14 items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left text-sm transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
                on ? "border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_8%,transparent)]" : "hover:bg-muted/60",
              )}
            >
              {icon && (
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-black/5 bg-white">
                  <img src={icon} alt="" className="h-5 w-5" />
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block font-medium leading-tight">{tileLabel(option.label, brand.name)}</span>
                {option.description && <span className="mt-0.5 block text-xs text-muted-foreground">{option.description}</span>}
              </span>
              <span
                className={cn(
                  "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
                  on ? "border-[var(--brand)] bg-[var(--brand)] text-white" : "border-muted-foreground/40",
                )}
                aria-hidden="true"
              >
                {on && <Check className="h-3 w-3" />}
              </span>
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

/** "Google Calendar" reads as "Calendar" on a tile already wearing Google's marks. */
function tileLabel(label: string, brandName: string): string {
  const prefix = `${brandName} `;
  return label.startsWith(prefix) && label.length > prefix.length ? label.slice(prefix.length) : label;
}

/** A choice between two, side by side. */
function Segmented({
  field,
  value,
  onChange,
}: {
  field: ConnectionField;
  value: FieldValues[string] | undefined;
  onChange: (value: FieldValues[string]) => void;
}) {
  const current = typeof value === "string" ? value : "";
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{field.label}</legend>
      <div role="radiogroup" aria-label={field.label} className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1">
        {(field.options ?? []).map((option) => {
          const on = current === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onChange(option.value)}
              className={cn(
                "rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
                on ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
    </fieldset>
  );
}

/**
 * What to do at the provider, one numbered step at a time with its links, and
 * last the file it gives back. Without a guide from the server, the plain
 * requirements show as before.
 */
function CredentialsStep({
  brand,
  step,
  requirements,
  values,
  onChange,
}: {
  brand: Brand;
  step: ConnectionStep;
  requirements: Requirements | null;
  values: FieldValues;
  onChange: (id: string, value: FieldValues[string]) => void;
}) {
  const guide = guideSteps(requirements?.guide);
  const keyField = step.form.fields.find((field) => field.type === "secret" && field.variant === "longText");
  const others = step.form.fields.filter((field) => field !== keyField && fieldShown(field, values));
  const [copiedSteps, setCopiedSteps] = useState(false);

  return (
    <div className="space-y-5">
      {guide.length > 0 ? (
        <>
          <ol className="space-y-3">
            {guide.map((entry, index) => (
              <GuideCard key={entry.title} index={index + 1} step={entry} />
            ))}
            {keyField && (
              <li className="flex gap-3">
                <StepNumber n={guide.length + 1} />
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="text-sm font-medium">Add the file {brand.name} gave you</div>
                  <KeyFileDrop field={keyField} value={values[keyField.id]} onChange={(value) => onChange(keyField.id, value)} />
                </div>
              </li>
            )}
          </ol>
          <button
            type="button"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
            onClick={() => {
              void navigator.clipboard?.writeText(guideAsText(brand.label, guide)).then(() => setCopiedSteps(true));
            }}
          >
            {copiedSteps ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <ClipboardList className="h-3.5 w-3.5" aria-hidden="true" />}
            {copiedSteps ? "Steps copied" : `Someone else does the ${brand.name} part? Copy the steps for them`}
          </button>
        </>
      ) : (
        <>
          {requirements && <WhatToSetUp requirements={requirements} />}
          {keyField && <KeyFileDrop field={keyField} value={values[keyField.id]} onChange={(value) => onChange(keyField.id, value)} />}
        </>
      )}
      {others.map((field) => (
        <FieldInput key={field.id} field={field} value={values[field.id]} onChange={(value) => onChange(field.id, value)} />
      ))}
    </div>
  );
}

function StepNumber({ n }: { n: number }) {
  return (
    <span
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--brand)_14%,transparent)] text-xs font-semibold text-[var(--brand)]"
      aria-hidden="true"
    >
      {n}
    </span>
  );
}

function GuideCard({ index, step }: { index: number; step: GuideStep }) {
  return (
    <li className="flex gap-3">
      <StepNumber n={index} />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="text-sm font-medium">{step.title}</div>
        {step.body && <p className="text-sm text-muted-foreground">{step.body}</p>}
        {step.links.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {step.links.map((link) => (
              <Button key={link.url} asChild size="sm" variant="outline" className="h-8 text-xs">
                <a href={link.url} target="_blank" rel="noopener noreferrer">
                  {link.label}
                  <ExternalLink className="ml-1.5 h-3 w-3" aria-hidden="true" />
                </a>
              </Button>
            ))}
          </div>
        )}
        {step.copy && (
          <div className="space-y-1">
            <div className="text-xs font-medium">{step.copy.label}</div>
            <CopyLine value={step.copy.value} />
          </div>
        )}
        {step.tip && (
          <p className="flex gap-1.5 text-xs text-muted-foreground">
            <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{step.tip}</span>
          </p>
        )}
      </div>
    </li>
  );
}

/** A first look at a key file, to say plainly when it is the wrong kind before it is saved. */
function keyFileProblem(content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.installed && !parsed.web) {
      return "This key is for a desktop app. Create it again with Web application as the type.";
    }
  } catch {
    return "This file is not the whole key. Download it again and add it as it is.";
  }
  return null;
}

/** The downloaded key file: dropped, chosen, or pasted. It goes to the vault, never into the page's own state for long. */
function KeyFileDrop({
  field,
  value,
  onChange,
}: {
  field: ConnectionField;
  value: FieldValues[string] | undefined;
  onChange: (value: FieldValues[string]) => void;
}) {
  const [fileName, setFileName] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [paste, setPaste] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const content = typeof value === "string" ? value : "";
  const problem = content ? keyFileProblem(content) : null;
  const take = (file: File | undefined) => {
    if (!file) return;
    void file.text().then((text) => {
      setFileName(file.name);
      onChange(text);
    });
  };
  const managers = { autoComplete: "off", "data-1p-ignore": true, "data-lpignore": true };

  if (paste) {
    return (
      <div className="space-y-1.5">
        <Label htmlFor={`connection-field-${field.id}`} className="text-xs">{field.label}</Label>
        <Textarea
          id={`connection-field-${field.id}`}
          rows={5}
          value={content}
          spellCheck={false}
          placeholder={field.placeholder ?? "Paste all of the file here"}
          className="font-mono text-xs"
          onChange={(event) => onChange(event.target.value)}
          {...managers}
        />
        {problem && <p className="text-xs text-destructive">{problem}</p>}
        <button type="button" className="text-xs font-medium text-[var(--brand)] hover:underline" onClick={() => setPaste(false)}>
          Choose the file instead
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <div
        role="button"
        tabIndex={0}
        aria-label={`Choose a file for ${field.label}`}
        onClick={() => input.current?.click()}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            input.current?.click();
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(event) => {
          event.preventDefault();
          setOver(false);
          take(event.dataTransfer.files?.[0]);
        }}
        className={cn(
          "flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed px-4 py-6 text-center transition-colors",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
          over ? "border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_6%,transparent)]" : "hover:bg-muted/50",
          content && !problem && "border-solid border-[var(--brand)]",
        )}
      >
        {content && !problem ? (
          <>
            <FileCheck2 className="h-6 w-6 text-[var(--brand)]" aria-hidden="true" />
            <span className="text-sm font-medium">{fileName ?? "Key added"}</span>
            <span className="text-xs text-muted-foreground">Ready. Click to choose a different file.</span>
          </>
        ) : (
          <>
            <Upload className="h-6 w-6 text-muted-foreground" aria-hidden="true" />
            <span className="text-sm font-medium">Drop the downloaded file here</span>
            <span className="text-xs text-muted-foreground">or click to choose it</span>
          </>
        )}
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(event) => take(event.target.files?.[0])}
        />
      </div>
      {problem && <p className="text-xs text-destructive">{problem}</p>}
      <p className="text-xs text-muted-foreground">
        It goes straight to the encrypted vault; no agent sees it.{" "}
        <button type="button" className="font-medium text-[var(--brand)] hover:underline" onClick={() => setPaste(true)}>
          Paste it instead
        </button>
      </p>
    </div>
  );
}

/** Off to the provider: its own sign-in, in a new tab, and this window waits. */
function SignIn({ brand, authorizationUrl }: { brand: Brand; authorizationUrl: string }) {
  return (
    <div className="flex flex-col items-center gap-4 py-4 text-center">
      <BrandMark brand={brand} size="lg" />
      <p className="max-w-sm text-sm text-muted-foreground">
        Sign in with your {brand.name} account and allow access. It opens in a new tab, and this window notices when you are done.
      </p>
      <a
        href={authorizationUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex h-10 items-center gap-3 rounded-full border border-[#747775] bg-white px-5 text-sm font-medium text-[#1f1f1f] shadow-sm transition-colors hover:bg-[#f8f9fa] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)] dark:border-[#8e918f] dark:bg-[#131314] dark:text-[#e3e3e3] dark:hover:bg-[#1f1f20]"
      >
        {brand.icon && <img src={brand.icon} alt="" className="h-5 w-5" />}
        Continue with {brand.name}
      </a>
      <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
        Waiting for you to finish signing in
      </p>
    </div>
  );
}

/** Done: who is signed in, and what the agents can now use. */
function Connected({
  brand,
  accountEmail,
  steps,
  values,
}: {
  brand: Brand;
  accountEmail?: string;
  steps: ConnectionStep[];
  values: FieldValues;
}) {
  const chosen = steps
    .flatMap((step) => step.form.fields)
    .filter((field) => field.type === "multi-choice" && fieldShown(field, values))
    .flatMap((field) => {
      const picked = values[field.id];
      return (field.options ?? []).filter((option) => Array.isArray(picked) && picked.includes(option.value));
    });
  return (
    <div className="flex flex-col items-center gap-3 py-2 text-center">
      <div className="relative">
        <BrandMark brand={brand} size="lg" />
        <span className="absolute -bottom-1 -right-1 flex h-6 w-6 items-center justify-center rounded-full bg-emerald-600 text-white ring-2 ring-background">
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
      </div>
      <p className="text-sm text-muted-foreground">
        {accountEmail ? <>Signed in as <span className="font-medium text-foreground">{accountEmail}</span>.</> : "You are signed in."} Your agents can use it now.
      </p>
      {chosen.length > 0 && (
        <ul className="flex flex-wrap justify-center gap-2" aria-label="Connected">
          {chosen.map((option) => (
            <li key={option.value} className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs">
              {brand.optionIcons[option.value] && <img src={brand.optionIcons[option.value]} alt="" className="h-3.5 w-3.5" />}
              {tileLabel(option.label, brand.name)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** What the person has to do at the provider before the secret exists: all of it comes from the server. */
export function WhatToSetUp({ requirements }: { requirements: Requirements }) {
  const consoleUrl = safeLink(requirements.consoleUrl);
  const callbackUrl = typeof requirements.callbackUrl === "string" ? requirements.callbackUrl : null;
  const notes = textList(requirements.notes);
  const asked = [...textList(requirements.permissions), ...textList(requirements.apis)];
  return (
    <div className="space-y-3 rounded-xl bg-muted/50 p-4 text-xs">
      {consoleUrl && (
        <Button asChild size="sm" variant="outline" className="h-8 text-xs">
          <a href={consoleUrl} target="_blank" rel="noopener noreferrer">
            Open the provider's console
            <ExternalLink className="ml-1.5 h-3 w-3" aria-hidden="true" />
          </a>
        </Button>
      )}
      {notes.length > 0 && (
        <ol className="list-decimal space-y-1.5 pl-4 text-sm text-muted-foreground">
          {notes.map((note) => <li key={note}>{note}</li>)}
        </ol>
      )}
      {callbackUrl && (
        <div className="space-y-1">
          <div className="font-medium text-foreground">Redirect address</div>
          <CopyLine value={callbackUrl} />
        </div>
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
      <code className="min-w-0 flex-1 break-all rounded-lg border bg-background px-2.5 py-1.5 font-mono text-xs">{value}</code>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-8 shrink-0 px-2.5 text-xs"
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
