import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  boundMcpPath,
  MEME_DESTINATION_PRESET,
  parsePathPrefixes,
  type SignedRequestDestination,
  type SignedRequestDestinationInput,
} from "@/lib/signed-requests";

/**
 * Add or edit one signed-request destination, and the MCP server bound to it,
 * in one form. The runtime checks the id, origin and paths and answers a
 * readable refusal, which stays in the dialog so the operator can correct it.
 */

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

function DestinationForm({
  editing,
  profiles,
  onSave,
  onCancel,
}: {
  editing: SignedRequestDestination | null;
  profiles: string[];
  onSave: (input: SignedRequestDestinationInput) => Promise<void>;
  onCancel: () => void;
}) {
  const ids = useId();
  const boundPath = editing ? boundMcpPath(editing) : "";
  const [id, setId] = useState(editing?.id ?? "");
  const [label, setLabel] = useState(editing?.label ?? "");
  const [origin, setOrigin] = useState(editing?.origin ?? "");
  const [paths, setPaths] = useState(editing?.pathPrefixes.join("\n") ?? "");
  const [profile, setProfile] = useState(editing?.profile ?? profiles[0] ?? "");
  const [enabled, setEnabled] = useState(editing?.enabled ?? true);
  const [mcpPath, setMcpPath] = useState(boundPath);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const prefixes = parsePathPrefixes(paths);
  const ready = id.trim() && label.trim() && origin.trim() && prefixes.length > 0 && profile;

  const fillMeme = () => {
    const preset = MEME_DESTINATION_PRESET;
    setId(preset.id);
    setLabel(preset.label);
    setOrigin(preset.origin);
    setPaths(preset.pathPrefixes.join("\n"));
    setProfile(preset.profile);
    setEnabled(preset.enabled);
    setMcpPath(preset.mcpPath);
    setError(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || saving) return;
    const path = mcpPath.trim();
    // A path typed is always sent, so the server follows a changed origin; a
    // path cleared removes the bound server; nothing either side leaves it be.
    const mcp = path ? { mcpPath: path } : boundPath ? { mcpPath: null } : {};
    setSaving(true);
    setError(null);
    try {
      await onSave({
        id: id.trim(),
        label: label.trim(),
        origin: origin.trim(),
        pathPrefixes: prefixes,
        profile,
        enabled,
        ...mcp,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  return (
    <form
      onSubmit={(event) => void submit(event)}
      className="space-y-4"
      aria-label={editing ? `Edit ${editing.label}` : "Add a signed connection"}
    >
      {editing ? null : (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Fill in for</span>
          <Button type="button" variant="outline" size="sm" className="h-8 text-xs" onClick={fillMeme}>
            Meme
          </Button>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id={`${ids}-id`} label="ID" hint={editing ? undefined : "Lowercase letters, digits and hyphens."}>
          <Input
            id={`${ids}-id`}
            value={id}
            onChange={(event) => setId(event.target.value)}
            readOnly={Boolean(editing)}
            placeholder="meme"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <Field id={`${ids}-label`} label="Name">
          <Input
            id={`${ids}-label`}
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            placeholder="Meme"
            autoComplete="off"
          />
        </Field>
      </div>
      <Field id={`${ids}-origin`} label="Origin" hint="The service's https address, with no path.">
        <Input
          id={`${ids}-origin`}
          value={origin}
          onChange={(event) => setOrigin(event.target.value)}
          placeholder="https://us.meme.1p.dev"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
        />
      </Field>
      <Field
        id={`${ids}-paths`}
        label="Allowed paths"
        hint="Only requests under these paths are signed. One per line, or separated by commas."
      >
        <Textarea
          id={`${ids}-paths`}
          value={paths}
          onChange={(event) => setPaths(event.target.value)}
          placeholder={"/owner/\n/v1/"}
          rows={2}
          spellCheck={false}
          className="font-mono text-xs"
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id={`${ids}-profile`} label="Profile">
          <Select value={profile} onValueChange={setProfile}>
            <SelectTrigger id={`${ids}-profile`}>
              <SelectValue placeholder="Choose a profile" />
            </SelectTrigger>
            <SelectContent>
              {profiles.map((option) => (
                <SelectItem key={option} value={option}>
                  {option}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field id={`${ids}-mcp`} label="MCP server path" hint="Optional. Its server on this origin, signed on every request.">
          <Input
            id={`${ids}-mcp`}
            value={mcpPath}
            onChange={(event) => setMcpPath(event.target.value)}
            placeholder="/owner/mcp"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      </div>
      <div className="flex items-center gap-2">
        <Switch id={`${ids}-enabled`} checked={enabled} onCheckedChange={setEnabled} />
        <Label htmlFor={`${ids}-enabled`} className="cursor-pointer text-sm font-normal">
          Enabled
        </Label>
      </div>
      {error ? (
        <Notice tone="danger" accent compact role="alert">
          <NoticeText>{error}</NoticeText>
        </Notice>
      ) : null}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" disabled={!ready || saving}>
          {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}

export function SignedDestinationDialog({
  open,
  editing,
  profiles,
  onOpenChange,
  onSave,
}: {
  open: boolean;
  /** The destination being edited, or null to add one. */
  editing: SignedRequestDestination | null;
  profiles: string[];
  onOpenChange: (open: boolean) => void;
  /** Writes the destination; throws with the runtime's words when it is refused. */
  onSave: (input: SignedRequestDestinationInput) => Promise<void>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" data-assist-surface="Admin › MCP › Signed connection">
        <DialogHeader>
          <DialogTitle>{editing ? `Edit ${editing.label}` : "Add a signed connection"}</DialogTitle>
          <DialogDescription>
            This installation signs requests to it with its own identity. Give the service this installation&rsquo;s key id
            and public key first.
          </DialogDescription>
        </DialogHeader>
        {/* Mounted afresh on each open, so the form starts from what it edits. */}
        {open ? (
          <DestinationForm editing={editing} profiles={profiles} onSave={onSave} onCancel={() => onOpenChange(false)} />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
