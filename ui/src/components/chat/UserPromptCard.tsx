/**
 * UserPromptCard -- renders an interactive form inline in the chat thread
 * when an agent calls the `user_prompt` tool.
 *
 * States:
 *   pending  -- form is interactive, user can fill in and submit
 *   submitted -- read-only, shows what was chosen
 *   skipped  -- read-only, shows "Skipped"
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Lock,
  MessageSquare,
  SkipForward,
} from "lucide-react";

// ---------------------------------------------------------------------------
// Types (mirror the plugin schema)
// ---------------------------------------------------------------------------

interface PromptOption {
  value: string;
  label: string;
  description?: string;
}

interface PromptField {
  type: "choice" | "multi-choice" | "confirm" | "secret" | "key-value";
  id: string;
  label: string;
  description?: string;
  required?: boolean;
  default?: string;
  options?: PromptOption[];
  allowCustom?: boolean;
  min?: number;
  max?: number;
  confirmLabel?: string;
  denyLabel?: string;
  accept?: string[];
  maxSize?: number;
  keys?: string[];
  allowCustomKeys?: boolean;
  language?: string;
  placeholder?: string;
}

interface UserPromptArgs {
  title?: string;
  description?: string;
  fields: PromptField[];
  skippable?: boolean;
  submitLabel?: string;
}

interface UserPromptResult {
  promptId?: string;
  status?: string;
}

export interface UserPromptCardProps {
  /** Tool call args (the form schema). */
  args: UserPromptArgs;
  /** Parsed tool result (if already answered). */
  result?: UserPromptResult;
  /** Whether the tool call is still running (no result yet). */
  isRunning: boolean;
  /** Callback to send the user's answer as the next chat message. */
  onSubmit: (text: string, displayText: string) => void;
  /** HTTP base URL for the gateway (used for vault POST). */
  gatewayHttpBaseUrl?: string;
  /**
   * Id of the agent whose session this prompt belongs to. Sent to the
   * vault so owner agents (main + any recorded owner) get a longer TTL
   * on stored secrets -- covers multi-step setup flows where the token
   * is collected before the agent is ready to use it.
   */
  agentId?: string;
}

// ---------------------------------------------------------------------------
// Field renderers
// ---------------------------------------------------------------------------

function ChoiceFieldRenderer({
  field,
  value,
  onChange,
  disabled,
}: {
  field: PromptField;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
}) {
  const optionValues = (field.options ?? []).map((o) => o.value);
  // Custom is active whenever the current value is non-empty and doesn't match
  // a predefined option, OR it's the empty-draft sentinel (user clicked the
  // custom radio before typing anything).
  const isCustomSelected =
    value === "__custom__" || (value !== "" && !optionValues.includes(value));
  const [customValue, setCustomValue] = useState(
    isCustomSelected && value !== "__custom__" ? value : "",
  );
  // RadioGroup needs a value that matches one of its items to highlight.
  // Use the sentinel whenever custom is selected so the row stays highlighted
  // even while the typed text is being edited.
  const radioValue = isCustomSelected ? "__custom__" : value;

  const handleRadioChange = (v: string) => {
    if (v === "__custom__") {
      // Push the typed draft (or the sentinel as a placeholder) so the parent
      // always knows custom is active.
      onChange(customValue || "__custom__");
    } else {
      onChange(v);
    }
  };

  return (
    <div className="space-y-1">
      <RadioGroup
        value={radioValue}
        onValueChange={handleRadioChange}
        disabled={disabled}
        className="space-y-1"
      >
        {(field.options ?? []).map((opt) => (
          <label
            key={opt.value}
            className={cn(
              "flex items-start gap-3 rounded-lg border px-4 py-3 cursor-pointer transition-colors",
              value === opt.value
                ? "border-primary bg-primary/5"
                : "border-border hover:border-muted-foreground/30",
              disabled && "cursor-default opacity-60",
            )}
          >
            <RadioGroupItem value={opt.value} className="mt-0.5" />
            <div className="flex-1 min-w-0">
              <div className="text-sm font-medium">{opt.label}</div>
              {opt.description && (
                <div className="text-xs text-muted-foreground mt-0.5">{opt.description}</div>
              )}
            </div>
          </label>
        ))}
        {field.allowCustom && (
          <label
            className={cn(
              "flex items-start gap-3 rounded-lg border px-4 py-3 cursor-pointer transition-colors",
              isCustomSelected
                ? "border-primary bg-primary/5"
                : "border-border hover:border-muted-foreground/30",
              disabled && "cursor-default opacity-60",
            )}
          >
            <RadioGroupItem value="__custom__" className="mt-0.5" />
            <div className="flex-1 min-w-0">
              <Input
                placeholder="Other..."
                value={customValue}
                onChange={(e) => {
                  const next = e.target.value;
                  setCustomValue(next);
                  // Push the typed text as the answer. Fall back to the
                  // sentinel so the custom radio stays selected when the
                  // user clears the input.
                  onChange(next || "__custom__");
                }}
                onFocus={() => {
                  if (!isCustomSelected) onChange(customValue || "__custom__");
                }}
                disabled={disabled}
                className="h-7 text-sm"
              />
            </div>
          </label>
        )}
      </RadioGroup>
    </div>
  );
}

