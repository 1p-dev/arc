import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Check, Copy, Eye, EyeOff, Loader2, Plus, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Toggle } from "@/components/ui/toggle";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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
import { useGateway } from "@/gateway/hooks";
import {
  MCP_DEFAULT_SCOPES,
  MCP_OWNER_LABEL,
  MCP_SCOPE_CHOICES,
  mcpScopeLabel,
  type McpScope,
} from "@/lib/apiKeyScopes";
import { copyText } from "@/lib/copy-text";
import {
  maskHarnessKey,
  NEW_KEY_CHOICE,
  pastedKeyMatches,
  type HarnessKeyChoice,
  type HarnessKeyIssued,
  type HarnessKeyRecord,
  type HeldHarnessKey,
} from "@/lib/harnessKeys";
import { relativeTime } from "@/lib/relativeTime";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";
import { KEYS_ACTION_BUTTON_CLASS } from "@/components/api-keys/page-classes";
import { cn } from "@/lib/utils";

/**
 * The one place a harness key is chosen, on the MCP page and on the API keys
 * MCP tab: create a new key, or pick an existing one and paste the secret the
 * operator saved or reissue it. Once the page holds a secret it shows it
 * masked, with Show and Copy, and every prompt below carries it.
 *
 * An existing key's secret cannot be shown again: the store keeps only its
 * SHA-256. Pasting keeps the secret in this page's memory only; reissuing
 * gives the same key (same id, contact, scopes and history) a new secret and
 * stops the old one at once (`apikeys.reissue`).
 */

type GwClient = ReturnType<typeof useGateway>;

async function issue(gw: GwClient, method: "apikeys.create" | "apikeys.reissue", params: Record<string, unknown>) {
  const res = await gw.request(method, params);
  if (!res.ok) {
    const payload = (res.payload ?? {}) as { error?: string; message?: string };
    throw new Error(payload.message ?? payload.error ?? res.error?.message ?? `${method} failed`);
  }
  const answer = (res.payload ?? {}) as Partial<HarnessKeyIssued>;
  if (!answer.token || !answer.record) throw new Error("The runtime did not return a key.");
  return { record: answer.record, token: answer.token };
}

const REISSUE_ASSIST_DEF = defineAssist({
  id: "harness-key-reissue",
  title: "Reissue harness key",
  coverage: {
    level: "info",
    notes: "Reissuing is an operator-only security action in this confirmation dialog.",
  },
  summary:
    "Reissuing gives this harness key a new secret, shown once, and stops the old one at once wherever it is used. " +
    "The key keeps its id, name, permissions, contact and history, so the harness still speaks as the same contact. " +
    "Every harness still using the old secret needs the new one before it can connect again.",
  skills: ["ui-mcp"],
});

/** Every scope but the owner switch starts on: a harness that can do little is little use. */
/** Every choice in the order the form offers them, for sending in that order. */
const ALL_SCOPES: readonly McpScope[] = MCP_SCOPE_CHOICES.map((choice) => choice.scope);

type ExpiryPreset = "never" | "7" | "30" | "90";

const EXPIRY_LABELS: Record<ExpiryPreset, string> = {
  never: "Never",
  "7": "In 7 days",
  "30": "In 30 days",
  "90": "In 90 days",
};

function keySummary(key: HarnessKeyRecord): string {
  const scopes = key.scopes.map(mcpScopeLabel).join(", ");
  const used = key.lastUsedAt === null ? "never used" : `last used ${relativeTime(new Date(key.lastUsedAt).toISOString())}`;
  return `${scopes} · ${used}`;
}

