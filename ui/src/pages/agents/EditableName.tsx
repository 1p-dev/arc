import { useEffect, useRef } from "react";
import { Loader2, Pencil } from "lucide-react";

/** The agent's name as the Info tab's heading, renamed in place. */
export function EditableName({
  name,
  editing,
  draft,
  saving,
  onDraftChange,
  onEdit,
  onSave,
  onCancel,
  centered,
  editable = true,
}: {
  name: string;
  editing: boolean;
  draft: string;
  saving: boolean;
  onDraftChange: (v: string) => void;
  onEdit: () => void;
  onSave: (name: string) => void;
  onCancel: () => void;
  centered?: boolean;
  editable?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      const t = setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 30);
      return () => clearTimeout(t);
    }
  }, [editing]);

  if (editable && editing) {
    return (
      <div className="flex items-center gap-1.5">
        <input
          ref={inputRef}
          type="text"
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onSave(draft);
            if (e.key === "Escape") onCancel();
          }}
          onBlur={() => onSave(draft)}
          disabled={saving}
          className="text-2xl font-bold text-foreground bg-transparent border-b-2 border-primary outline-none capitalize w-full min-w-0"
        />
        {saving && <Loader2 className="w-4 h-4 animate-spin text-muted-foreground shrink-0" />}
      </div>
    );
  }

  return (
    <div className={`flex items-center gap-2 group ${centered ? "justify-center" : ""}`}>
      <h1 className={`font-bold text-foreground capitalize truncate ${centered ? "text-lg" : "text-2xl"}`}>{name}</h1>
      {editable ? <button
        type="button"
        onClick={onEdit}
        className="text-muted-foreground/0 group-hover:text-muted-foreground/40 hover:!text-foreground transition-colors"
        title="Rename agent"
      >
        <Pencil className="w-3.5 h-3.5" />
      </button> : null}
    </div>
  );
}
