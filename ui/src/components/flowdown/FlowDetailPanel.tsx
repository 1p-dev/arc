import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Pencil, StickyNote, X } from "lucide-react";
import type { Block, StepView, StepType } from "@flowdown/parseBlocks.js";
import { highlight as highlightInline } from "./highlight";

// ---------------------------------------------------------------------------
// FlowDetailPanel
// ---------------------------------------------------------------------------
//
// Right-docked detail panel showing the full rich rendering of the
// currently-selected step. Not the card (cards are compact); this is
// the expanded, scrollable view.

const TYPE_LABEL: Record<StepType, string> = {
  action: "Action",
  decision: "Decision",
  gate: "Gate",
  subflow: "Sub-flow",
  skill: "Skill",
  job: "Job",
  human: "Human",
  return: "Complete",
  stop: "Stop",
};

const TYPE_COLOUR: Record<StepType, string> = {
  action: "#4f6ef7",
  decision: "#e8a032",
  gate: "#d94a4a",
  subflow: "#7c5cbf",
  skill: "#0ea5c8",
  job: "#64748b",
  human: "#16a34a",
  return: "#16a34a",
  stop: "#d94a4a",
};

// Local wrapper that adapts the shared highlighter to the panel's API.
function highlight(text: string, stepNames: Set<string>): string {
  return highlightInline(text, { stepNames });
}

function renderBlock(block: Block, stepNames: Set<string>): string {
  switch (block.type) {
    case "prose":
      return `<p style="margin-bottom:10px;white-space:pre-wrap">${highlight(block.text, stepNames)}</p>`;
    case "list":
      return `<ul style="margin:6px 0 10px 4px;list-style:none;padding:0;">${block.items
        .map(
          (i) =>
            `<li style="padding-left:14px;position:relative;margin-bottom:4px"><span style="position:absolute;left:0;opacity:0.55">•</span>${highlight(i, stepNames)}</li>`,
        )
        .join("")}</ul>`;
    case "if":
      return `<div style="margin:10px 0;padding:8px 12px;border-left:3px solid #e8a032;border-radius:0 6px 6px 0;background:rgba(232,160,50,0.05)"><div style="font-weight:600;color:#e8a032;font-size:11px;margin-bottom:4px"><span class="fk fk-if">IF</span> ${highlight(block.condition, stepNames)}</div>${block.children
        .map((c) => `<div style="padding-left:6px;font-size:12.5px;margin-bottom:2px">${highlight(c, stepNames)}</div>`)
        .join("")}</div>`;
    case "elseif":
      return `<div style="margin:8px 0;padding:8px 12px;border-left:3px solid #e8a032;border-radius:0 6px 6px 0;background:rgba(232,160,50,0.05)"><div style="font-weight:600;color:#e8a032;font-size:11px;margin-bottom:4px"><span class="fk fk-else">ELSE IF</span> ${highlight(block.condition, stepNames)}</div>${block.children
        .map((c) => `<div style="padding-left:6px;font-size:12.5px;margin-bottom:2px">${highlight(c, stepNames)}</div>`)
        .join("")}</div>`;
    case "else":
      return `<div style="margin:8px 0;padding:8px 12px;border-left:3px solid #e8a032;border-radius:0 6px 6px 0;background:rgba(232,160,50,0.04)"><div style="font-weight:600;color:#e8a032;font-size:11px;margin-bottom:4px"><span class="fk fk-else">ELSE</span></div>${block.children
        .map((c) => `<div style="padding-left:6px;font-size:12.5px;margin-bottom:2px">${highlight(c, stepNames)}</div>`)
        .join("")}</div>`;
    case "error":
      return `<div style="margin-top:12px;padding:10px 14px;border-radius:7px;border-left:3px solid #d94a4a;background:rgba(217,74,74,0.04);font-size:12px;line-height:1.6;color:hsl(var(--muted-foreground))">${highlight(block.text, stepNames)}</div>`;
    default:
      return "";
  }
}

