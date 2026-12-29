import { useState } from "react";
import { Check, ClipboardList, Copy, ExternalLink, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  fieldShown,
  guideAsText,
  guideSteps,
  type ConnectionStep,
  type FieldValues,
  type GuideStep,
  type Requirements,
  type VaultClientOption,
} from "../connection-model";
import { KeyFileDrop } from "./KeyFileDrop";
import { type Brand } from "./brand-model";
import { CopyLine, FieldInput, WhatToSetUp } from "./fields";

export type VaultClientPickerProps = {
  mode: "capture" | "existing";
  onModeChange: (mode: "capture" | "existing") => void;
  items: VaultClientOption[];
  loading: boolean;
  selectedItemId: string;
  onSelectItem: (itemId: string) => void;
};

/**
 * What to do at the provider, one numbered step at a time with its links, and
 * last the file it gives back. Without a guide from the server, the plain
 * requirements show as before.
 */
export function CredentialsStep({
  brand,
  step,
  requirements,
  values,
  onChange,
  vaultPicker,
}: {
  brand: Brand;
  step: ConnectionStep;
  requirements: Requirements | null;
  values: FieldValues;
  onChange: (id: string, value: FieldValues[string]) => void;
  vaultPicker?: VaultClientPickerProps;
}) {
  const guide = guideSteps(requirements?.guide);
  const keyField = step.form.fields.find((field) => field.type === "secret" && field.variant === "longText");
  const others = step.form.fields.filter((field) => field !== keyField && fieldShown(field, values));
  const [copiedSteps, setCopiedSteps] = useState(false);

  const clientCaptureBody = (
    <div className="space-y-3">
      {vaultPicker && (
        <div role="radiogroup" aria-label="Client credential source" className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1">
          <button
            type="button"
            role="radio"
            aria-checked={vaultPicker.mode === "capture"}
            onClick={() => vaultPicker.onModeChange("capture")}
            className={
              vaultPicker.mode === "capture"
                ? "rounded-lg bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-sm"
                : "rounded-lg px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
            }
          >
            Enter or upload client
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={vaultPicker.mode === "existing"}
            onClick={() => vaultPicker.onModeChange("existing")}
            className={
              vaultPicker.mode === "existing"
                ? "rounded-lg bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-sm"
                : "rounded-lg px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
            }
          >
            Use existing Vault item
          </button>
        </div>
      )}
      {vaultPicker?.mode === "existing" ? (
        <div className="space-y-2">
          {vaultPicker.loading ? (
            <p className="text-xs text-muted-foreground">Reading saved Vault clients…</p>
          ) : vaultPicker.items.length === 0 ? (
            <p className="rounded-lg border border-dashed px-3 py-3 text-xs text-muted-foreground">
              No saved client credentials found in Vault. Switch to &ldquo;Enter or upload client&rdquo; to add one now.
            </p>
          ) : (
            // The scroller cuts at the rows' edges, so a row draws its keyboard ring inside itself.
            <div className="max-h-44 space-y-1.5 overflow-y-auto">
              {vaultPicker.items.map((item) => {
                const selected = vaultPicker.selectedItemId === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => vaultPicker.onSelectItem(item.id)}
                    className={
                      selected
                        ? "flex w-full items-center justify-between rounded-md border border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_8%,transparent)] px-3 py-2 text-left text-xs focus-visible:outline-offset-[-2px]"
                        : "flex w-full items-center justify-between rounded-md border border-transparent px-3 py-2 text-left text-xs hover:bg-muted/60 focus-visible:outline-offset-[-2px]"
                    }
                  >
                    <span className="min-w-0 truncate font-medium text-foreground">{item.title}</span>
                    <span className="ml-2 shrink-0 text-[11px] text-muted-foreground">{item.kind}</span>
                  </button>
                );
              })}
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">
            Only active, permanent items captured by the owner are shown. Your original Vault item stays untouched.
          </p>
        </div>
      ) : (
        keyField && <KeyFileDrop field={keyField} value={values[keyField.id]} onChange={(value) => onChange(keyField.id, value)} />
      )}
    </div>
  );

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
                  <div className="text-sm font-medium">
                    {vaultPicker ? "Choose or add your OAuth client credentials" : `Add the file ${brand.name} gave you`}
                  </div>
                  {clientCaptureBody}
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
          {clientCaptureBody}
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
