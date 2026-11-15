import { useMemo } from "react";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AUTOMATIC_CALL_LANGUAGE, callLanguageChoice, callLanguageName, callLanguageOptions } from "@/lib/call-language";
import { cn } from "@/lib/utils";

// Radix gives an item no empty value, so Automatic has a word of its own here; it is never stored.
const AUTOMATIC_ITEM = "automatic";

/**
 * The call's language as a choice of languages, Automatic first (`call-language.ts`): the one control for it, in
 * Chat settings › All chats › Voice and the Voice Harness's call profile. A stored value that is not a language tag
 * shows as Automatic and stays stored until a choice is made; choosing a language writes its tag, Automatic writes
 * none. Typing a letter with the list open moves to the languages that start with it.
 */
export function CallLanguagePicker({
  value,
  onChange,
  id,
  labelledBy,
  className,
}: {
  value: string;
  onChange: (language: string) => void;
  id?: string;
  labelledBy?: string;
  className?: string;
}) {
  const chosen = callLanguageChoice(value);
  const options = useMemo(() => callLanguageOptions(chosen), [chosen]);
  // Stored exactly as shown, the choice is the Select's value. Otherwise (free text shown as Automatic, "EN" shown as
  // English) the Select holds none and shows the choice in its place, so picking that same choice still writes it.
  const exact = (value ?? "") === chosen;
  return (
    <Select
      value={exact ? chosen || AUTOMATIC_ITEM : ""}
      onValueChange={(next) => onChange(next === AUTOMATIC_ITEM ? AUTOMATIC_CALL_LANGUAGE : next)}
    >
      <SelectTrigger id={id} aria-labelledby={labelledBy} data-call-language-picker className={cn("h-8 w-52 text-xs", className)}>
        <SelectValue placeholder={chosen ? callLanguageName(chosen) : "Automatic"} />
      </SelectTrigger>
      <SelectContent className="max-h-80">
        <SelectItem value={AUTOMATIC_ITEM} className="text-xs">
          Automatic
        </SelectItem>
        <SelectSeparator />
        {options.map((option) => (
          <SelectItem key={option.tag} value={option.tag} className="text-xs">
            {option.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