export function HarnessKeyPicker({
  keys,
  choice,
  onKeysChanged,
}: {
  /** The instance's live harness keys; null while loading. */
  keys: HarnessKeyRecord[] | null;
  choice: HarnessKeyChoice;
  /** Called after a key is made or reissued, for a list to refetch. */
  onKeysChanged?: () => void;
}) {
  // A key just made may not be in the list yet; the record it came back with stands in.
  const listed = keys ?? [];
  const options = [...choice.heldRecords.filter((held) => !listed.some((key) => key.id === held.id)), ...listed];
  // With no keys at all, there is nothing to choose between: start on a new one.
  const shown = choice.choice || (keys !== null && options.length === 0 ? NEW_KEY_CHOICE : "");
  const record = options.find((key) => key.id === shown) ?? null;
  const held = choice.held;
  // The form or field that produced a key unmounts as the key is held, which
  // would drop focus on the page body; the held key's Copy takes it instead.
  const [focusHeld, setFocusHeld] = useState(false);
  const holdNow = (key: HeldHarnessKey) => {
    choice.hold(key);
    setFocusHeld(true);
  };

  return (
    <div className="space-y-3" data-harness-key-picker>
      <Select value={shown} onValueChange={choice.setChoice}>
        <SelectTrigger aria-label="Harness key" className="h-11 text-xs sm:h-8 sm:max-w-md" data-harness-key-select>
          <SelectValue placeholder={keys === null ? "Loading keys…" : "Choose a key, or create one"}>
            {shown === NEW_KEY_CHOICE ? "Create new key" : (record?.name ?? undefined)}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NEW_KEY_CHOICE} className="text-xs">
            <span className="inline-flex items-center gap-1.5">
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              Create new key
            </span>
          </SelectItem>
          {options.length > 0 ? (
            <>
              <SelectSeparator />
              <SelectGroup>
                <SelectLabel className="text-xs font-medium text-muted-foreground">Your MCP keys</SelectLabel>
                {options.map((key) => (
                  <SelectItem key={key.id} value={key.id} className="text-xs">
                    <span className="flex flex-col">
                      <span className="font-medium">{key.name}</span>{" "}
                      <span className="text-muted-foreground">{keySummary(key)}</span>
                    </span>
                  </SelectItem>
                ))}
              </SelectGroup>
            </>
          ) : null}
        </SelectContent>
      </Select>

      {shown === NEW_KEY_CHOICE ? (
        <CreateKeyForm
          onCreated={(issued) => {
            holdNow({ ...issued, how: "created" });
            onKeysChanged?.();
          }}
        />
      ) : null}

      {held ? (
        <HeldKey
          held={held}
          revealed={choice.revealed}
          onRevealedChange={choice.setRevealed}
          takeFocus={focusHeld}
          onFocusTaken={() => setFocusHeld(false)}
          onCopied={choice.markHeldCopied}
        />
      ) : record ? (
        <ExistingKey
          key={record.id}
          record={record}
          onPasted={(token) => holdNow({ record, token, how: "pasted" })}
          onReissued={(issued) => {
            holdNow({ ...issued, how: "reissued" });
            onKeysChanged?.();
          }}
        />
      ) : null}
    </div>
  );
}

