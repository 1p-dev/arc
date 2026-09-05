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
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { Button } from "@/components/ui/button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import { CLOSED_TEXT } from "@/components/chat/UserPromptResponseCard";
import { captureVaultMaterial, type VaultCaptureReceipt } from "@/gateway/vaultApi";
import {
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  Lock,
  MessageSquare,
  SkipForward,
  X,
} from "lucide-react";

// LLMs sometimes emit JSON-escaped prose into these description strings (literal
// "\n", "\t", "\uXXXX") instead of real characters, which then render verbatim in
// the widget (e.g. "\n\n" between paragraphs, "→" instead of "→"). Decode the
// common escapes defensively so the text reads right even when the model gets the
// formatting wrong. The short-circuit keeps normal backslash-free prose untouched.
// (The communication skill also tells agents to use real characters; this is the
// belt-and-braces UI side.)
function decodeJsonEscapes(s: string): string {
  if (!s.includes("\\")) return s;
  return s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, "\t")
    .replace(/\\r/g, "");
}

// Lightweight markdown renderer for description text. Links open in a new tab.
function MarkdownText({ text, className }: { text: string; className?: string }) {
  const decoded = useMemo(() => decodeJsonEscapes(text), [text]);
  return (
    <div
      className={cn(
        "[&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_ul]:my-1 [&_ol]:my-1 [&_li]:my-0",
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={{
          a: ({ href, children, node: _node, ...props }) => (
            <a
              {...props}
              href={href}
              target="_blank"
              rel="noreferrer"
              className="text-primary underline underline-offset-2 hover:text-primary/80"
            >
              {children}
            </a>
          ),
          code: ({ children }) => (
            <code className="text-[11px] bg-muted px-1 py-0.5 rounded">{children}</code>
          ),
          strong: ({ children }) => (
            <strong className="font-medium text-foreground">{children}</strong>
          ),
        }}
      >
        {decoded}
      </ReactMarkdown>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Types (mirror the plugin schema)
// ---------------------------------------------------------------------------

interface PromptOption {
  value: string;
  label: string;
  description?: string;
}

interface PromptPersistConfig {
  name: string;
  label?: string;
  default?: boolean;
  title?: string;
  description?: string;
  kind?:
    | "secret-text"
    | "secure-note"
    | "api-key"
    | "private-key"
    | "certificate"
    | "password"
    | "oauth-bundle"
    | "credential-bundle";
  tags?: string[];
  aliases?: string[];
}

interface PromptField {
  type: "text" | "choice" | "multi-choice" | "confirm" | "secret" | "key-value";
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
  disablePasswordManager?: boolean;
  persist?: PromptPersistConfig;
}

export interface UserPromptArgs {
  title?: string;
  description?: string;
  /**
   * Unvalidated model output off a persisted tool call, NOT a trusted
   * `PromptField[]` -- run it through `normalizePromptFields` before use. Typing
   * it as an array is what let a `{ item: ... }` payload reach a `for...of` and
   * black out the chat (#372).
   */
  fields?: unknown;
  skippable?: boolean;
  submitLabel?: string;
}

export interface UserPromptResult {
  promptId?: string;
  status?: string;
}

export interface UserPromptCardProps {
  /** Tool call args (the form schema). */
  args: UserPromptArgs;
  /** Stable id of this tool call. Used as the dedup key for the module-level
   *  submitted/secret maps so concurrent or sequential prompts don't collide
   *  on an empty id while still unanswered (see #33). */
  toolCallId?: string;
  /** Parsed tool result (if already answered). */
  result?: UserPromptResult;
  /** Whether the tool call is still running (no result yet). */
  isRunning: boolean;
  /** Callback to send the user's answer as the next chat message. */
  onSubmit: (text: string, displayText: string) => void;
  /** HTTP base URL for the runtime (used for vault POST). */
  gatewayHttpBaseUrl?: string;
  /** Per-device operator token used to authenticate the vault POST. */
  gatewayHttpToken?: string;
  /**
   * Id of the agent whose session this prompt belongs to. Sent to the
   * vault so owner agents (main + any recorded owner) get a longer TTL
   * on stored secrets -- covers multi-step setup flows where the token
   * is collected before the agent is ready to use it.
   */
  agentId?: string;
  /** Project selected for this chat. New captured items belong here. */
  projectId?: string;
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

function TextFieldRenderer({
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
  return (
    <Input
      id={`field-input-${field.id}`}
      type="text"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
      placeholder={field.placeholder ?? ""}
      required={field.required}
      className="h-9 text-sm"
    />
  );
}

function SecretFieldRenderer({
  field,
  value,
  onChange,
  disabled,
  persistChecked,
  onPersistChange,
}: {
  field: PromptField;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
  persistChecked: boolean;
  onPersistChange: (v: boolean) => void;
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

  const persist = field.persist;
  const disablePasswordManager = field.disablePasswordManager !== false;

  return (
    <div className="space-y-1.5">
      <div className="relative">
        <Input
          id={`field-input-${field.id}`}
          type={visible ? "text" : "password"}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          disabled={disabled}
          placeholder={field.placeholder ?? "Enter secret value..."}
          required={field.required}
          autoComplete={disablePasswordManager ? "off" : undefined}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          data-1p-ignore={disablePasswordManager ? "true" : undefined}
          data-bwignore={disablePasswordManager ? "true" : undefined}
          data-lpignore={disablePasswordManager ? "true" : undefined}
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
      <p className="text-xs text-muted-foreground flex items-center gap-1.5">
        <Lock className="w-3 h-3" aria-hidden="true" />
        Stored as a temporary token. A countdown appears after you submit.
      </p>
      {persist && (
        <label className="flex items-start gap-2 mt-1 cursor-pointer text-xs">
          <Checkbox
            checked={persistChecked}
            onCheckedChange={(v) => onPersistChange(v === true)}
            disabled={disabled}
            className="mt-0.5"
          />
          <span className="text-muted-foreground leading-snug">
            <span className="font-medium text-foreground">
              {persist.label ?? "Save permanently"}
            </span>
            <span className="ml-1 opacity-80">
              as <code className="text-[11px] bg-muted px-1 py-0.5 rounded">{persist.name}</code>
            </span>
            <span className="block opacity-70">
              Survives restarts. Used by the agent in future sessions instead of asking again.
            </span>
          </span>
        </label>
      )}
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
          {!disabled && allowCustom && !field.keys?.includes(k) && (
            <Button
              variant="ghost"
              size="icon"
              className="h-8 w-8 shrink-0"
              onClick={() => removeRow(k)}
            >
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

const PROMPT_FIELD_TYPES: ReadonlySet<string> = new Set<PromptField["type"]>([
  "text",
  "choice",
  "multi-choice",
  "confirm",
  "secret",
  "key-value",
]);

/**
 * Keep only entries that are actually renderable fields.
 *
 * The args come straight off a persisted tool call, so they are model output,
 * not a validated payload -- a `?? []` guard is not enough. Providers have been
 * seen serialising the array XML-style (`fields: { item: {...} }`, arrays
 * wrapped in a single `item` key) and as a raw JSON string. Both are truthy, so
 * they used to slip through and blow up in `getInitialAnswers`, which iterates
 * `fields` inside a `useState` initialiser. That throws during render, and with
 * no boundary around the message cards React unmounted the entire chat surface:
 * the transcript was intact but the chat area went black on every open, for good
 * (issue #372).
 *
 * Anything that is not an array of field-shaped objects is dropped here so the
 * card can show an inline notice instead of taking the chat down with it.
 */
function normalizePromptFields(raw: unknown): PromptField[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((field): field is PromptField => {
    if (!field || typeof field !== "object" || Array.isArray(field)) return false;
    const candidate = field as Partial<PromptField>;
    return (
      typeof candidate.id === "string" &&
      candidate.id.length > 0 &&
      typeof candidate.type === "string" &&
      PROMPT_FIELD_TYPES.has(candidate.type)
    );
  });
}

function getInitialAnswers(fields: PromptField[]): AnswerState {
  const answers: AnswerState = {};
  for (const f of fields) {
    switch (f.type) {
      case "text":
        answers[f.id] = f.default ?? "";
        break;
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

function hasRequiredAnswer(field: PromptField, value: unknown): boolean {
  if (!field.required) return true;

  switch (field.type) {
    case "text":
    case "secret":
      return typeof value === "string" && value.trim().length > 0;
    case "choice":
      return typeof value === "string" && value.trim().length > 0 && value !== "__custom__";
    case "multi-choice":
      return Array.isArray(value) && value.length > 0;
    case "confirm":
      return typeof value === "boolean";
    case "key-value":
      return (
        !!value &&
        typeof value === "object" &&
        Object.values(value as Record<string, unknown>).some(
          (entry) => typeof entry === "string" && entry.trim().length > 0,
        )
      );
    default:
      return false;
  }
}

interface NativeVaultRef {
  source: "vault";
  provider: "easy";
  id: string;
}

interface PersistedSecretInfo {
  name: string;
  ref: NativeVaultRef;
  secretRef: NativeVaultRef;
}

interface StoredSecretMeta {
  receipt: VaultCaptureReceipt;
  persisted?: PersistedSecretInfo;
}

/**
 * POST a secret to the vault and return the token + expiry.
 * When `persist` is supplied, the server also writes the value to the
 * encrypted durable vault and returns a native reference.
 */
async function storeSecret(
  baseUrl: string,
  authToken: string,
  value: string,
  promptId: string,
  field: PromptField,
  agentId?: string,
  projectId?: string,
  persist?: {
    name: string;
    fieldId: string;
    title: string;
    description?: string;
    kind?: PromptPersistConfig["kind"];
    tags?: string[];
    aliases?: string[];
  },
): Promise<StoredSecretMeta> {
  const captured = await captureVaultMaterial(baseUrl, authToken, value, {
    operation: "user-prompt",
    projectId,
    agentId,
    promptId,
    fieldId: field.id,
    fieldLabel: field.label,
    persist,
  });
  return { receipt: captured.receipt, persisted: captured.persisted };
}

interface StoredSecretEntry {
  fieldId: string;
  fieldLabel: string;
  expiresAt?: number;
}

// Persist post-submit secret expiries across remounts (streaming causes remounts).
const submittedSecrets = new Map<string, StoredSecretEntry[]>();

/**
 * Answers typed but not yet submitted, keyed the same way as the submitted and
 * secret maps above.
 *
 * The card holds its answers in component state, and this card remounts: a new
 * message arriving re-renders the thread, and the surrounding segment is
 * rebuilt (the secret countdown above already carries a note about surviving
 * "streaming-induced remounts"). So half a filled-in form was thrown away by
 * nothing more than the agent saying something else while the operator typed
 * -- and the busier the chat, the more certainly it happened.
 *
 * Keeping the draft out here means a remount rehydrates instead of resetting.
 * Cleared on submit so a later prompt on the same call id starts blank.
 */
type PromptDraft = { answers: AnswerState; page: number; skipped: string[] };
const promptDrafts = new Map<string, PromptDraft>();

function formatRemaining(ms: number): string {
  if (ms <= 0) return "0:00";
  const total = Math.ceil(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export function UserPromptCard({
  args,
  toolCallId,
  result,
  isRunning,
  onSubmit,
  gatewayHttpBaseUrl,
  gatewayHttpToken,
  agentId,
  projectId,
}: UserPromptCardProps) {
  const fields = useMemo(() => normalizePromptFields(args.fields), [args.fields]);
  // The agent asked for a form but sent nothing renderable. The tool itself
  // already rejected the call (`no_fields`), so there is no answer to give --
  // say so instead of rendering an empty form.
  const schemaUnusable = fields.length === 0;
  const skippable = args.skippable !== false;
  const promptId = result?.promptId ?? "";
  // Stable per-prompt key for the module-level submitted/secret maps. The
  // response marker below still uses promptId (wire format), but dedup MUST key
  // on the tool-call id: a running prompt has no result, so promptId is "" and
  // every unanswered prompt would collide on the same empty key -- once one
  // secret was submitted, later prompts rendered as already-answered (the
  // read-only "Secret stored securely" padlock, with no input). #33
  const stableKey = toolCallId || promptId;

  // Determine state: check persistent set (survives remounts) + result status
  const isAnswered = !!result && result.status !== "waiting";
  const [localSubmitted, setLocalSubmitted] = useState(() => submittedPrompts.has(stableKey));
  const [localSkipped, setLocalSkipped] = useState(false);
  const submitted = isAnswered || localSubmitted || localSkipped;

  // Track expiry of any vault-stored secrets so we can render a post-submit
  // countdown. Re-hydrate from the module-scoped map so the countdown survives
  // streaming-induced remounts.
  const [storedSecrets, setStoredSecrets] = useState<StoredSecretEntry[]>(
    () => submittedSecrets.get(stableKey) ?? [],
  );
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    const expiries = storedSecrets
      .map((secret) => secret.expiresAt)
      .filter((expiresAt): expiresAt is number => expiresAt !== undefined);
    if (expiries.length === 0) return;
    const lastExpiry = Math.max(...expiries);
    if (Date.now() >= lastExpiry) {
      setNowTick(Date.now());
      return;
    }
    const handle = setInterval(() => {
      const t = Date.now();
      setNowTick(t);
      if (t >= lastExpiry) clearInterval(handle);
    }, 1000);
    return () => clearInterval(handle);
  }, [storedSecrets]);

  const draft = stableKey ? promptDrafts.get(stableKey) : undefined;
  const [answers, setAnswers] = useState<AnswerState>(() => draft?.answers ?? getInitialAnswers(fields));
  const [currentPage, setCurrentPage] = useState(() => draft?.page ?? 0);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const updateAnswer = useCallback((fieldId: string, value: unknown) => {
    setAnswers((prev) => ({ ...prev, [fieldId]: value }));
    setSubmitError(null);
  }, []);

  // For multi-field forms, paginate one field per page
  const isPaginated = fields.length > 1;
  const currentField = fields[currentPage];
  const isLastPage = currentPage === fields.length - 1;

  // Track which fields were skipped (paginated forms)
  const [skippedFields, setSkippedFields] = useState<Set<string>>(() => new Set(draft?.skipped ?? []));
  // Mirror the in-progress form into the module map on every change, so a
  // remount picks it back up. One effect rather than a write at each mutation
  // site: answers are set from several places (typing, the secret flow, the
  // skip path) and one of them would eventually be missed.
  useEffect(() => {
    if (!stableKey) return;
    if (submitted) {
      promptDrafts.delete(stableKey);
      return;
    }
    promptDrafts.set(stableKey, {
      answers,
      page: currentPage,
      skipped: [...skippedFields],
    });
  }, [stableKey, submitted, answers, currentPage, skippedFields]);

  const currentFieldComplete =
    !currentField ||
    !currentField.required ||
    (!skippedFields.has(currentField.id) &&
      hasRequiredAnswer(currentField, answers[currentField.id]));
  const allRequiredFieldsComplete = fields.every(
    (field) =>
      !field.required ||
      (!skippedFields.has(field.id) && hasRequiredAnswer(field, answers[field.id])),
  );

  const firstIncompleteRequiredBefore = useCallback(
    (endExclusive: number) =>
      fields.findIndex(
        (field, index) =>
          index < endExclusive &&
          field.required &&
          (skippedFields.has(field.id) || !hasRequiredAnswer(field, answers[field.id])),
      ),
    [answers, fields, skippedFields],
  );

  const handlePageChange = useCallback(
    (page: number) => {
      const targetPage = Math.max(0, Math.min(page, fields.length - 1));
      if (targetPage > currentPage) {
        const incompleteIndex = firstIncompleteRequiredBefore(targetPage);
        if (incompleteIndex >= 0) {
          const field = fields[incompleteIndex];
          setCurrentPage(incompleteIndex);
          setSubmitError(`${field.label} is required.`);
          return;
        }
      }
      setSubmitError(null);
      setCurrentPage(targetPage);
    },
    [currentPage, fields, firstIncompleteRequiredBefore],
  );

  const handleNext = useCallback(() => {
    if (!currentField) return;
    if (!currentFieldComplete) {
      setSubmitError(`${currentField.label} is required.`);
      return;
    }
    setSubmitError(null);
    handlePageChange(currentPage + 1);
  }, [currentField, currentFieldComplete, currentPage, handlePageChange]);

  // Per-secret-field "Save permanently" toggle. Default is the schema's
  // `persist.default`, falling back to false.
  const [persistFlags, setPersistFlags] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const f of fields) {
      if (f.type === "secret" && f.persist) init[f.id] = f.persist.default === true;
    }
    return init;
  });
  const togglePersistFlag = useCallback((fieldId: string, v: boolean) => {
    setPersistFlags((prev) => ({ ...prev, [fieldId]: v }));
  }, []);

  const handleSubmit = useCallback(
    async (overrides?: Record<string, unknown>) => {
      if (submitting || localSubmitted) return; // guard against double-fire

      const firstIncompleteRequiredIndex = fields.findIndex((field) => {
        const value = overrides && field.id in overrides ? overrides[field.id] : answers[field.id];
        return field.required && (skippedFields.has(field.id) || !hasRequiredAnswer(field, value));
      });
      if (firstIncompleteRequiredIndex >= 0) {
        const field = fields[firstIncompleteRequiredIndex];
        setCurrentPage(firstIncompleteRequiredIndex);
        setSubmitError(`${field.label} is required.`);
        return;
      }

      setSubmitting(true);
      setSubmitError(null);
      try {
        // Resolve answers -- vault-store any secret fields, omit skipped.
        // `overrides` lets a click handler commit its value directly without
        // waiting for setAnswers to flush -- avoids a race where the click
        // handler triggers submit in the same tick the state update is queued.
        const resolvedAnswers: Record<string, unknown> = {};
        const persistedAnswers: Record<string, PersistedSecretInfo> = {};
        const newlyStored: StoredSecretEntry[] = [];
        for (const f of fields) {
          if (skippedFields.has(f.id)) continue; // omit skipped fields
          let raw = overrides && f.id in overrides ? overrides[f.id] : answers[f.id];
          // Choice field: if user picked "Other..." but typed nothing, drop the
          // internal sentinel so the LLM never sees "__custom__".
          if (f.type === "choice" && raw === "__custom__") raw = "";
          if (f.type === "secret" && typeof raw === "string" && raw) {
            if (!gatewayHttpBaseUrl || !gatewayHttpToken) {
              throw new Error("Secure vault unavailable. Reconnect to the runtime and try again.");
            }
            // Send the material over the isolated capture channel and put only
            // the safe item reference into the agent-visible answer payload.
            const persist =
              f.persist && persistFlags[f.id]
                ? {
                    name: f.persist.name,
                    fieldId: f.id,
                    title: f.persist.title ?? f.label,
                    description: f.persist.description ?? f.description,
                    kind: f.persist.kind,
                    tags: f.persist.tags,
                    aliases: f.persist.aliases,
                  }
                : undefined;
            const stored = await storeSecret(
              gatewayHttpBaseUrl,
              gatewayHttpToken,
              raw,
              stableKey,
              f,
              agentId,
              projectId,
              persist,
            );
            resolvedAnswers[f.id] = stored.receipt.ref;
            if (stored.persisted) persistedAnswers[f.id] = stored.persisted;
            newlyStored.push({
              fieldId: f.id,
              fieldLabel: f.label,
              expiresAt: stored.receipt.expiresAt,
            });
          } else {
            resolvedAnswers[f.id] = raw;
          }
        }
        if (newlyStored.length) {
          const merged = [...(submittedSecrets.get(stableKey) ?? []), ...newlyStored];
          submittedSecrets.set(stableKey, merged);
          setStoredSecrets(merged);
        }

        const payloadObj: Record<string, unknown> = { skipped: false, answers: resolvedAnswers };
        if (Object.keys(persistedAnswers).length > 0) {
          payloadObj.persisted = persistedAnswers;
        }
        const payload = JSON.stringify(payloadObj);

        // Build human-readable answer lines
        const answerLines: string[] = [];
        for (const f of fields) {
          const val = resolvedAnswers[f.id];
          if (f.type === "text" && val) {
            answerLines.push(`**${f.label}:** ${val}`);
          } else if (f.type === "choice" && val) {
            const opt = f.options?.find((o) => o.value === val);
            answerLines.push(`**${f.label}:** ${opt?.label ?? String(val)}`);
          } else if (f.type === "multi-choice" && Array.isArray(val) && val.length) {
            const labels = (val as string[]).map(
              (v) => f.options?.find((o) => o.value === v)?.label ?? v,
            );
            answerLines.push(`**${f.label}:** ${labels.join(", ")}`);
          } else if (f.type === "confirm" && val !== null) {
            answerLines.push(
              `**${f.label}:** ${val ? (f.confirmLabel ?? "Yes") : (f.denyLabel ?? "No")}`,
            );
          } else if (f.type === "secret" && val) {
            const persistedNote = persistedAnswers[f.id]
              ? ` _(saved as \`${persistedAnswers[f.id].name}\`)_`
              : "";
            answerLines.push(`**${f.label}:** ******${persistedNote}`);
          } else if (f.type === "key-value" && val && typeof val === "object") {
            const entries = Object.entries(val as Record<string, string>).filter(([, v]) => v);
            answerLines.push(`**${f.label}:** ${entries.map(([k, v]) => `${k}=${v}`).join(", ")}`);
          }
        }

        // Readable message for the chat + hidden payload for the agent to parse
        const readableText = answerLines.join("\n");
        const messageText = `${readableText}\n\n<!-- user_prompt_response:${promptId} ${payload} -->`;

        setAnswers((previous) => {
          const cleared = { ...previous };
          for (const field of fields) {
            if (field.type === "secret") cleared[field.id] = "";
          }
          return cleared;
        });
        // Use the structured message for the optimistic display too. UserMessage
        // turns it into the same response card used after transcript sync.
        onSubmit(messageText, messageText);
        submittedPrompts.add(stableKey);
        setLocalSubmitted(true);
      } catch (error) {
        setSubmitError(
          error instanceof Error ? error.message : "Could not store the secret securely.",
        );
      } finally {
        setSubmitting(false);
      }
    },
    [
      answers,
      fields,
      promptId,
      stableKey,
      onSubmit,
      gatewayHttpBaseUrl,
      gatewayHttpToken,
      agentId,
      projectId,
      skippedFields,
      submitting,
      localSubmitted,
      persistFlags,
    ],
  );

  /**
   * Close the prompt outright: answer "skipped" for the whole form rather than
   * the one question on screen.
   *
   * It still sends the response, which is the part that matters. The agent is
   * usually blocked waiting on this prompt, so a close that merely hid the
   * card would strand the run with nothing on screen to say why. Once the
   * response is sent the card renders nothing at all (see the `submitted`
   * branch below), so this is the "remove it" the operator wants without
   * rewriting the message the prompt was persisted in.
   */
  const handleSkipAll = useCallback(() => {
    if (submitting || localSubmitted || localSkipped) return;
    // Reported to the agent like any other answer, and distinguishably: it
    // still reads as skipped, so anything already handling that keeps working,
    // but `closed` says the operator dismissed the whole card rather than
    // waving one question through. An agent that asked four things deserves to
    // know none of them are coming.
    const payload = JSON.stringify({ skipped: true, closed: true, answers: {} });
    const messageText = `${CLOSED_TEXT}\n\n<!-- user_prompt_response:${promptId} ${payload} -->`;
    onSubmit(messageText, messageText);
    submittedPrompts.add(stableKey);
    setLocalSkipped(true);
  }, [submitting, localSubmitted, localSkipped, promptId, onSubmit, stableKey]);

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
      onSubmit(messageText, messageText);
      submittedPrompts.add(stableKey);
      setLocalSkipped(true);
    }
  }, [
    isPaginated,
    isLastPage,
    currentPage,
    fields,
    promptId,
    stableKey,
    onSubmit,
    handleSubmit,
    submitting,
    localSubmitted,
    localSkipped,
  ]);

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
          handleNext();
        } else {
          void handleSubmit();
        }
      } else if (e.key === "Escape" && skippable) {
        e.preventDefault();
        handleSkipField();
      } else if (e.key === "ArrowLeft" && isPaginated && currentPage > 0) {
        if (
          (e.target as HTMLElement).tagName !== "INPUT" &&
          (e.target as HTMLElement).tagName !== "TEXTAREA"
        ) {
          e.preventDefault();
          setCurrentPage((p) => p - 1);
        }
      } else if (e.key === "ArrowRight" && isPaginated && !isLastPage) {
        if (
          (e.target as HTMLElement).tagName !== "INPUT" &&
          (e.target as HTMLElement).tagName !== "TEXTAREA"
        ) {
          e.preventDefault();
          setCurrentPage((p) => p + 1);
        }
      }
    };

    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [
    submitted,
    isPaginated,
    isLastPage,
    currentPage,
    skippable,
    handleSubmit,
    handleSkipField,
    handleNext,
  ]);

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

  // Once submitted, the answer is visible in chat. Keep the card visible only
  // when there's a vault-stored secret to show a countdown for -- otherwise
  // hide it.
  if (submitted) {
    if (storedSecrets.length === 0) return null;
    return (
      <div
        role="status"
        aria-label="Stored secrets"
        className="my-2 rounded-lg border border-border bg-muted/20 px-4 py-3 space-y-1.5"
      >
        {storedSecrets.map((s) => {
          const remaining = s.expiresAt === undefined ? undefined : s.expiresAt - nowTick;
          const durable = remaining === undefined;
          const expired = remaining !== undefined && remaining <= 0;
          return (
            <div key={s.fieldId} className="flex items-center gap-2 text-xs">
              <Lock
                className={cn("w-3.5 h-3.5", expired ? "text-muted-foreground/50" : "text-primary")}
                aria-hidden="true"
              />
              <span className="font-medium truncate">{s.fieldLabel}</span>
              <span className="flex-1" />
              {durable ? (
                <span className="text-muted-foreground">Stored in the secure vault</span>
              ) : expired ? (
                <span className="text-muted-foreground">
                  Expired -- agent may need to re-prompt
                </span>
              ) : (
                <span className="text-muted-foreground tabular-nums" aria-live="polite">
                  Expires in {formatRemaining(remaining)}
                </span>
              )}
            </div>
          );
        })}
      </div>
    );
  }

  // Malformed schema on a prompt that never settled: nothing to render and
  // nothing to answer. Say so inline so the rest of the transcript still reads
  // normally. Checked after `submitted` so an already-failed prompt stays hidden
  // rather than resurfacing as a notice.
  if (schemaUnusable) {
    return (
      <div
        role="status"
        className="my-2 rounded-lg border border-border bg-muted/20 px-4 py-3 text-xs text-muted-foreground"
      >
        This question could not be displayed because the agent sent it in an unreadable format. Ask
        the agent to repeat it.
      </div>
    );
  }

  return (
    <div
      ref={cardRef}
      role="form"
      aria-label={
        isPaginated ? (currentField?.label ?? "Agent question") : (args.title ?? "Agent question")
      }
      className={cn(
        "relative my-2 rounded-lg border overflow-hidden transition-colors duration-200",
        submitted ? "border-border/70 bg-muted/20" : "border-border/70 bg-card",
      )}
    >
      {/* Close. Only when the prompt allows skipping: an agent that marked a
          question required is owed an answer, and a one-click dismissal would
          quietly break that contract. */}
      {skippable && (
        <button
          type="button"
          onClick={handleSkipAll}
          disabled={submitting}
          aria-label="Skip this question"
          title="Skip this question"
          className="absolute right-1.5 top-1.5 z-10 flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}

      {/* Header */}
      {(isPaginated ? currentField : args.title || args.description) && (
        <div className="px-4 pt-3 pb-2 pr-10">
          {(isPaginated ? currentField?.label : args.title) && (
            <div className="flex items-center gap-2">
              <MessageSquare className="w-[18px] h-[18px] text-primary" aria-hidden="true" />
              <h4
                className="text-base font-semibold"
                aria-live={isPaginated ? "polite" : undefined}
              >
                {isPaginated ? currentField?.label : args.title}
              </h4>
            </div>
          )}
          {args.description && (!isPaginated || currentPage === 0) && (
            <MarkdownText text={args.description} className="text-sm text-muted-foreground mt-3" />
          )}
          {isPaginated && currentField?.description && (
            <MarkdownText
              text={currentField.description}
              className="text-sm text-muted-foreground mt-3"
            />
          )}
        </div>
      )}

      {/* Field */}
      <div
        className={cn(
          "px-4 py-3 transition-transform duration-200 ease-out",
          slideDirection === "left" && "animate-slide-in-right",
          slideDirection === "right" && "animate-slide-in-left",
        )}
      >
        {currentField && (
          <div
            className="space-y-2"
            role="group"
            aria-labelledby={`field-label-${currentField.id}`}
          >
            <Label
              id={`field-label-${currentField.id}`}
              htmlFor={
                currentField.type === "text" || currentField.type === "secret"
                  ? `field-input-${currentField.id}`
                  : undefined
              }
              className={cn("text-sm font-medium", isPaginated && "sr-only")}
            >
              {currentField.label}
              {currentField.required && (
                <span className="ml-1 text-xs font-normal text-muted-foreground">(required)</span>
              )}
            </Label>
            {!isPaginated && currentField.description && (
              <MarkdownText
                text={currentField.description}
                className="text-xs text-muted-foreground"
              />
            )}

            {currentField.type === "text" && (
              <TextFieldRenderer
                field={currentField}
                value={answers[currentField.id] as string}
                onChange={(v) => updateAnswer(currentField.id, v)}
                disabled={submitted}
              />
            )}

            {currentField.type === "choice" && (
              <ChoiceFieldRenderer
                field={currentField}
                value={answers[currentField.id] as string}
                onChange={(v) => {
                  updateAnswer(currentField.id, v);
                  // Single-field choice without allowCustom or a default:
                  // clicking a radio is the answer, commit immediately
                  // (mirrors the confirm Yes/No pattern). Skip the empty
                  // string and the __custom__ sentinel so we never
                  // auto-submit nothing.
                  if (
                    !isPaginated &&
                    !currentField.allowCustom &&
                    !currentField.default &&
                    v &&
                    v !== "__custom__"
                  ) {
                    void handleSubmit({ [currentField.id]: v });
                  }
                }}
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
                persistChecked={persistFlags[currentField.id] ?? false}
                onPersistChange={(v) => togglePersistFlag(currentField.id, v)}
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
        {/* Numbered question navigation */}
        {isPaginated && (
          <nav aria-label="Questions" className="min-w-0 flex-1 overflow-x-auto">
            <ol className="flex min-w-max items-center px-0.5">
              {fields.map((field, index) => {
                const isCurrent = index === currentPage;
                const isPast = index < currentPage;
                const disabled =
                  index > currentPage && firstIncompleteRequiredBefore(index) >= 0;
                return (
                  <li key={field.id} className="flex items-center">
                    {index > 0 && (
                      <span
                        aria-hidden="true"
                        className={cn(
                          "h-px w-3 shrink-0 sm:w-4",
                          index <= currentPage ? "bg-primary" : "bg-border",
                        )}
                      />
                    )}
                    <Button
                      type="button"
                      variant={isCurrent ? "default" : "outline"}
                      size="icon"
                      className={cn(
                        "h-11 w-11 shrink-0 rounded-full text-xs sm:h-7 sm:w-7",
                        isPast && "border-primary/50 text-primary",
                      )}
                      aria-label={`Question ${index + 1}: ${field.label}`}
                      aria-current={isCurrent ? "step" : undefined}
                      disabled={disabled}
                      onClick={() => handlePageChange(index)}
                    >
                      {index + 1}
                    </Button>
                  </li>
                );
              })}
            </ol>
          </nav>
        )}

        {!isPaginated && <div className="flex-1" />}

        {/* Skip */}
        {skippable && !currentField?.required && (
          <Button
            variant="ghost"
            size="sm"
            onClick={handleSkipField}
            className="text-muted-foreground"
          >
            <SkipForward className="w-3.5 h-3.5 mr-1.5" />
            Skip
          </Button>
        )}

        {/* Submit -- hidden for forms whose interaction IS the answer:
                single-field confirm (Yes/No) and single-field choice with no
                default and no allowCustom (clicking a radio commits). */}
        {(() => {
          const autoSubmitChoice =
            !isPaginated &&
            currentField?.type === "choice" &&
            !currentField.allowCustom &&
            !currentField.default;
          const autoSubmitConfirm = !isPaginated && currentField?.type === "confirm";
          if (isPaginated && !isLastPage) {
            return (
              <Button size="sm" onClick={handleNext} disabled={!currentFieldComplete}>
                Next
                <ChevronRight className="w-3.5 h-3.5 ml-1" />
              </Button>
            );
          }
          if (autoSubmitConfirm || autoSubmitChoice) return null;
          return (
            <Button
              size="sm"
              onClick={() => handleSubmit()}
              disabled={submitting || !allRequiredFieldsComplete}
            >
              {submitting ? "Submitting..." : (args.submitLabel ?? "Submit")}
            </Button>
          );
        })()}
      </div>
      {submitError && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {submitError}
        </p>
      )}
    </div>
  );
}
