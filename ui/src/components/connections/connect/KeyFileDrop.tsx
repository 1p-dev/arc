import { useRef, useState } from "react";
import { FileCheck2, Upload } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { type ConnectionField, type FieldValues } from "../connection-model";

/** A first look at a key file, to say plainly when it is the wrong kind before it is saved. */
function keyFileProblem(content: string): string | null {
  const trimmed = content.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.installed && !parsed.web) {
      return "This key is for a desktop app. Create it again with Web application as the type.";
    }
  } catch {
    return "This file is not the whole key. Download it again and add it as it is.";
  }
  return null;
}

/** The downloaded key file: dropped, chosen, or pasted. It goes to the vault, never into the page's own state for long. */
export function KeyFileDrop({
  field,
  value,
  onChange,
}: {
  field: ConnectionField;
  value: FieldValues[string] | undefined;
  onChange: (value: FieldValues[string]) => void;
}) {
  const [fileName, setFileName] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [paste, setPaste] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const content = typeof value === "string" ? value : "";
  const problem = content ? keyFileProblem(content) : null;
  const take = (file: File | undefined) => {
    if (!file) return;
    void file.text().then((text) => {
      setFileName(file.name);
      onChange(text);
    });
  };
  const managers = { autoComplete: "off", "data-1p-ignore": true, "data-lpignore": true };

  if (paste) {
    return (
      <div className="space-y-1.5">
        <Label htmlFor={`connection-field-${field.id}`} className="text-xs">{field.label}</Label>
        <Textarea
          id={`connection-field-${field.id}`}
          rows={5}
          value={content}
          spellCheck={false}
          placeholder={field.placeholder ?? "Paste all of the file here"}
          className="font-mono text-xs"
          onChange={(event) => onChange(event.target.value)}
          {...managers}
        />
        {problem && <p className="text-xs text-destructive">{problem}</p>}
        <button type="button" className="text-xs font-medium text-[var(--brand)] hover:underline" onClick={() => setPaste(false)}>
          Choose the file instead
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
      <div
        role="button"
        tabIndex={0}
        aria-label={`Choose a file for ${field.label}`}
        onClick={() => input.current?.click()}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            input.current?.click();
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(event) => {
          event.preventDefault();
          setOver(false);
          take(event.dataTransfer.files?.[0]);
        }}
        className={cn(
          "flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed px-4 py-6 text-center transition-colors",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
          over ? "border-[var(--brand)] bg-[color-mix(in_srgb,var(--brand)_6%,transparent)]" : "hover:bg-muted/50",
          content && !problem && "border-solid border-[var(--brand)]",
        )}
      >
        {content && !problem ? (
          <>
            <FileCheck2 className="h-6 w-6 text-[var(--brand)]" aria-hidden="true" />
            <span className="text-sm font-medium">{fileName ?? "Key added"}</span>
            <span className="text-xs text-muted-foreground">Ready. Click to choose a different file.</span>
          </>
        ) : (
          <>
            <Upload className="h-6 w-6 text-muted-foreground" aria-hidden="true" />
            <span className="text-sm font-medium">Drop the downloaded file here</span>
            <span className="text-xs text-muted-foreground">or click to choose it</span>
          </>
        )}
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(event) => take(event.target.files?.[0])}
        />
      </div>
      {problem && <p className="text-xs text-destructive">{problem}</p>}
      <p className="text-xs text-muted-foreground">
        It goes straight to the encrypted vault; no agent sees it.{" "}
        <button type="button" className="font-medium text-[var(--brand)] hover:underline" onClick={() => setPaste(true)}>
          Paste it instead
        </button>
      </p>
    </div>
  );
}
