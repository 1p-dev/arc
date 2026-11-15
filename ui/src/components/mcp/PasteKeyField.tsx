import { useId, useState } from "react";
import { Input } from "@/components/ui/input";
import { pastedKeyMatches, type HarnessKeyRecord } from "@/lib/harnessKeys";

/**
 * The field that takes the secret of a key that already exists, wherever the
 * page needs it (the picker on Access, and Harnesses when the chosen key has no
 * secret on this page). A value that starts with the key's stored prefix and is
 * long enough to be the whole key is handed over at once and the field clears;
 * anything else is held back with a line saying what is wrong, so a mistyped
 * or wrong key never reaches every prompt on the page.
 */
export function PasteKeyField({
  record,
  onPasted,
}: {
  record: Pick<HarnessKeyRecord, "keyPrefix">;
  onPasted: (token: string) => void;
}) {
  const ids = useId();
  const [pasted, setPasted] = useState("");
  const wrong = pasted.length >= record.keyPrefix.length && !pasted.startsWith(record.keyPrefix);
  return (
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
  );
}