function MultiChoiceFieldRenderer({
  field,
  value,
  onChange,
  disabled,
}: {
  field: PromptField;
  value: string[];
  onChange: (v: string[]) => void;
  disabled: boolean;
}) {
  const toggle = (optValue: string) => {
    if (value.includes(optValue)) {
      onChange(value.filter((v) => v !== optValue));
    } else {
      if (field.max && value.length >= field.max) return;
      onChange([...value, optValue]);
    }
  };

  return (
    <div className="space-y-1">
      {(field.options ?? []).map((opt) => (
        <label
          key={opt.value}
          className={cn(
            "flex items-start gap-3 rounded-lg border px-4 py-3 cursor-pointer transition-colors",
            value.includes(opt.value)
              ? "border-primary bg-primary/5"
              : "border-border hover:border-muted-foreground/30",
            disabled && "cursor-default opacity-60",
          )}
        >
          <Checkbox
            checked={value.includes(opt.value)}
            onCheckedChange={() => toggle(opt.value)}
            disabled={disabled}
            className="mt-0.5"
          />
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium">{opt.label}</div>
            {opt.description && (
              <div className="text-xs text-muted-foreground mt-0.5">{opt.description}</div>
            )}
          </div>
        </label>
      ))}
    </div>
  );
}

function ConfirmFieldRenderer({
  field,
  value,
  onChange,
  disabled,
}: {
  field: PromptField;
  value: boolean | null;
  onChange: (v: boolean) => void;
  disabled: boolean;
}) {
  return (
    <div className="flex gap-2">
      <Button
        variant={value === true ? "default" : "outline"}
        size="sm"
        onClick={() => onChange(true)}
        disabled={disabled}
        className="flex-1"
      >
        {value === true && <Check className="w-3.5 h-3.5 mr-1.5" />}
        {field.confirmLabel ?? "Yes"}
      </Button>
      <Button
        variant={value === false ? "destructive" : "outline"}
        size="sm"
        onClick={() => onChange(false)}
        disabled={disabled}
        className="flex-1"
      >
        {value === false && <Check className="w-3.5 h-3.5 mr-1.5" />}
        {field.denyLabel ?? "No"}
      </Button>
    </div>
  );
}

