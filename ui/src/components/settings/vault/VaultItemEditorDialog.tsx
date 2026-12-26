import { useEffect, useState, type CSSProperties } from "react";
import { Eye, EyeOff, Loader2 } from "lucide-react";
import { toast } from "sonner";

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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  VAULT_ITEM_KINDS,
  type VaultApi,
  type VaultItem,
  type VaultItemKind,
  type VaultItemMetadata,
} from "@/gateway/vaultApi";
import { VAULT_KIND_LABELS, vaultErrorMessage } from "./vault-ui";

function splitList(value: string): string[] {
  return [...new Set(value.split(",").map((entry) => entry.trim()).filter(Boolean))];
}
function metadataForForm(input: {
  kind: VaultItemKind;
  title: string;
  description: string;
  tags: string;
  aliases: string;
  existing?: VaultItemMetadata;
}): VaultItemMetadata {
  return {
    kind: input.kind,
    title: input.title.trim(),
    description: input.description.trim() || undefined,
    tags: splitList(input.tags),
    aliases: splitList(input.aliases),
    exposure: input.existing?.exposure,
    provenance: input.existing?.provenance,
  };
}

export type ItemEditorMode = "create" | "edit" | "rotate";

export function VaultItemEditorDialog({
  api,
  mode,
  item,
  open,
  onOpenChange,
  onSaved,
}: {
  api: VaultApi;
  mode: ItemEditorMode;
  item?: VaultItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const [kind, setKind] = useState<VaultItemKind>(item?.metadata.kind ?? "api-key");
  const [title, setTitle] = useState(item?.metadata.title ?? "");
  const [description, setDescription] = useState(item?.metadata.description ?? "");
  const [tags, setTags] = useState(item?.metadata.tags.join(", ") ?? "");
  const [aliases, setAliases] = useState(item?.metadata.aliases.join(", ") ?? "");
  const [material, setMaterial] = useState("");
  const [showMaterial, setShowMaterial] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setKind(item?.metadata.kind ?? "api-key");
    setTitle(item?.metadata.title ?? "");
    setDescription(item?.metadata.description ?? "");
    setTags(item?.metadata.tags.join(", ") ?? "");
    setAliases(item?.metadata.aliases.join(", ") ?? "");
    setMaterial("");
    setShowMaterial(false);
  }, [item, open]);

  const requiresMaterial = mode !== "edit";
  const actionLabel = mode === "create" ? "Add item" : mode === "rotate" ? "Save new value" : "Save changes";
  const isConnectedAccount =
    kind === "oauth-bundle" || splitList(tags).some((tag) => tag.toLowerCase() === "oauth-client");

  async function submit() {
    const metadata = metadataForForm({
      kind,
      title,
      description,
      tags,
      aliases,
      existing: item?.metadata,
    });
    if (!metadata.title || (requiresMaterial && !material)) return;
    setSaving(true);
    try {
      if (mode === "create") await api.create(metadata, material);
      else if (mode === "rotate" && item) await api.replace(item.ref, metadata, material);
      else if (item) await api.update(item.ref, metadata);
      setMaterial("");
      onOpenChange(false);
      await onSaved();
      toast.success(mode === "create" ? "Secure item added" : mode === "rotate" ? "Stored value replaced" : "Details updated");
    } catch (error) {
      toast.error(`Couldn't save the item: ${vaultErrorMessage(error)}`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {mode === "create" ? "Add secure item" : mode === "rotate" ? "Replace the stored value" : "Edit details"}
          </DialogTitle>
          <DialogDescription>
            {mode === "edit"
              ? "Change the name, description, tags or aliases. The stored value is never loaded into this page."
              : "The value is sent over your authenticated connection, encrypted at rest and never shown again."}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1.5 text-sm">
              <span className="font-medium">Type</span>
              <Select value={kind} onValueChange={(value) => setKind(value as VaultItemKind)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {VAULT_ITEM_KINDS.map((value) => (
                    <SelectItem key={value} value={value}>{VAULT_KIND_LABELS[value]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <label className="space-y-1.5 text-sm">
              <span className="font-medium">Name</span>
              <Input value={title} onChange={(event) => setTitle(event.target.value)} autoComplete="off" placeholder="OpenAI production key" />
            </label>
          </div>

          {mode === "create" && isConnectedAccount && (
            <p className="text-xs text-muted-foreground">
              No agent or flow can use this item until you share it.
            </p>
          )}

          <label className="block space-y-1.5 text-sm">
            <span className="font-medium">Description</span>
            <Textarea value={description} onChange={(event) => setDescription(event.target.value)} placeholder="What this unlocks and when agents should use it" />
          </label>

          <div className="grid gap-4 sm:grid-cols-2">
            <label className="space-y-1.5 text-sm">
              <span className="font-medium">Tags</span>
              <Input value={tags} onChange={(event) => setTags(event.target.value)} autoComplete="off" placeholder="openai, production, billing" />
              <span className="block text-xs text-muted-foreground">Comma-separated.</span>
            </label>
            <label className="space-y-1.5 text-sm">
              <span className="font-medium">Aliases</span>
              <Input value={aliases} onChange={(event) => setAliases(event.target.value)} autoComplete="off" placeholder="OPENAI_API_KEY, primary GPT key" />
              <span className="block text-xs text-muted-foreground">Other names agents might look for.</span>
            </label>
          </div>

          {requiresMaterial && (
            <label className="block space-y-1.5 text-sm">
              <span className="flex items-center justify-between gap-2 font-medium">
                <span>Value</span>
                <button
                  type="button"
                  aria-pressed={showMaterial}
                  className="inline-flex items-center gap-1 rounded-md px-1 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-11"
                  onClick={() => setShowMaterial((value) => !value)}
                >
                  {showMaterial ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  {showMaterial ? "Hide" : "Show"}
                </button>
              </span>
              <Textarea
                value={material}
                onChange={(event) => setMaterial(event.target.value)}
                autoComplete="new-password"
                spellCheck={false}
                className="min-h-28 font-mono"
                style={{ WebkitTextSecurity: showMaterial ? "none" : "disc" } as CSSProperties}
                placeholder="Paste the key, private key, bundle or secure note"
              />
              <span className="block text-xs text-muted-foreground">This page does not keep or show the value after saving.</span>
            </label>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="button" onClick={() => void submit()} disabled={saving || !title.trim() || (requiresMaterial && !material)}>
            {saving && <Loader2 className="animate-spin" />}
            {actionLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
