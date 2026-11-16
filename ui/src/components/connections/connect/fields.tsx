import { useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { safeLink, textList, type ConnectionField, type FieldValues, type Requirements } from "../connection-model";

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

export function CopyLine({ value }: { value: string }) {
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