function SecretFieldRenderer({
  field,
  value,
  onChange,
  disabled,
}: {
  field: PromptField;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
}) {
  const [visible, setVisible] = useState(false);

  if (disabled && value) {
    // Read-only: show lock icon
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border px-4 py-3 bg-muted/30">
        <Lock className="w-4 h-4 text-muted-foreground" />
        <span className="text-sm text-muted-foreground">Secret stored securely</span>
      </div>
    );
  }

  return (
    <div className="relative">
      <Input
        type={visible ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        placeholder={field.placeholder ?? "Enter secret value..."}
        className="pr-16"
      />
      <div className="absolute right-1 top-1/2 -translate-y-1/2 flex gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-7 w-7"
          onClick={() => setVisible(!visible)}
          disabled={disabled}
        >
          {visible ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
        </Button>
      </div>
    </div>
  );
}

function KeyValueFieldRenderer({
  field,
  value,
  onChange,
  disabled,
}: {
  field: PromptField;
  value: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
  disabled: boolean;
}) {
  // Initialise from pre-defined keys
  const initialised = useRef(false);
  if (!initialised.current && field.keys?.length) {
    const init: Record<string, string> = {};
    for (const k of field.keys) init[k] = value[k] ?? "";
    if (Object.keys(value).length === 0) {
      onChange(init);
    }
    initialised.current = true;
  }

  const entries = Object.entries(value);
  const allowCustom = field.allowCustomKeys !== false;

  const updateKey = (oldKey: string, newKey: string) => {
    const next = { ...value };
    const val = next[oldKey] ?? "";
    delete next[oldKey];
    next[newKey] = val;
    onChange(next);
  };

  const updateValue = (key: string, val: string) => {
    onChange({ ...value, [key]: val });
  };

  const addRow = () => {
    onChange({ ...value, "": "" });
  };

  const removeRow = (key: string) => {
    const next = { ...value };
    delete next[key];
    onChange(next);
  };

  return (
    <div className="space-y-2">
      {entries.map(([k, v], i) => (
        <div key={i} className="flex items-center gap-2">
          <Input
            value={k}
            onChange={(e) => updateKey(k, e.target.value)}
            disabled={disabled || (field.keys?.includes(k) ?? false)}
            placeholder="Key"
            className="h-8 text-sm flex-1"
          />
          <Input
            value={v}
            onChange={(e) => updateValue(k, e.target.value)}
            disabled={disabled}
            placeholder="Value"
            className="h-8 text-sm flex-1"
          />
          {!disabled && allowCustom && !(field.keys?.includes(k)) && (
            <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" onClick={() => removeRow(k)}>
              <span className="text-xs text-destructive">×</span>
            </Button>
          )}
        </div>
      ))}
      {!disabled && allowCustom && (
        <Button variant="outline" size="sm" onClick={addRow} className="text-xs">
          + Add row
        </Button>
      )}
    </div>
  );
}

// Persist submitted state across re-mounts (streaming causes remounts)
const submittedPrompts = new Set<string>();

// ---------------------------------------------------------------------------
// Main card
// ---------------------------------------------------------------------------

type AnswerState = Record<string, unknown>;

function getInitialAnswers(fields: PromptField[]): AnswerState {
  const answers: AnswerState = {};
  for (const f of fields) {
    switch (f.type) {
      case "choice":
        answers[f.id] = f.default ?? "";
        break;
      case "multi-choice":
        answers[f.id] = [];
        break;
      case "confirm":
        answers[f.id] = null;
        break;
      case "secret":
        answers[f.id] = "";
        break;
      case "key-value":
        answers[f.id] = {};
        break;
      default:
        answers[f.id] = "";
    }
  }
  return answers;
}

/** POST a secret to the vault and return the token. */
async function storeSecret(baseUrl: string, value: string, agentId?: string): Promise<string> {
  const res = await fetch(`${baseUrl}/__jobs__/vault/store`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // `ttl: 120` is the non-owner floor; the server upgrades to 15 min
    // when agentId matches an owner-class agent (main + recorded owners).
    body: JSON.stringify({ value, ttl: 120, agentId }),
  });
  if (!res.ok) throw new Error(`Vault store failed: ${res.status}`);
  const data = await res.json() as { token: string };
  return data.token;
}