interface FlowDetailPanelProps {
  step: StepView | null;
  stepNames: Set<string>;
  onClose: () => void;
  onGotoClick: (targetStepName: string) => void;
  onRunFlowClick: (flowName: string) => void;
  /** Persist a new step body. Called on Save. Resolves when the file is
   *  written; the visualiser picks up the change via the usual orchestration
   *  event path so no explicit reload is needed here. */
  onSaveStepBody?: (stepName: string, newBody: string) => Promise<void>;
}

function FlowDetailPanelImpl({
  step,
  stepNames,
  onClose,
  onGotoClick,
  onRunFlowClick,
  onSaveStepBody,
}: FlowDetailPanelProps) {
  // Edit mode: when true, the body is shown as a textarea instead of the
  // rendered markdown. Draft holds the in-progress text. saving blocks
  // interaction while the write is in-flight.
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const bodyHtml = useMemo(() => {
    if (!step) return "";
    return step.blocks.map((b) => renderBlock(b, stepNames)).join("");
  }, [step, stepNames]);

  // When the selected step changes, bail out of edit mode so we don't
  // accidentally overwrite a step the operator didn't mean to edit.
  useEffect(() => {
    setEditing(false);
    setDraft("");
    setSaveError(null);
  }, [step?.name]);

  // Autofocus the textarea when entering edit mode
  useEffect(() => {
    if (editing && textareaRef.current) {
      textareaRef.current.focus();
      // Move cursor to end so the operator can append naturally
      const len = textareaRef.current.value.length;
      textareaRef.current.setSelectionRange(len, len);
    }
  }, [editing]);

  const handleBodyClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-goto], [data-runflow]");
    if (!el) return;
    const goto = el.getAttribute("data-goto");
    const runflow = el.getAttribute("data-runflow");
    if (goto) onGotoClick(goto);
    else if (runflow) onRunFlowClick(runflow);
  };

  const beginEdit = useCallback(
    (seedPrefix?: string) => {
      if (!step) return;
      const base = step.body ?? "";
      setDraft(seedPrefix ? `${seedPrefix}${base}` : base);
      setSaveError(null);
      setEditing(true);
    },
    [step],
  );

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

  // Add notes helper: pre-inserts a `> **Notes:** ` blockquote at the top
  // of the step body and enters edit mode with the cursor right after it.
  const addNotes = useCallback(() => {
    if (!step) return;
    const existing = step.body ?? "";
    // If notes already exist, just enter edit mode at the top
    if (step.notes != null) {
      beginEdit();
      return;
    }
    // Insert the notes skeleton at the top
    const seed = `> **Notes:** \n>\n`;
    setDraft(`${seed}${existing}`);
    setSaveError(null);
    setEditing(true);
  }, [step, beginEdit]);

  if (!step) {
    return (
      <div className="fd-detail" data-closed="true">
        <div className="fd-detail-empty">Click a step to view it.</div>
      </div>
    );
  }

  const colour = TYPE_COLOUR[step.type];
  const typeLabel = TYPE_LABEL[step.type];
  const hasNotes = step.notes != null;
  const canEdit = Boolean(onSaveStepBody);

  // Keyboard shortcuts inside the textarea:
  //   Ctrl/Cmd+Enter -> save
  //   Escape         -> cancel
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
    <div className="fd-detail" data-closed="false">
      <div className="fd-detail-head">
        <div className="fd-detail-dot" style={{ background: colour }} />
        <span className="fd-detail-type" style={{ color: colour }}>
          {typeLabel}
        </span>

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
              onClick={() => beginEdit()}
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

        {!editing && (
          <div
            className="fd-detail-md"
            onClick={handleBodyClick}
            dangerouslySetInnerHTML={{ __html: bodyHtml }}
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
              placeholder={
                "Write the step body in plain Flowdown markdown.\n\n" +
                "Hints go at the top as  > Hint: ...\n" +
                "Notes go at the top as  > **Notes:** ...\n" +
                "Use **IF** / **ELSE** / **GOTO** / **RUN FLOW:** / **ASK OPERATOR:** keywords as needed."
              }
            />
            {saveError && <div className="fd-detail-error">{saveError}</div>}
            <div className="fd-detail-editor-hint">
              Ctrl+Enter to save · Escape to cancel · just markdown, nothing else
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export const FlowDetailPanel = memo(FlowDetailPanelImpl);
