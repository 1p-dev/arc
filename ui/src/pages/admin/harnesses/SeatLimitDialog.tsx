import { useEffect, useState } from "react";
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

export const SEAT_LIMIT_MIN = 1;
export const SEAT_LIMIT_MAX = 1000;

/**
 * Operator modal to set or clear a machine's optional seat ceiling (`machines.seatLimit.set`).
 * None by default: leaving blank or clicking Remove limit clears the ceiling back to `null`.
 */
export function SeatLimitDialog({
  open,
  machineName,
  currentLimit,
  saving,
  onOpenChange,
  onSave,
}: {
  open: boolean;
  machineName: string;
  currentLimit: number | null;
  saving: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (limit: number | null) => Promise<void>;
}) {
  const [raw, setRaw] = useState(currentLimit !== null ? String(currentLimit) : "");
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setRaw(currentLimit !== null ? String(currentLimit) : "");
      setValidationError(null);
    }
  }, [open, currentLimit, machineName]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = raw.trim();
    if (trimmed === "") {
      await onSave(null);
      return;
    }
    if (!/^\d+$/.test(trimmed)) {
      setValidationError(`Enter a whole number between ${SEAT_LIMIT_MIN} and ${SEAT_LIMIT_MAX}, or leave blank for None.`);
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < SEAT_LIMIT_MIN || parsed > SEAT_LIMIT_MAX) {
      setValidationError(`Enter a whole number between ${SEAT_LIMIT_MIN} and ${SEAT_LIMIT_MAX}.`);
      return;
    }
    setValidationError(null);
    await onSave(parsed);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent data-seat-limit-dialog>
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Optional seat limit — {machineName}</DialogTitle>
            <DialogDescription>
              Set an optional ceiling for concurrent coding sessions on {machineName}. None by default — without a
              limit, agents judge room on their own.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-2">
            <Label htmlFor="machine-seat-limit-input">Limit (optional)</Label>
            <Input
              id="machine-seat-limit-input"
              type="number"
              inputMode="numeric"
              min={SEAT_LIMIT_MIN}
              max={SEAT_LIMIT_MAX}
              placeholder="None"
              value={raw}
              disabled={saving}
              onChange={(e) => {
                setRaw(e.target.value);
                if (validationError) setValidationError(null);
              }}
            />
            {validationError ? (
              <p role="alert" className="text-xs text-destructive">
                {validationError}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                Leave empty or click Remove limit to clear the ceiling back to None.
              </p>
            )}
          </div>

          <DialogFooter className="gap-2 sm:justify-between">
            <div>
              {currentLimit !== null ? (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => void onSave(null)}
                  className="text-muted-foreground hover:text-foreground"
                >
                  Remove limit
                </Button>
              ) : null}
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {saving ? "Saving…" : "Save limit"}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
