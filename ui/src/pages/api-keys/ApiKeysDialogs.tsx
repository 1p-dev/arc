import { useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { Copy, Loader2 } from "lucide-react";
import { toast } from "sonner";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { COMPLETIONS_OWNER_WARNING, MCP_OWNER_LABEL } from "@/lib/apiKeyScopes";
import { copyText } from "@/lib/copy-text";
import { MCP_PAGE_PATH } from "@/lib/harnessConnect";
import { NEW_KEY_CHOICE, useHarnessKeyChoice, type HarnessKeyRecord } from "@/lib/harnessKeys";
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

function CreateKeyForm({
  onCancel,
  onCreate,
}: {
  onCancel: () => void;
  onCreate: (name: string, expiresAt: number | null, owner: boolean) => Promise<void>;
}) {
  const ownerId = useId();
  const [keyName, setKeyName] = useState("");
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>("never");
  const [customExpiry, setCustomExpiry] = useState("");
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
      await onCreate(name, expiresAt, owner);
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      <div className="space-y-4">
        <label className="block space-y-1.5 text-sm">
          <span className="font-medium">Name</span>
          <Input
            value={keyName}
            onChange={(event) => setKeyName(event.target.value)}
            autoComplete="off"
            placeholder="e.g. My CLI tool"
          />
          <span className="block text-xs text-muted-foreground">So you recognise the key later: the app or device that uses it.</span>
        </label>

        <label className="block space-y-1.5 text-sm">
          <span className="font-medium">Expires</span>
          <Select value={expiryPreset} onValueChange={(value) => setExpiryPreset(value as ExpiryPreset)}>
            <SelectTrigger>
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
          <span className="block text-xs text-muted-foreground">The shortest that works is safest.</span>
        </label>

        {expiryPreset === "custom" && (
          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">Expiry date and time</span>
            <Input type="datetime-local" value={customExpiry} onChange={(event) => setCustomExpiry(event.target.value)} />
          </label>
        )}

        <div className="space-y-1.5 text-sm">
          <span className="font-medium">Access</span>
          <div>
            <Badge variant="secondary" className="font-normal">
              Calls models
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">It can call the LLM endpoints and list their models. Nothing else.</p>
        </div>

        <div className="space-y-2 rounded-md border border-border p-3 text-sm">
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
      </div>

      <DialogFooter>
        <Button variant="outline" onClick={onCancel} disabled={creating}>
          Cancel
        </Button>
        <Button onClick={() => void create()} disabled={creating || !keyName.trim()}>
          {creating && <Loader2 className="animate-spin" />}
          Create key
        </Button>
      </DialogFooter>
    </>
  );
}

export function CreateKeyDialog({
  open,
  onOpenChange,
  onCreate,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Makes the key; the page closes this dialog and shows the key once it has one. */
  onCreate: (name: string, expiresAt: number | null, owner: boolean) => Promise<void>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-assist-surface="Admin › API keys › Create">
        <DialogHeader>
          <DialogTitle>New API key</DialogTitle>
          <DialogDescription>A key an app or script uses to call your models through the LLM endpoints.</DialogDescription>
        </DialogHeader>
        <CreateKeyForm onCancel={() => onOpenChange(false)} onCreate={onCreate} />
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

/** Settings for a live plain LLM-endpoint key: the operator's opt-in owner switch. */
export function KeySettingsDialog({
  target,
  saving,
  onClose,
  onSetOwner,
}: {
  target: ApiKeyRecord | null;
  saving: boolean;
  onClose: () => void;
  onSetOwner: (id: string, owner: boolean) => Promise<void>;
}) {
  const ownerId = useId();
  const owner = target ? hasCompletionsOwner(target) : false;
  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md" data-assist-surface="Admin › API keys › Settings">
        <DialogHeader>
          <DialogTitle>Key settings{target ? `: ${target.name}` : ""}</DialogTitle>
          <DialogDescription>Control whether calls made with this key count as yours.</DialogDescription>
        </DialogHeader>

        <div className="space-y-2 rounded-md border border-border p-3 text-sm">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={ownerId} className="font-medium">
              {MCP_OWNER_LABEL}
            </label>
            <Switch
              id={ownerId}
              checked={owner}
              disabled={saving || target === null}
              aria-describedby={`${ownerId}-warning`}
              onCheckedChange={(checked) => {
                if (target) void onSetOwner(target.id, checked);
              }}
            />
          </div>
          <p
            id={`${ownerId}-warning`}
            className={`text-xs ${owner ? "text-[hsl(var(--tone-warning-fg))]" : "text-muted-foreground"}`}
          >
            {COMPLETIONS_OWNER_WARNING}
          </p>
        </div>

        <DialogFooter>
          <Button onClick={onClose} disabled={saving}>
            Done
          </Button>
        </DialogFooter>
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
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl" data-assist-surface="Admin › API keys › Harness key">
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
