import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Pencil, StickyNote, X } from "lucide-react";
import type { FlowStep } from "@flowdown/types.js";
import { highlight } from "./highlight";

// ---------------------------------------------------------------------------
// FlowDetailPanel (v2)
// ---------------------------------------------------------------------------
//
// The side panel that opens when a card is selected. Shows the STEP that
// owns the clicked card, its metadata (hint, notes, skills), and an
// editor (textarea) for the whole step body. Clicking ANY card in a step
// opens the same panel -- the edit unit is the step body, not individual
// cards, because Flowdown files are just markdown and the cleanest round-
// trip is whole-step splice + upload.
//
// Unlike the old version, we no longer render the step's block tree here
// because the graph canvas already renders every block as its own card.
// This panel is thinner: step name, metadata, and the editor.

interface FlowDetailPanelProps {
  /** The full step the selected card belongs to. Null when nothing is
   *  selected (the panel still mounts to reserve its column but renders
   *  an empty state). */
  step: FlowStep | null;
  onClose: () => void;
  onSaveStepBody?: (stepName: string, newBody: string) => Promise<void>;
}

function FlowDetailPanelImpl({ step, onClose, onSaveStepBody }: FlowDetailPanelProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setEditing(false);
    setDraft("");
    setSaveError(null);
  }, [step?.name]);

  useEffect(() => {
    if (editing && textareaRef.current) {
      textareaRef.current.focus();
      const len = textareaRef.current.value.length;
      textareaRef.current.setSelectionRange(len, len);
    }
  }, [editing]);

  const beginEdit = useCallback(() => {
    if (!step) return;
    setDraft(step.body ?? "");
    setSaveError(null);
    setEditing(true);
  }, [step]);

  const cancelEdit = useCallback(() => {
    setEditing(false);
    setDraft("");
    setSaveError(null);
  }, []);

  const saveEdit = useCallback(async () => {
    if (!step || !onSaveStepBody) return;
    setSaving(true);
    setSaveError(null);
    try {
      await onSaveStepBody(step.name, draft);
      setEditing(false);
      setDraft("");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [step, draft, onSaveStepBody]);

  const addNotes = useCallback(() => {
    if (!step) return;
    const existing = step.body ?? "";
    if (step.notes != null) {
      beginEdit();
      return;
    }
    const seed = `> **Notes:** \n>\n`;
    setDraft(`${seed}${existing}`);
    setSaveError(null);
    setEditing(true);
  }, [step, beginEdit]);

  const stepNames = useMemo(() => new Set<string>(), []); // filled in future if needed

  const bodyPreview = useMemo(() => {
    if (!step) return "";
    // Render the whole step body via the inline highlighter so chips
    // (GOTO, RUN FLOW, STOP) appear styled. The graph canvas is the
    // primary reading surface; this is a reference view.
    return highlight(step.body ?? "", { stepNames });
  }, [step, stepNames]);

  if (!step) {
    return (
      <div className="fd-detail" data-closed="true">
        <div className="fd-detail-empty">Click a card to view its step.</div>
      </div>
    );
  }

  const hasNotes = step.notes != null;
  const canEdit = Boolean(onSaveStepBody);

  const onTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void saveEdit();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      cancelEdit();
    }
  };

  return (
    <div className="fd-detail" data-closed="false" data-editing={editing ? "true" : "false"}>
      <div className="fd-detail-head">
        <span className="fd-detail-type">STEP</span>

        {canEdit && !editing && (
          <>
            <button
              type="button"
              className="fd-detail-btn"
              onClick={addNotes}
              title={hasNotes ? "Edit step (has notes)" : "Add notes"}
              aria-label={hasNotes ? "Edit step with notes" : "Add notes"}
            >
              <StickyNote className="h-3 w-3" />
            </button>
            <button
              type="button"
              className="fd-detail-btn"
              onClick={beginEdit}
              title="Edit step body (markdown)"
              aria-label="Edit step body"
            >
              <Pencil className="h-3 w-3" />
            </button>
          </>
        )}

        {editing && (
          <>
            <button
              type="button"
              className="fd-detail-btn fd-detail-btn-primary"
              onClick={() => void saveEdit()}
              disabled={saving}
              title="Save (Ctrl+Enter)"
              aria-label="Save"
            >
              <Check className="h-3 w-3" />
            </button>
            <button
              type="button"
              className="fd-detail-btn"
              onClick={cancelEdit}
              disabled={saving}
              title="Cancel (Esc)"
              aria-label="Cancel"
            >
              <X className="h-3 w-3" />
            </button>
          </>
        )}

        <button
          type="button"
          className="fd-detail-close"
          onClick={onClose}
          aria-label="Close detail panel"
        >
          <X className="h-3 w-3" />
        </button>
      </div>

      <div className="fd-detail-body">
        <div className="fd-detail-name">{step.name}</div>

        {step.hint && (
          <div className="fd-detail-meta">
            <span className="fd-detail-meta-label">Hint</span>
            <span>{step.hint}</span>
          </div>
        )}
        {step.contextSkills && step.contextSkills.length > 0 && (
          <div className="fd-detail-meta">
            <span className="fd-detail-meta-label">Skills</span>
            <span>{step.contextSkills.join(", ")}</span>
          </div>
        )}
        {step.notes && (
          <div className="fd-detail-meta">
            <span className="fd-detail-meta-label">Notes</span>
            <span style={{ whiteSpace: "pre-wrap" }}>{step.notes}</span>
          </div>
        )}

        {!editing && (
          <div
            className="fd-detail-md"
            dangerouslySetInnerHTML={{ __html: bodyPreview }}
          />
        )}

        {editing && (
          <div className="fd-detail-editor">
            <textarea
              ref={textareaRef}
              className="fd-detail-textarea"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onTextareaKeyDown}
              disabled={saving}
              spellCheck
              aria-label="Step body (markdown)"
            />
            {saveError && <div className="fd-detail-error">{saveError}</div>}
            <div className="fd-detail-editor-hint">
              Ctrl+Enter to save · Escape to cancel · just markdown
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export const FlowDetailPanel = memo(FlowDetailPanelImpl);
