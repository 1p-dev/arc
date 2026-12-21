import { useState } from "react";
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

export interface CreatePoolDialogProps {
  open: boolean;
  defaultName?: string;
  busy?: boolean;
  onOpenChange: (open: boolean) => void;
  onCreate: (name: string) => Promise<void> | void;
}

/**
 * Lightweight name-only dialog for creating a new account pool.
 * Once created, the pool opens on its own tab where accounts and settings live.
 */
export function CreatePoolDialog({
  open,
  defaultName = "Pool #2",
  busy = false,
  onOpenChange,
  onCreate,
}: CreatePoolDialogProps) {
  const [name, setName] = useState(defaultName);
  const [wasOpen, setWasOpen] = useState(open);

  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName(defaultName);
    }
  }

  const trimmed = name.trim();
  const canSubmit = trimmed.length > 0 && !busy;

  const submit = () => {
    if (!canSubmit) return;
    void onCreate(trimmed);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md" data-new-pool-dialog>
        <DialogHeader>
          <DialogTitle className="text-base">New account pool</DialogTitle>
          <DialogDescription className="text-xs">
            Give the pool a name. You can add accounts and adjust its settings on its tab right
            after.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2 py-2">
          <Label htmlFor="new-pool-name-input" className="block text-xs font-medium">
            Pool name
          </Label>
          <Input
            id="new-pool-name-input"
            value={name}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              }
            }}
            placeholder="e.g. Studio, Client work"
            className="h-9 text-sm"
            data-new-pool-name-input
          />
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onOpenChange(false)}
            className="h-8 text-xs [@media(pointer:coarse)]:min-h-11"
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canSubmit}
            onClick={submit}
            data-new-pool-submit
            className="h-8 text-xs [@media(pointer:coarse)]:min-h-11"
          >
            {busy ? "Creating…" : "Create pool"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
