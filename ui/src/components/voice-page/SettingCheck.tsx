import { Loader2 } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";

/** An on or off setting at the end of its row, named by the row's title, with a finger's room around it. */
export function SettingCheck({
  labelledBy,
  checked,
  onChange,
  pending = false,
}: {
  labelledBy: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Being read or saved: it can't be pressed, and shows that it is working. */
  pending?: boolean;
}) {
  return (
    <label className="relative -my-3 -mr-3 flex size-11 cursor-pointer items-center justify-center">
      <Checkbox
        checked={checked}
        disabled={pending}
        aria-labelledby={labelledBy}
        onCheckedChange={(next) => onChange(next === true)}
        className={cn("h-5 w-5 rounded-md", pending && "invisible")}
      />
      {pending ? <Loader2 aria-hidden="true" className="absolute h-5 w-5 animate-spin text-muted-foreground" /> : null}
    </label>
  );
}