function CreateKeyForm({ onCreated }: { onCreated: (issued: { record: HarnessKeyRecord; token: string }) => void }) {
  const gw = useGateway();
  const ids = useId();
  const [name, setName] = useState("");
  const [scopes, setScopes] = useState<string[]>([...MCP_DEFAULT_SCOPES]);
  const [owner, setOwner] = useState(false);
  const [expiry, setExpiry] = useState<ExpiryPreset>("never");
  const [creating, setCreating] = useState(false);
  // The owner switch acts through chat turns, so it goes with Chat.
  const canOwn = scopes.includes("mcp.chat");
  const ownerOn = owner && canOwn;

  const create = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || scopes.length === 0) return;
    const chosen: McpScope[] = [
      ...ALL_SCOPES.filter((scope) => scopes.includes(scope)),
      ...(ownerOn ? (["mcp.owner"] as const) : []),
    ];
    setCreating(true);
    try {
      const expiresAt = expiry === "never" ? undefined : Date.now() + Number(expiry) * 24 * 60 * 60 * 1000;
      const issued = await issue(gw, "apikeys.create", {
        name: trimmed,
        scopes: chosen,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
      toast.success(`Created ${issued.record.name}`);
      onCreated(issued);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setCreating(false);
    }
  };

  return (
    <form
      onSubmit={(event) => void create(event)}
      className="space-y-4 rounded-xl bg-[color-mix(in_srgb,hsl(var(--muted))_60%,hsl(var(--card)))] p-4"
      aria-label="Create a harness key"
      data-harness-key-create
    >
      <label className="block space-y-1 text-xs">
        <span className="font-medium">Name</span>
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="Claude Code (laptop)"
          autoComplete="off"
          className="h-11 text-xs sm:h-8 sm:max-w-sm"
        />
      </label>

      <div role="group" aria-labelledby={`${ids}-may`} className="space-y-1.5">
        <div id={`${ids}-may`} className="text-xs font-medium">
          It may
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <ToggleGroup
            type="multiple"
            value={scopes}
            onValueChange={(next) => {
              // The owner switch and the model scope both act through chat messages.
              const withChat = next.includes("mcp.chat");
              setScopes(withChat ? next : next.filter((scope) => scope !== "mcp.model"));
              if (!withChat) setOwner(false);
            }}
            aria-label="What the harness may do"
            className="flex-wrap justify-start gap-1.5"
          >
            {MCP_SCOPE_CHOICES.map((scope) => {
              const on = scopes.includes(scope.scope);
              return (
                <ToggleGroupItem
                  key={scope.scope}
                  value={scope.scope}
                  title={scope.hint}
                  disabled={scope.scope === "mcp.model" && !scopes.includes("mcp.chat")}
                  variant="outline"
                  className="h-11 gap-1 rounded-full px-3 text-xs [corner-shape:round] sm:h-8 data-[state=on]:border-primary data-[state=on]:bg-[color-mix(in_srgb,hsl(var(--primary))_10%,hsl(var(--card)))] data-[state=on]:text-foreground"
                >
                  {on ? <Check className="h-3 w-3" aria-hidden="true" /> : null}
                  {scope.label}
                </ToggleGroupItem>
              );
            })}
          </ToggleGroup>
          <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />
          <Toggle
            pressed={ownerOn}
            onPressedChange={setOwner}
            disabled={!canOwn}
            variant="outline"
            aria-describedby={`${ids}-owner`}
            className="h-11 gap-1 rounded-full px-3 text-xs [corner-shape:round] sm:h-8 data-[state=on]:border-[hsl(var(--tone-warning))] data-[state=on]:bg-[color-mix(in_srgb,hsl(var(--tone-warning))_16%,hsl(var(--card)))] data-[state=on]:text-foreground"
          >
            {ownerOn ? <Check className="h-3 w-3" aria-hidden="true" /> : null}
            {MCP_OWNER_LABEL}
          </Toggle>
        </div>
        <p
          id={`${ids}-owner`}
          className={`text-xs ${ownerOn ? "text-[hsl(var(--tone-warning-fg))]" : "text-muted-foreground"}`}
        >
          {canOwn
            ? "Owner lets agents treat its messages as yours, owner-only tools included. Only for a harness you trust as yourself."
            : "Owner needs Chat."}
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <label className="block space-y-1 text-xs">
          <span className="font-medium">Expires</span>
          <Select value={expiry} onValueChange={(value) => setExpiry(value as ExpiryPreset)}>
            <SelectTrigger className="h-11 w-36 text-xs sm:h-8">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(EXPIRY_LABELS) as ExpiryPreset[]).map((preset) => (
                <SelectItem key={preset} value={preset} className="text-xs">
                  {EXPIRY_LABELS[preset]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
        <Button
          type="submit"
          size="sm"
          className={cn(KEYS_ACTION_BUTTON_CLASS, "ml-auto")}
          disabled={creating || !name.trim() || scopes.length === 0}
        >
          {creating ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
          Create key
        </Button>
      </div>
    </form>
  );
}

function ExistingKey({
  record,
  onPasted,
  onReissued,
}: {
  record: HarnessKeyRecord;
  onPasted: (token: string) => void;
  onReissued: (issued: { record: HarnessKeyRecord; token: string }) => void;
}) {
  const gw = useGateway();
  const ids = useId();
  const [pasted, setPasted] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [reissuing, setReissuing] = useState(false);
  const wrong = pasted.length >= record.keyPrefix.length && !pasted.startsWith(record.keyPrefix);
  useAssistDefinition(confirming ? REISSUE_ASSIST_DEF : null, "modal");

  const reissue = async () => {
    setReissuing(true);
    try {
      const issued = await issue(gw, "apikeys.reissue", { id: record.id });
      toast.success(`Reissued ${issued.record.name}`);
      setConfirming(false);
      onReissued(issued);
    } catch (err) {
      toast.error((err as Error).message);
    } finally {
      setReissuing(false);
    }
  };

  return (
    <div className="space-y-3 rounded-xl bg-[color-mix(in_srgb,hsl(var(--muted))_60%,hsl(var(--card)))] p-4" data-harness-key-existing={record.id}>
      <p className="text-xs text-muted-foreground">
        {keySummary(record)}. Player One keeps only a fingerprint of a key, so it cannot show this one again: paste the key
        you saved, or reissue it.
      </p>
      <div className="space-y-1 text-xs">
        <label htmlFor={`${ids}-input`} className="block font-medium">
          Paste the key
        </label>
        <Input
          id={`${ids}-input`}
          value={pasted}
          onChange={(event) => {
            const value = event.target.value.trim();
            if (pastedKeyMatches(record, value)) {
              setPasted("");
              onPasted(value);
              return;
            }
            setPasted(value);
          }}
          placeholder={`${record.keyPrefix}…`}
          autoComplete="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          aria-invalid={wrong || undefined}
          aria-describedby={`${ids}-paste`}
          className="h-11 font-mono text-xs sm:h-8 sm:max-w-md"
        />
        <p id={`${ids}-paste`} className={wrong ? "text-destructive" : "text-muted-foreground"}>
          {wrong
            ? `That is not this key: it starts with ${record.keyPrefix}.`
            : "It stays on this page only, and fills in every setup prompt and line."}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>Lost it?</span>
        <Button variant="outline" size="sm" className={KEYS_ACTION_BUTTON_CLASS} onClick={() => setConfirming(true)}>
          <RefreshCw aria-hidden="true" />
          Reissue key
        </Button>
      </div>

      <AlertDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !reissuing) setConfirming(false);
        }}
      >
        <AlertDialogContent data-assist-surface="Harness key › Reissue">
          <AlertDialogHeader>
            <AlertDialogTitle>Reissue {record.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              It gets a new secret, and the old one stops working at once, wherever it is used.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={reissuing}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={reissuing}
              onClick={(event) => {
                event.preventDefault();
                void reissue();
              }}
            >
              {reissuing ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
              Reissue key
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

const HELD_LINES: Record<HeldHarnessKey["how"], string> = {
  created: "New key, filled into every setup prompt and line. Once you leave this page it cannot be shown again.",
  reissued:
    "New secret; the old one no longer works. Filled into every setup prompt and line, and once you leave this page it cannot be shown again.",
  pasted: "Filled into every setup prompt and line, and kept on this page only.",
};

function HeldKey({
  held,
  revealed,
  onRevealedChange,
  takeFocus,
  onFocusTaken,
  onCopied,
}: {
  held: HeldHarnessKey;
  revealed: boolean;
  onRevealedChange: (revealed: boolean) => void;
  takeFocus: boolean;
  onFocusTaken: () => void;
  onCopied: () => void;
}) {
  const copyButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!takeFocus) return;
    copyButton.current?.focus();
    onFocusTaken();
  }, [takeFocus, onFocusTaken]);

  return (
    <Notice
      tone="info"
      accent
      className="space-y-1.5"
      data-harness-key-held={held.how}
    >
      <div className="flex flex-wrap items-center gap-1">
        <code
          className="min-w-0 flex-1 truncate rounded-lg bg-muted px-2.5 py-1.5 font-mono text-xs text-foreground"
          aria-label={`${held.record.name} key`}
          data-harness-key-value
        >
          {revealed ? held.token : maskHarnessKey(held)}
        </code>
        <Button
          variant="ghost"
          size="sm"
          className={KEYS_ACTION_BUTTON_CLASS}
          aria-label={revealed ? "Hide key" : "Show key"}
          onClick={() => onRevealedChange(!revealed)}
        >
          {revealed ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
          {revealed ? "Hide" : "Show"}
        </Button>
        <Button
          ref={copyButton}
          variant="ghost"
          size="sm"
          className={KEYS_ACTION_BUTTON_CLASS}
          aria-label="Copy key"
          onClick={() => {
            copyText(held.token, "Key");
            onCopied();
          }}
        >
          <Copy aria-hidden="true" />
          Copy
        </Button>
      </div>
      <NoticeText className="text-muted-foreground">{HELD_LINES[held.how]}</NoticeText>
    </Notice>
  );
}
