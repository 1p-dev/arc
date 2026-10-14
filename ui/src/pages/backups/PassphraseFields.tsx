/* eslint-disable react-refresh/only-export-components */
import { useId } from "react";
import { MAX_BACKUP_PASSPHRASE_LENGTH, MIN_BACKUP_PASSPHRASE_LENGTH } from "@/gateway/backupApi";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export interface PassphraseDraft {
  passphrase: string;
  confirm: string;
}

export const EMPTY_PASSPHRASE: PassphraseDraft = { passphrase: "", confirm: "" };

export type PassphraseStrength = 0 | 1 | 2 | 3;

const STRENGTH_LABEL: Record<PassphraseStrength, string> = {
  0: "Too short",
  1: "Weak",
  2: "Good",
  3: "Strong",
};

/** A rough guide, not a guarantee: length counts most, then mixing kinds of character. */
export function passphraseStrength(passphrase: string): PassphraseStrength {
  if (passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) return 0;
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(passphrase)).length;
  const words = passphrase.trim().split(/\s+/).length;
  if (passphrase.length >= 20 || (passphrase.length >= 14 && (kinds >= 3 || words >= 4))) return 3;
  if (passphrase.length >= 12 || kinds >= 3) return 2;
  return 1;
}

/** What stops this passphrase being used, or null when it is fine. */
export function passphraseProblem(draft: PassphraseDraft): string | null {
  if (!draft.passphrase) return "Enter a passphrase.";
  if (draft.passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    return `Use at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`;
  }
  if (draft.passphrase.length > MAX_BACKUP_PASSPHRASE_LENGTH) {
    return `Use at most ${MAX_BACKUP_PASSPHRASE_LENGTH} characters.`;
  }
  if (draft.confirm !== draft.passphrase) return "The two passphrases don't match.";
  return null;
}

/**
 * Passphrase, confirmation, strength and the warning that matters: a lost
 * passphrase is a lost backup. Player One never keeps it.
 */
export function PassphraseFields({
  value,
  onChange,
  idPrefix,
}: {
  value: PassphraseDraft;
  onChange: (next: PassphraseDraft) => void;
  idPrefix?: string;
}) {
  const generated = useId();
  const base = idPrefix ?? generated;
  const strength = passphraseStrength(value.passphrase);
  const mismatch = value.confirm.length > 0 && value.confirm !== value.passphrase;
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <label htmlFor={`${base}-passphrase`} className="text-xs font-medium">Passphrase</label>
          <Input
            id={`${base}-passphrase`}
            type="password"
            autoComplete="new-password"
            value={value.passphrase}
            onChange={(event) => onChange({ ...value, passphrase: event.target.value })}
            aria-describedby={`${base}-strength ${base}-warning`}
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor={`${base}-confirm`} className="text-xs font-medium">Type it again</label>
          <Input
            id={`${base}-confirm`}
            type="password"
            autoComplete="new-password"
            value={value.confirm}
            onChange={(event) => onChange({ ...value, confirm: event.target.value })}
            aria-invalid={mismatch || undefined}
            aria-describedby={mismatch ? `${base}-mismatch` : undefined}
          />
          {mismatch ? (
            <p id={`${base}-mismatch`} className="text-xs text-destructive">The two passphrases don't match.</p>
          ) : null}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <div className="flex h-1.5 w-32 gap-1" aria-hidden="true">
          {[1, 2, 3].map((step) => (
            <span
              key={step}
              className={cn(
                "h-full flex-1 rounded-full bg-muted",
                strength >= step && (strength === 1 ? "bg-destructive" : strength === 2 ? "bg-[hsl(var(--status-warn))]" : "bg-[hsl(var(--status-done))]"),
              )}
            />
          ))}
        </div>
        <span id={`${base}-strength`} className="text-xs text-muted-foreground">
          {value.passphrase ? `Strength: ${STRENGTH_LABEL[strength]}` : `At least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters`}
        </span>
      </div>
      <p id={`${base}-warning`} className="text-xs font-medium text-foreground">
        If you lose this passphrase, the backup cannot be opened. Player One does not keep a copy.
      </p>
    </div>
  );
}
