import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Pencil, StickyNote, X } from "lucide-react";
import { QuietScroller } from "@/components/QuietScroller";
import type { FlowStep } from "@flowdown/types.js";
import type { FlowCard } from "@flowdown/visualGraph.js";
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
  /** Cards belonging to this step, in document order. Drives the
   *  per-card rendering of the body so a click on the canvas can scroll
   *  the matching block into focus on the right. */
  cardsForStep?: FlowCard[];
  /** Id of the currently-selected card (or null). The matching block in
   *  the body preview is scrolled into view and flashed. */
  selectedCardId?: string | null;
  onClose: () => void;
  onSaveStepBody?: (stepName: string, newBody: string) => Promise<void>;
  /** Invoked when a GOTO or RUN FLOW chip inside the rendered body is
   *  clicked. Mirrors FlowCard's inner-click contract so the canvas and
   *  panel have the same navigation behaviour. */
  onInnerClick?: (
    target:
      | { kind: "goto"; stepName: string }
      | { kind: "runflow"; flowName: string },
  ) => void;
}

function FlowDetailPanelImpl({
  step,
  cardsForStep,
  selectedCardId,
  onClose,
  onSaveStepBody,
  onInnerClick,
}: FlowDetailPanelProps) {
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

  // Per-card HTML for the body preview. Each card gets its own block
  // with data-card-id, so we can scroll the clicked card into view and
  // flash it. Falls back to rendering the whole body as one blob if no
  // per-step cards have been supplied.
  const cardBlocks = useMemo(() => {
    if (!step) return [];
    if (!cardsForStep || cardsForStep.length === 0) {
      return [{ id: `${step.name}:body`, html: highlight(step.body ?? "", { stepNames }) }];
    }
    return cardsForStep.map((c) => ({
      id: c.id,
      html: highlight(c.text, { stepNames }),
    }));
  }, [step, cardsForStep, stepNames]);

  // Scroll the selected card's block into view and flash it when the
  // selection changes.
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!selectedCardId || editing) return;
    const root = bodyRef.current;
    if (!root) return;
    const el = root.querySelector<HTMLElement>(
      `[data-card-id="${cssEscape(selectedCardId)}"]`,
    );
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.remove("fd-detail-card--flash");
    // Force reflow so the animation restarts on repeated clicks of the same card.
    void el.offsetWidth;
    el.classList.add("fd-detail-card--flash");
  }, [selectedCardId, editing]);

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

      <QuietScroller frameClassName="flex-1" className="fd-detail-body">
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
            ref={bodyRef}
            className="fd-detail-md"
            onClick={(e) => {
              if (!onInnerClick) return;
              const el = (e.target as HTMLElement).closest<HTMLElement>(
                "[data-goto], [data-runflow]",
              );
              if (!el) return;
              e.stopPropagation();
              const goto = el.getAttribute("data-goto");
              const runflow = el.getAttribute("data-runflow");
              if (goto) onInnerClick({ kind: "goto", stepName: goto });
              else if (runflow) onInnerClick({ kind: "runflow", flowName: runflow });
            }}
          >
            {cardBlocks.map((b) => (
              <div
                key={b.id}
                data-card-id={b.id}
                className={
                  selectedCardId === b.id
                    ? "fd-detail-card fd-detail-card--selected"
                    : "fd-detail-card"
                }
                dangerouslySetInnerHTML={{ __html: b.html }}
              />
            ))}
          </div>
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
      </QuietScroller>
    </div>
  );
}

export const FlowDetailPanel = memo(FlowDetailPanelImpl);

function cssEscape(v: string): string {
  const g = globalThis as unknown as { CSS?: { escape?: (s: string) => string } };
  if (typeof g.CSS?.escape === "function") return g.CSS.escape(v);
  return v.replace(/(["\\])/g, "\\$1");
}
