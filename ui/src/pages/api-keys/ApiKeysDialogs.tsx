import { useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, Copy, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { QuietScroller } from "@/components/QuietScroller";
import { HarnessConnect } from "@/components/mcp/HarnessSetup";
import { HarnessKeyPicker } from "@/components/mcp/HarnessKeyPicker";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { AccountPool } from "@/gateway/accountPools";
import { COMPLETIONS_OWNER_WARNING, MCP_OWNER_LABEL } from "@/lib/apiKeyScopes";
import { copyText } from "@/lib/copy-text";
import { MCP_PAGE_PATH } from "@/lib/harnessConnect";
import { NEW_KEY_CHOICE, useHarnessKeyChoice, type HarnessKeyRecord } from "@/lib/harnessKeys";
import { AllowedModelsField, ApiKeyPoolField, type ModelChoice } from "./ApiKeyScopeFields";
import { hasCompletionsOwner, type ApiKeyRecord } from "./key-format";

/**
 * The API keys page's dialogs. The page owns the calls and what they change;
 * these hold only their own fields, which start empty at every opening
 * because Radix unmounts a closed dialog's content.
 */

type ExpiryPreset = "never" | "7d" | "30d" | "90d" | "custom";

function expiresAtFor(preset: ExpiryPreset, custom: string): number | null {
  if (preset === "never") return null;
  if (preset === "custom") {
    const ms = custom ? new Date(custom).getTime() : NaN;
    if (!Number.isFinite(ms)) throw new Error("Pick an expiry date and time.");
    if (ms <= Date.now()) throw new Error("Expiry must be in the future.");
    return ms;
  }
  const days = preset === "7d" ? 7 : preset === "30d" ? 30 : 90;
  return Date.now() + days * 24 * 60 * 60 * 1000;
}

export type CreateApiKeyInput = {
  name: string;
  expiresAt: number | null;
  owner: boolean;
  poolId: string | null;
  allowedModels: string[] | null;
};

export type UpdateApiKeySettingsInput = {
  poolId: string | null;
  allowedModels: string[] | null;
  owner: boolean;
};

function arraysEqual(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  return left.every((val, idx) => val === right[idx]);
}

function CreateKeyForm({
  pools,
  poolsLoading = false,
  poolsError = null,
  poolsSupported = true,
  models,
  onCancel,
  onCreate,
}: {
  pools: readonly AccountPool[];
  poolsLoading?: boolean;
  poolsError?: string | null;
  poolsSupported?: boolean;
  models: readonly ModelChoice[];
  onCancel: () => void;
  onCreate: (input: CreateApiKeyInput) => Promise<void>;
}) {
  const ownerId = useId();
  const [keyName, setKeyName] = useState("");
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>("never");
  const [customExpiry, setCustomExpiry] = useState("");
  const [poolId, setPoolId] = useState<string | null>(null);
  const [allowedModels, setAllowedModels] = useState<string[] | null>(null);
  const [owner, setOwner] = useState(false);
  const [creating, setCreating] = useState(false);

  const create = async () => {
    const name = keyName.trim();
    if (!name) {
      toast.error("Give the key a name.");
      return;
    }
    let expiresAt: number | null;
    try {
      expiresAt = expiresAtFor(expiryPreset, customExpiry);
    } catch (e) {
      toast.error((e as Error).message);
      return;
    }
    setCreating(true);
    try {
      await onCreate({ name, expiresAt, owner, poolId, allowedModels });
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      <QuietScroller frameClassName="flex-auto" className="space-y-4 overflow-y-auto px-6 py-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_9.5rem]">
          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">Name</span>
            <Input
              value={keyName}
              onChange={(event) => setKeyName(event.target.value)}
              autoComplete="off"
              placeholder="e.g. My CLI tool"
              className="[@media(pointer:coarse)]:h-11"
            />
            <span className="block text-xs text-muted-foreground">The app or device that uses this key.</span>
          </label>

          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">Expires</span>
            <Select value={expiryPreset} onValueChange={(value) => setExpiryPreset(value as ExpiryPreset)}>
              <SelectTrigger className="[@media(pointer:coarse)]:h-11">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="never">Never</SelectItem>
                <SelectItem value="7d">7 days</SelectItem>
                <SelectItem value="30d">30 days</SelectItem>
                <SelectItem value="90d">90 days</SelectItem>
                <SelectItem value="custom">Custom…</SelectItem>
              </SelectContent>
            </Select>
            <span className="block text-xs text-muted-foreground">Shortest is safest.</span>
          </label>
        </div>

        {expiryPreset === "custom" && (
          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">Expiry date and time</span>
            <Input type="datetime-local" value={customExpiry} onChange={(event) => setCustomExpiry(event.target.value)} />
          </label>
        )}

        {pools.length > 1 || poolId !== null || poolsLoading || (Boolean(poolsError) && !poolsSupported) ? (
          <ApiKeyPoolField
            pools={pools}
            poolsLoading={poolsLoading}
            poolsError={poolsError}
            poolsSupported={poolsSupported}
            value={poolId}
            onChange={setPoolId}
            disabled={creating}
          />
        ) : null}

        <AllowedModelsField models={models} value={allowedModels} onChange={setAllowedModels} disabled={creating} />

        <div className="flex items-center justify-between gap-3 rounded-xl border border-border px-3 py-2.5 text-sm">
          <div className="min-w-0">
            <span className="font-medium">Access</span>
            <p className="text-xs text-muted-foreground">Calls LLM endpoints and lists their models only.</p>
          </div>
          <Badge variant="secondary" className="shrink-0 font-normal">
            Calls models
          </Badge>
        </div>

        <div className="space-y-1.5 rounded-xl border border-border p-3 text-sm">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={ownerId} className="font-medium">
              {MCP_OWNER_LABEL}
            </label>
            <Switch
              id={ownerId}
              checked={owner}
              onCheckedChange={setOwner}
              aria-describedby={`${ownerId}-warning`}
            />
          </div>
          <p
            id={`${ownerId}-warning`}
            className={`text-xs ${owner ? "text-[hsl(var(--tone-warning-fg))]" : "text-muted-foreground"}`}
          >
            {COMPLETIONS_OWNER_WARNING}
          </p>
        </div>
      </QuietScroller>

      <DialogFooter className="shrink-0 gap-2 border-t border-border/60 px-6 py-4 sm:gap-2">
        <Button variant="outline" className="[@media(pointer:coarse)]:min-h-11" onClick={onCancel} disabled={creating}>
          Cancel
        </Button>
        <Button className="[@media(pointer:coarse)]:min-h-11" onClick={() => void create()} disabled={creating || !keyName.trim()}>
          {creating && <Loader2 className="animate-spin" />}
          Create key
        </Button>
      </DialogFooter>
    </>
  );
}

export function CreateKeyDialog({
  open,
  pools,
  poolsLoading = false,
  poolsError = null,
  poolsSupported = true,
  models,
  onOpenChange,
  onCreate,
}: {
  open: boolean;
  pools: readonly AccountPool[];
  poolsLoading?: boolean;
  poolsError?: string | null;
  poolsSupported?: boolean;
  models: readonly ModelChoice[];
  onOpenChange: (open: boolean) => void;
  /** Makes the key; the page closes this dialog and shows the key once it has one. */
  onCreate: (input: CreateApiKeyInput) => Promise<void>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[min(46rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
        data-assist-surface="Admin › API keys › Create"
      >
        <DialogHeader className="shrink-0 border-b border-border/60 px-6 py-4 text-left">
          <DialogTitle>New API key</DialogTitle>
          <DialogDescription>A key an app or script uses to call your models through the LLM endpoints.</DialogDescription>
        </DialogHeader>
        <CreateKeyForm
          pools={pools}
          poolsLoading={poolsLoading}
          poolsError={poolsError}
          poolsSupported={poolsSupported}
          models={models}
          onCancel={() => onOpenChange(false)}
          onCreate={onCreate}
        />
      </DialogContent>
    </Dialog>
  );
}

/** The new key in full, the one time it is ever shown. */
export function CreatedKeyDialog({ createdKey, onClose }: { createdKey: { name: string; token: string } | null; onClose: () => void }) {
  return (
    <Dialog
      open={createdKey !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md" data-assist-surface="Admin › API keys › Key created">
        <DialogHeader>
          <DialogTitle>Key created{createdKey ? `: ${createdKey.name}` : ""}</DialogTitle>
          <DialogDescription>Copy it now. It will never be shown again.</DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2">
          <Input
            readOnly
            value={createdKey?.token ?? ""}
            className="font-mono text-xs"
            aria-label="The new key"
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            variant="outline"
            size="icon"
            className="shrink-0"
            title="Copy key"
            aria-label="Copy key"
            onClick={() => {
              if (createdKey) copyText(createdKey.token, "Key");
            }}
          >
            <Copy />
          </Button>
        </div>

        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function KeySettingsForm({
  target,
  pools,
  poolsLoading = false,
  poolsError = null,
  poolsSupported = true,
  models,
  saving,
  saveError,
  onClose,
  onSave,
}: {
  target: ApiKeyRecord;
  pools: readonly AccountPool[];
  poolsLoading?: boolean;
  poolsError?: string | null;
  poolsSupported?: boolean;
  models: readonly ModelChoice[];
  saving: boolean;
  saveError: string | null;
  onClose: () => void;
  onSave: (id: string, patch: UpdateApiKeySettingsInput) => Promise<void>;
}) {
  const ownerId = useId();
  const initialPoolId = target.poolId ?? null;
  const initialModels = target.allowedModels && target.allowedModels.length > 0 ? target.allowedModels : null;
  const initialOwner = hasCompletionsOwner(target);

  const [poolId, setPoolId] = useState<string | null>(initialPoolId);
  const [allowedModels, setAllowedModels] = useState<string[] | null>(initialModels);
  const [owner, setOwner] = useState<boolean>(initialOwner);

  const dirty =
    poolId !== initialPoolId ||
    !arraysEqual(allowedModels, initialModels) ||
    owner !== initialOwner;

  return (
    <>
      <QuietScroller frameClassName="flex-auto" className="space-y-4 overflow-y-auto px-6 py-4">
        {pools.length > 1 || poolId !== null || poolsLoading || (Boolean(poolsError) && !poolsSupported) ? (
          <ApiKeyPoolField
            pools={pools}
            poolsLoading={poolsLoading}
            poolsError={poolsError}
            poolsSupported={poolsSupported}
            value={poolId}
            onChange={setPoolId}
            disabled={saving}
          />
        ) : null}

        <AllowedModelsField models={models} value={allowedModels} onChange={setAllowedModels} disabled={saving} />

        <div className="space-y-1.5 rounded-xl border border-border p-3 text-sm">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={ownerId} className="font-medium">
              {MCP_OWNER_LABEL}
            </label>
            <Switch
              id={ownerId}
              checked={owner}
              disabled={saving}
              aria-describedby={`${ownerId}-warning`}
              onCheckedChange={setOwner}
            />
          </div>
          <p
            id={`${ownerId}-warning`}
            className={`text-xs ${owner ? "text-[hsl(var(--tone-warning-fg))]" : "text-muted-foreground"}`}
          >
            {COMPLETIONS_OWNER_WARNING}
          </p>
        </div>

        {saveError ? (
          <Notice tone="danger" accent role="alert" data-key-settings-error>
            <AlertCircle aria-hidden="true" />
            <NoticeTitle>Couldn&rsquo;t save key settings</NoticeTitle>
            <NoticeText>{saveError}</NoticeText>
          </Notice>
        ) : null}
      </QuietScroller>

      <DialogFooter className="shrink-0 gap-2 border-t border-border/60 px-6 py-4 sm:gap-2">
        <Button variant="outline" className="[@media(pointer:coarse)]:min-h-11" onClick={onClose} disabled={saving}>
          Cancel
        </Button>
        <Button
          className="[@media(pointer:coarse)]:min-h-11"
          disabled={saving || !dirty}
          onClick={() => void onSave(target.id, { poolId, allowedModels, owner })}
          data-key-settings-save
        >
          {saving && <Loader2 className="animate-spin" />}
          Save changes
        </Button>
      </DialogFooter>
    </>
  );
}

/** Settings for a live plain LLM-endpoint key: account pool, allowed models and owner switch. */
export function KeySettingsDialog({
  target,
  pools,
  poolsLoading = false,
  poolsError = null,
  poolsSupported = true,
  models,
  saving,
  saveError,
  onClose,
  onSave,
}: {
  target: ApiKeyRecord | null;
  pools: readonly AccountPool[];
  poolsLoading?: boolean;
  poolsError?: string | null;
  poolsSupported?: boolean;
  models: readonly ModelChoice[];
  saving: boolean;
  saveError: string | null;
  onClose: () => void;
  onSave: (id: string, patch: UpdateApiKeySettingsInput) => Promise<void>;
}) {
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent
        className="flex max-h-[min(46rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
        data-assist-surface="Admin › API keys › Settings"
      >
        <DialogHeader className="shrink-0 border-b border-border/60 px-6 py-4 text-left">
          <DialogTitle>Key settings{target ? `: ${target.name}` : ""}</DialogTitle>
          <DialogDescription>
            Choose which account pool this key bills, which models it may call, and whether calls count as yours.
          </DialogDescription>
        </DialogHeader>
        {target ? (
          <KeySettingsForm
            key={target.id}
            target={target}
            pools={pools}
            poolsLoading={poolsLoading}
            poolsError={poolsError}
            poolsSupported={poolsSupported}
            models={models}
            saving={saving}
            saveError={saveError}
            onClose={onClose}
            onSave={onSave}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

export function RevokeKeyDialog({
  target,
  revoking,
  onCancel,
  onConfirm,
}: {
  target: { name: string } | null;
  revoking: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !revoking) onCancel();
      }}
    >
      <AlertDialogContent data-assist-surface="Admin › API keys › Revoke">
        <AlertDialogHeader>
          <AlertDialogTitle>Revoke {target?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Everything using this key stops working at once. This cannot be undone; to keep an app connected, give it a new key first.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={revoking}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            disabled={revoking}
            onClick={(event) => {
              event.preventDefault();
              onConfirm();
            }}
          >
            {revoking && <Loader2 className="animate-spin" />}
            Revoke key
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * Mounted with the dialog, so every opening starts on a new key and closing
 * it forgets any key it held.
 */
function HarnessKeyDialogBody({
  keys,
  origin,
  onKeysChanged,
  onLeave,
  onUnsavedKeyChange,
}: {
  keys: HarnessKeyRecord[];
  origin: string;
  onKeysChanged: () => void;
  /** Following the link leaves the page, and the key with it. */
  onLeave: () => void;
  /** Whether a key just made or reissued is held and not yet copied. */
  onUnsavedKeyChange: (unsaved: boolean) => void;
}) {
  const choice = useHarnessKeyChoice(NEW_KEY_CHOICE);
  const { unsavedKey } = choice;
  useEffect(() => {
    onUnsavedKeyChange(unsavedKey);
  }, [unsavedKey, onUnsavedKeyChange]);
  return (
    <div className="space-y-5">
      <HarnessKeyPicker keys={keys} choice={choice} onKeysChanged={onKeysChanged} />
      {choice.held ? (
        <section className="space-y-2" aria-labelledby="harness-key-connect" data-assist-surface="Admin › API keys › Harness key › Connect">
          <h3 id="harness-key-connect" className="text-sm font-semibold">
            Connect a harness
          </h3>
          <HarnessConnect origin={origin} held={choice.held} revealed={choice.revealed} onKeyCopied={choice.markHeldCopied} />
          <p className="text-xs text-muted-foreground">
            The same steps, and what a harness can do, are on the{" "}
            <Link to={MCP_PAGE_PATH} onClick={onLeave} className="underline underline-offset-2 hover:text-foreground">
              MCP page
            </Link>
            .
          </p>
        </section>
      ) : null}
    </div>
  );
}

/** A harness key: the MCP page's picker, then how to connect with the key it holds. */
export function HarnessKeyDialog({
  open,
  onOpen,
  onClose,
  onLeave,
  keys,
  origin,
  onKeysChanged,
  onUnsavedKeyChange,
}: {
  open: boolean;
  onOpen: () => void;
  /** Asks first when a key just made or reissued has not been copied. */
  onClose: () => void;
  onLeave: () => void;
  keys: HarnessKeyRecord[];
  origin: string;
  onKeysChanged: () => void;
  onUnsavedKeyChange: (unsaved: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpen() : onClose())}>
      <DialogContent scrolls className="max-h-[90vh] sm:max-w-xl" data-assist-surface="Admin › API keys › Harness key">
        <DialogHeader>
          <DialogTitle>Harness key</DialogTitle>
          <DialogDescription>Create a key for a coding harness, or take one you have. Then connect the harness with it.</DialogDescription>
        </DialogHeader>
        <HarnessKeyDialogBody
          keys={keys}
          origin={origin}
          onKeysChanged={onKeysChanged}
          onLeave={onLeave}
          onUnsavedKeyChange={onUnsavedKeyChange}
        />
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
