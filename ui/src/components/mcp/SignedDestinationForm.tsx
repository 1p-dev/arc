import { useId, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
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
import { SIGNED_ACTION_BUTTON_CLASS, SIGNED_DIALOG_CONTROL_CLASS } from "./signed-connection-classes";

/**
 * Add or edit one signed-request destination, and the MCP server bound to it,
 * in one form of two parts: the service, then its MCP server. It opens in the
 * Signed connections tab itself, not over it (Frank, 2026-11-15: "maybe it
 * doesnt need to be a modal"): Add opens it at the top of the list, Edit
 * opens the row in place. Seven fields on a tab of their own read better in
 * the page, which owns the scrolling, than in a dialog that had to scroll
 * inside itself on a phone. The runtime checks the id, origin and paths and
 * answers a readable refusal, which stays in the form so the operator can
 * correct it. Escape or Cancel closes it without a write.
 */

function Part({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="space-y-3">
      <legend className="text-sm font-semibold text-foreground">{title}</legend>
      {children}
    </fieldset>
  );
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function SignedDestinationForm({
  editing,
  profiles,
  onSave,
  onCancel,
}: {
  /** The destination being edited, or null to add one. */
  editing: SignedRequestDestination | null;
  profiles: string[];
  /** Writes the destination; throws with the runtime's words when it is refused. */
  onSave: (input: SignedRequestDestinationInput) => Promise<void>;
  onCancel: () => void;
}) {
  const ids = useId();
  const titleId = `${ids}-title`;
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

  const cancelOnEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || saving) return;
    // An open Select's list sits outside the form, so its Escape closes only the list.
    event.preventDefault();
    onCancel();
  };

  return (
    <form
      onSubmit={(event) => void submit(event)}
      onKeyDown={cancelOnEscape}
      className="space-y-5"
      aria-labelledby={titleId}
      data-signed-form={editing ? "edit" : "add"}
    >
      <div className="space-y-1">
        <h3 id={titleId} className="text-base font-semibold text-foreground">
          {editing ? `Edit ${editing.label}` : "Add a signed connection"}
        </h3>
        <p className="max-w-2xl text-sm text-muted-foreground">
          This installation signs its requests to the service with its own identity. Give the service this
          installation&rsquo;s key ID and public key first; both are on this tab, under the services.
        </p>
      </div>
      {editing ? null : (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Start from a service Player One knows:</span>
          <Button type="button" variant="outline" size="sm" className={SIGNED_ACTION_BUTTON_CLASS} onClick={fillMeme}>
            Meme
          </Button>
        </div>
      )}
      <Part title="The service">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id={`${ids}-id`} label="ID" hint={editing ? undefined : "Lowercase letters, digits and hyphens."}>
            <Input
              id={`${ids}-id`}
              value={id}
              onChange={(event) => setId(event.target.value)}
              readOnly={Boolean(editing)}
              autoFocus={!editing}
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
              autoFocus={Boolean(editing)}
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
        <Field id={`${ids}-profile`} label="Profile" hint="The signature format the service expects.">
          <Select value={profile} onValueChange={setProfile}>
            <SelectTrigger id={`${ids}-profile`} className={SIGNED_DIALOG_CONTROL_CLASS}>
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
      </Part>
      <Part title="Its MCP server">
        <Field
          id={`${ids}-mcp`}
          label="MCP server path"
          hint="Optional. The path of the service's MCP server on its origin. Every request to it is signed, and its tools reach every agent that is not sandboxed."
        >
          <Input
            id={`${ids}-mcp`}
            value={mcpPath}
            onChange={(event) => setMcpPath(event.target.value)}
            placeholder="/owner/mcp"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      </Part>
      <div className="flex items-start gap-3">
        {/* The wrapping label is the switch's press: 44px tall on a phone. */}
        <label className="-mt-2.5 flex h-11 shrink-0 cursor-pointer items-center sm:mt-0.5 sm:h-auto" data-signed-switch-target>
          <Switch id={`${ids}-enabled`} checked={enabled} onCheckedChange={setEnabled} />
        </label>
        <div className="space-y-0.5">
          <Label htmlFor={`${ids}-enabled`} className="cursor-pointer text-sm font-medium">
            Enabled
          </Label>
          <p className="text-xs text-muted-foreground">Off stops signing for it at once, and keeps its settings.</p>
        </div>
      </div>
      {error ? (
        <Notice tone="danger" accent compact role="alert">
          <NoticeText>{error}</NoticeText>
        </Notice>
      ) : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" size="sm" className={SIGNED_ACTION_BUTTON_CLASS} onClick={onCancel} disabled={saving}>
          Cancel
        </Button>
        <Button type="submit" size="sm" className={SIGNED_ACTION_BUTTON_CLASS} disabled={!ready || saving}>
          {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
          Save
        </Button>
      </div>
    </form>
  );
}