export function UserPromptCard({ args, result, isRunning, onSubmit, gatewayHttpBaseUrl }: UserPromptCardProps) {
  const fields = args.fields ?? [];
  const skippable = args.skippable !== false;
  const promptId = result?.promptId ?? "";

  // Determine state: check persistent set (survives remounts) + result status
  const isAnswered = !!result && result.status !== "waiting";
  const [localSubmitted, setLocalSubmitted] = useState(() => submittedPrompts.has(promptId));
  const [localSkipped, setLocalSkipped] = useState(false);
  const submitted = isAnswered || localSubmitted || localSkipped;

  const [answers, setAnswers] = useState<AnswerState>(() => getInitialAnswers(fields));
  const [currentPage, setCurrentPage] = useState(0);

  const updateAnswer = useCallback((fieldId: string, value: unknown) => {
    setAnswers((prev) => ({ ...prev, [fieldId]: value }));
  }, []);

  // For multi-field forms, paginate one field per page
  const isPaginated = fields.length > 1;
  const currentField = fields[currentPage];
  const isLastPage = currentPage === fields.length - 1;

  const [submitting, setSubmitting] = useState(false);
  // Track which fields were skipped (paginated forms)
  const [skippedFields, setSkippedFields] = useState<Set<string>>(new Set());

  const handleSubmit = useCallback(async (overrides?: Record<string, unknown>) => {
    if (submitting || localSubmitted) return; // guard against double-fire
    setSubmitting(true);
    try {
      // Resolve answers -- vault-store any secret fields, omit skipped.
      // `overrides` lets a click handler commit its value directly without
      // waiting for setAnswers to flush -- avoids a race where the click
      // handler triggers submit in the same tick the state update is queued.
      const resolvedAnswers: Record<string, unknown> = {};
      for (const f of fields) {
        if (skippedFields.has(f.id)) continue; // omit skipped fields
        let raw = overrides && f.id in overrides ? overrides[f.id] : answers[f.id];
        // Choice field: if user picked "Other..." but typed nothing, drop the
        // internal sentinel so the LLM never sees "__custom__".
        if (f.type === "choice" && raw === "__custom__") raw = "";
        if (f.type === "secret" && typeof raw === "string" && raw && gatewayHttpBaseUrl) {
          // POST to vault, swap plaintext for token
          const token = await storeSecret(gatewayHttpBaseUrl, raw);
          resolvedAnswers[f.id] = token;
        } else {
          resolvedAnswers[f.id] = raw;
        }
      }

      const payload = JSON.stringify({ skipped: false, answers: resolvedAnswers });

      // Build human-readable answer lines
      const answerLines: string[] = [];
      for (const f of fields) {
        const val = resolvedAnswers[f.id];
        if (f.type === "choice" && val) {
          const opt = f.options?.find((o) => o.value === val);
          answerLines.push(`**${f.label}:** ${opt?.label ?? String(val)}`);
        } else if (f.type === "multi-choice" && Array.isArray(val) && val.length) {
          const labels = (val as string[]).map((v) => f.options?.find((o) => o.value === v)?.label ?? v);
          answerLines.push(`**${f.label}:** ${labels.join(", ")}`);
        } else if (f.type === "confirm" && val !== null) {
          answerLines.push(`**${f.label}:** ${val ? (f.confirmLabel ?? "Yes") : (f.denyLabel ?? "No")}`);
        } else if (f.type === "secret" && val) {
          answerLines.push(`**${f.label}:** ******`);
        } else if (f.type === "key-value" && val && typeof val === "object") {
          const entries = Object.entries(val as Record<string, string>).filter(([, v]) => v);
          answerLines.push(`**${f.label}:** ${entries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
        }
      }

      // Readable message for the chat + hidden payload for the agent to parse
      const readableText = answerLines.join("\n");
      const displayText = answerLines.map((l) => l.replace(/\*\*/g, "").replace(/`/g, "")).join(" | ") || "Submitted";
      const messageText = `${readableText}\n\n<!-- user_prompt_response:${promptId} ${payload} -->`;

      onSubmit(messageText, displayText);
      submittedPrompts.add(promptId);
      setLocalSubmitted(true);
    } finally {
      setSubmitting(false);
    }
  }, [answers, fields, promptId, onSubmit, gatewayHttpBaseUrl, skippedFields, submitting, localSubmitted]);

  const handleSkipField = useCallback(() => {
    if (submitting || localSubmitted || localSkipped) return; // guard against double-fire
    if (isPaginated) {
      // Skip current question -- mark it skipped and advance
      setSkippedFields((prev) => new Set(prev).add(fields[currentPage].id));
      if (isLastPage) {
        // Last page -- submit with skipped fields omitted
        void handleSubmit();
      } else {
        setCurrentPage((p) => p + 1);
      }
    } else {
      // Single field -- skip the whole form
      const payload = JSON.stringify({ skipped: true, answers: {} });
      const messageText = `Skipped.\n\n<!-- user_prompt_response:${promptId} ${payload} -->`;
      onSubmit(messageText, "Skipped");
      submittedPrompts.add(promptId);
      setLocalSkipped(true);
    }
  }, [isPaginated, isLastPage, currentPage, fields, promptId, onSubmit, handleSubmit, submitting, localSubmitted, localSkipped]);

  // Summarise answers for read-only state
  const readOnlySummary = useMemo(() => {
    if (localSkipped) return "Skipped";
    const parts: string[] = [];
    for (const f of fields) {
      const val = answers[f.id];
      if (f.type === "choice" && val) {
        const opt = f.options?.find((o) => o.value === val);
        parts.push(`${f.label}: ${opt?.label ?? val}`);
      } else if (f.type === "multi-choice" && Array.isArray(val) && val.length) {
        const labels = (val as string[]).map((v) => f.options?.find((o) => o.value === v)?.label ?? v);
        parts.push(`${f.label}: ${labels.join(", ")}`);
      } else if (f.type === "confirm" && val !== null) {
        parts.push(`${f.label}: ${val ? (f.confirmLabel ?? "Yes") : (f.denyLabel ?? "No")}`);
      } else if (f.type === "secret" && val) {
        parts.push(`${f.label}: ******`);
      } else if (f.type === "key-value" && val && typeof val === "object") {
        const entries = Object.entries(val as Record<string, string>).filter(([, v]) => v);
        parts.push(`${f.label}: ${entries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
      }
    }
    return parts.join("\n") || "Submitted";
  }, [answers, fields, localSkipped]);

  // -----------------------------------------------------------------------
  // Keyboard navigation
  // -----------------------------------------------------------------------

  const cardRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (submitted) return;
    const handler = (e: KeyboardEvent) => {
      // Only handle if focus is within the card
      if (!cardRef.current?.contains(e.target as Node)) return;

      if (e.key === "Enter" && !e.shiftKey) {
        // Enter to submit (or next page)
        e.preventDefault();
        if (isPaginated && !isLastPage) {
          setCurrentPage((p) => p + 1);
        } else {
          void handleSubmit();
        }
      } else if (e.key === "Escape" && skippable) {
        e.preventDefault();
        handleSkipField();
      } else if (e.key === "ArrowLeft" && isPaginated && currentPage > 0) {
        if ((e.target as HTMLElement).tagName !== "INPUT" && (e.target as HTMLElement).tagName !== "TEXTAREA") {
          e.preventDefault();
          setCurrentPage((p) => p - 1);
        }
      } else if (e.key === "ArrowRight" && isPaginated && !isLastPage) {
        if ((e.target as HTMLElement).tagName !== "INPUT" && (e.target as HTMLElement).tagName !== "TEXTAREA") {
          e.preventDefault();
          setCurrentPage((p) => p + 1);
        }
      }
    };

    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [submitted, isPaginated, isLastPage, currentPage, skippable, handleSubmit, handleSkipField]);

  // Animated page transitions
  const [slideDirection, setSlideDirection] = useState<"left" | "right" | null>(null);
  const prevPage = useRef(currentPage);
  useEffect(() => {
    if (currentPage !== prevPage.current) {
      setSlideDirection(currentPage > prevPage.current ? "left" : "right");
      prevPage.current = currentPage;
      const timer = setTimeout(() => setSlideDirection(null), 200);
      return () => clearTimeout(timer);
    }
  }, [currentPage]);

  // -----------------------------------------------------------------------
  // Render
  // -----------------------------------------------------------------------

  // Hide the widget once submitted -- the user's response is visible in chat
  if (submitted) return null;

  return (
    <div
      ref={cardRef}
      role="form"
      aria-label={args.title ?? "Agent question"}
      className={cn(
        "my-2 rounded-lg border overflow-hidden transition-colors duration-200",
        submitted ? "border-border bg-muted/20" : "border-primary/30 bg-card",
      )}
    >
      {/* Header */}
      {(args.title || args.description) && (
        <div className="px-4 pt-3 pb-1">
          {args.title && (
            <div className="flex items-center gap-2">
              <MessageSquare className="w-4 h-4 text-primary" aria-hidden="true" />
              <h4 className="text-sm font-semibold">{args.title}</h4>
              {isPaginated && !submitted && (
                <span className="text-xs text-muted-foreground ml-auto" aria-live="polite">
                  {currentPage + 1} / {fields.length}
                </span>
              )}
            </div>
          )}
          {args.description && (
            <p className="text-xs text-muted-foreground mt-1">{args.description}</p>
          )}
        </div>
      )}

      {/* Submitted state */}
      {submitted ? (
        <div className="px-4 py-3">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Check className="w-4 h-4 text-primary" />
            <span className="whitespace-pre-line">{readOnlySummary}</span>
          </div>
        </div>
      ) : (
        <>
          {/* Field */}
          <div
            className={cn(
              "px-4 py-3 transition-transform duration-200 ease-out",
              slideDirection === "left" && "animate-slide-in-right",
              slideDirection === "right" && "animate-slide-in-left",
            )}
          >
            {currentField && (
              <div className="space-y-2" role="group" aria-labelledby={`field-label-${currentField.id}`}>
                <Label id={`field-label-${currentField.id}`} className="text-sm font-medium">{currentField.label}</Label>
                {currentField.description && (
                  <p className="text-xs text-muted-foreground">{currentField.description}</p>
                )}

                {currentField.type === "choice" && (
                  <ChoiceFieldRenderer
                    field={currentField}
                    value={answers[currentField.id] as string}
                    onChange={(v) => updateAnswer(currentField.id, v)}
                    disabled={submitted}
                  />
                )}

                {currentField.type === "multi-choice" && (
                  <MultiChoiceFieldRenderer
                    field={currentField}
                    value={answers[currentField.id] as string[]}
                    onChange={(v) => updateAnswer(currentField.id, v)}
                    disabled={submitted}
                  />
                )}

                {currentField.type === "confirm" && (
                  <ConfirmFieldRenderer
                    field={currentField}
                    value={answers[currentField.id] as boolean | null}
                    onChange={(v) => {
                      updateAnswer(currentField.id, v);
                      // Single-field confirm: clicking Yes/No is the answer,
                      // commit immediately. Pass v as an override so we don't
                      // race the queued setAnswers update (which is why the
                      // value sometimes came through as null/empty).
                      if (!isPaginated) {
                        void handleSubmit({ [currentField.id]: v });
                      }
                    }}
                    disabled={submitted}
                  />
                )}

                {currentField.type === "secret" && (
                  <SecretFieldRenderer
                    field={currentField}
                    value={answers[currentField.id] as string}
                    onChange={(v) => updateAnswer(currentField.id, v)}
                    disabled={submitted}
                  />
                )}

                {currentField.type === "key-value" && (
                  <KeyValueFieldRenderer
                    field={currentField}
                    value={answers[currentField.id] as Record<string, string>}
                    onChange={(v) => updateAnswer(currentField.id, v)}
                    disabled={submitted}
                  />
                )}

              </div>
            )}
          </div>

          {/* Footer: navigation + submit + skip */}
          <div className="flex items-center gap-2 px-4 py-2 border-t border-border bg-muted/10">
            {/* Pagination arrows */}
            {isPaginated && (
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  disabled={currentPage === 0}
                  onClick={() => setCurrentPage((p) => p - 1)}
                  aria-label="Previous question"
                >
                  <ChevronLeft className="w-4 h-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  disabled={isLastPage}
                  onClick={() => setCurrentPage((p) => p + 1)}
                  aria-label="Next question"
                >
                  <ChevronRight className="w-4 h-4" />
                </Button>
              </div>
            )}

            <div className="flex-1" />

            {/* Skip */}
            {skippable && (
              <Button variant="ghost" size="sm" onClick={handleSkipField} className="text-muted-foreground">
                <SkipForward className="w-3.5 h-3.5 mr-1.5" />
                Skip
              </Button>
            )}

            {/* Submit -- hidden for single-field confirm (Yes/No is the answer) */}
            {isPaginated && !isLastPage ? (
              <Button size="sm" onClick={() => setCurrentPage((p) => p + 1)}>
                Next
                <ChevronRight className="w-3.5 h-3.5 ml-1" />
              </Button>
            ) : !isPaginated && currentField?.type === "confirm" ? null : (
              <Button size="sm" onClick={() => handleSubmit()} disabled={submitting}>
                {submitting ? "Submitting..." : (args.submitLabel ?? "Submit")}
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
