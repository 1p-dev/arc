// Phone PIN section on Admin > Communications > Phone lines.
// Manages the install-wide spoken phone PIN via phoneLines.pin.status/set/clear
// (operator-only; stored in the Vault with no agent grants). Three states:
// unset (with warning banner when operator numbers exist), set, and locked
// (showing when the 1-hour lockout clears).

import { useId, useState, type FormEvent } from "react";
import { AlertCircle, CheckCircle2, KeyRound, Lock, ShieldAlert, Trash2 } from "lucide-react";
import { SectionHeader } from "@/components/SectionHeader";
import { COMMS_ACTION_BUTTON_CLASS } from "@/components/communications/communications-classes";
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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice, NoticeEnd, NoticeText } from "@/components/ui/notice";
import { formatPhoneCallTime, formatPinClock, type PhonePinStatus } from "@/lib/phone-lines";

export const PHONE_PIN_RULES_TEXT =
  "6 to 8 digits. Cannot be all one digit, a straight run like 123456, or 6 digits from one of your operator numbers.";
export const PHONE_PIN_UNSET_BANNER =
  "Calls from your numbers won't use owner tools until you set a phone PIN.";

export function PhonePinSection({
  status,
  error,
  saving,
  clearing,
  now,
  onSave,
  onClear,
  onRetry,
}: {
  status: PhonePinStatus | null;
  error: string | null;
  saving: boolean;
  clearing: boolean;
  now: Date;
  onSave: (pin: string, confirmPin: string) => Promise<string | null>;
  onClear: () => Promise<void>;
  onRetry: () => void;
}) {
  const pinInputId = useId();
  const confirmInputId = useId();
  const [editing, setEditing] = useState(false);
  const [pin, setPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const lockedUntil =
    status?.lockedUntil !== undefined && status.lockedUntil > now.getTime() ? status.lockedUntil : undefined;
  const showForm = editing || (status !== null && !status.set);

  const resetForm = () => {
    setPin("");
    setConfirmPin("");
    setFormError(null);
    setEditing(false);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const cleanedPin = pin.trim();
    const cleanedConfirm = confirmPin.trim();
    if (!/^\d{6,8}$/.test(cleanedPin)) {
      setFormError("PIN must be 6 to 8 digits (numbers only).");
      return;
    }
    if (cleanedPin !== cleanedConfirm) {
      setFormError("The two PIN entries do not match.");
      return;
    }
    setFormError(null);
    const err = await onSave(cleanedPin, cleanedConfirm);
    if (err) {
      setFormError(err);
      return;
    }
    resetForm();
  };

  return (
    <section aria-labelledby="phone-pin-heading" className="space-y-4" data-phone-pin-section>
      <SectionHeader
        headingId="phone-pin-heading"
        title="Phone PIN"
        testId="phone-pin-header"
        description="Required on calls from your numbers and outbound calls before owner tools run or a call joins your main chat. Kept in the Vault; no agent can set, read or hear it."
      />

      {error && status === null ? (
        <Notice role="alert" tone="warning" accent>
          <AlertCircle aria-hidden="true" />
          <NoticeText>Couldn&rsquo;t load phone PIN status: {error}</NoticeText>
          <NoticeEnd>
            <Button type="button" variant="outline" size="sm" className={COMMS_ACTION_BUTTON_CLASS} onClick={onRetry}>
              Try again
            </Button>
          </NoticeEnd>
        </Notice>
      ) : null}

      {status && !status.set && status.hasOperatorNumbers ? (
        <Notice role="status" tone="warning" accent data-phone-pin-unset-banner>
          <ShieldAlert aria-hidden="true" />
          <NoticeText>{PHONE_PIN_UNSET_BANNER}</NoticeText>
        </Notice>
      ) : null}

      {lockedUntil !== undefined ? (
        <Notice role="alert" tone="warning" accent data-phone-pin-locked-banner>
          <Lock aria-hidden="true" />
          <NoticeText>
            PIN checks are locked until {formatPinClock(lockedUntil)} after too many wrong tries.
          </NoticeText>
        </Notice>
      ) : null}

      {status ? (
        <div className="rounded-xl border border-border/70 bg-card/60 p-4 space-y-4">
          {status.set && !editing ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 text-sm">
                <CheckCircle2 aria-hidden="true" className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <div>
                  <div className="font-medium">Phone PIN is set</div>
                  {status.updatedAt ? (
                    <div className="text-xs text-muted-foreground">
                      Updated {formatPhoneCallTime(status.updatedAt, now)}
                    </div>
                  ) : null}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={COMMS_ACTION_BUTTON_CLASS}
                  onClick={() => {
                    setFormError(null);
                    setEditing(true);
                  }}
                >
                  <KeyRound aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />
                  Change PIN
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={COMMS_ACTION_BUTTON_CLASS}
                  disabled={clearing}
                  onClick={() => setConfirmRemove(true)}
                >
                  <Trash2 aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />
                  Remove PIN
                </Button>
              </div>
            </div>
          ) : null}

          {showForm ? (
            <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3" data-phone-pin-form>
              <p className="text-xs text-muted-foreground">{PHONE_PIN_RULES_TEXT}</p>
              <div className="grid gap-3 sm:grid-cols-2 max-w-md">
                <div className="space-y-1.5">
                  <Label htmlFor={pinInputId}>{status.set ? "New PIN" : "PIN"}</Label>
                  <Input
                    id={pinInputId}
                    type="password"
                    inputMode="numeric"
                    autoComplete="new-password"
                    maxLength={8}
                    placeholder="6 to 8 digits"
                    value={pin}
                    onChange={(event) => setPin(event.target.value)}
                    disabled={saving}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={confirmInputId}>Confirm PIN</Label>
                  <Input
                    id={confirmInputId}
                    type="password"
                    inputMode="numeric"
                    autoComplete="new-password"
                    maxLength={8}
                    placeholder="Re-enter PIN"
                    value={confirmPin}
                    onChange={(event) => setConfirmPin(event.target.value)}
                    disabled={saving}
                  />
                </div>
              </div>
              {formError ? (
                <p role="alert" className="text-xs text-destructive">
                  {formError}
                </p>
              ) : null}
              <div className="flex items-center gap-2">
                <Button type="submit" size="sm" disabled={saving}>
                  {saving ? "Saving…" : status.set ? "Update PIN" : "Set PIN"}
                </Button>
                {status.set ? (
                  <Button type="button" variant="outline" size="sm" onClick={resetForm} disabled={saving}>
                    Cancel
                  </Button>
                ) : null}
              </div>
            </form>
          ) : null}
        </div>
      ) : null}

      <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove phone PIN?</AlertDialogTitle>
            <AlertDialogDescription>
              Calls from your numbers and outbound calls will not be able to use owner tools or join your main chat
              until you set a new phone PIN.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                setConfirmRemove(false);
                void onClear();
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Remove PIN
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
