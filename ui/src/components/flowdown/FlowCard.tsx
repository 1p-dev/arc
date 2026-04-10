import { memo } from "react";
import type { Block, StepView, StepType } from "@flowdown/parseBlocks.js";
import { cn } from "@/lib/utils";
import { highlight, type HighlightContext } from "./highlight";

// ---------------------------------------------------------------------------
// FlowCard
// ---------------------------------------------------------------------------
//
// Renders a single flow step card as HTML (not SVG). Positioned absolutely
// by FlowCanvas. Content is fully block-rendered -- prose, lists, IF/ELSE
// blocks with coloured borders, and inline keyword chips.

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

// Inline keyword + markdown highlighter lives in ./highlight.ts for reuse
// with the detail panel. Re-exported for convenience.

// ---------------------------------------------------------------------------
// Block renderer
// ---------------------------------------------------------------------------

function renderBlock(block: Block, ctx: HighlightContext): string {
  switch (block.type) {
    case "prose":
      return `<div class="fb-prose">${highlight(block.text, ctx)}</div>`;
    case "list":
      return `<ul class="fb-list">${block.items
        .map((i) => `<li>${highlight(i, ctx)}</li>`)
        .join("")}</ul>`;
    case "if":
      return `<div class="fb-if"><div class="fb-if-cond"><span class="fk fk-if">IF</span> ${highlight(block.condition, ctx)}</div>${block.children
        .map((c) => `<div class="fb-if-child">${highlight(c, ctx)}</div>`)
        .join("")}</div>`;
    case "elseif":
      return `<div class="fb-if"><div class="fb-if-cond"><span class="fk fk-else">ELSE IF</span> ${highlight(block.condition, ctx)}</div>${block.children
        .map((c) => `<div class="fb-if-child">${highlight(c, ctx)}</div>`)
        .join("")}</div>`;
    case "else":
      return `<div class="fb-else"><div class="fb-else-lbl"><span class="fk fk-else">ELSE</span></div>${block.children
        .map((c) => `<div class="fb-if-child">${highlight(c, ctx)}</div>`)
        .join("")}</div>`;
    case "error":
      return `<div class="fb-error">${highlight(block.text, ctx)}</div>`;
    default:
      return "";
  }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export type FlashKind = null | "added" | "changed" | "removed";

interface FlowCardProps {
  step: StepView;
  selected: boolean;
  flash: FlashKind;
  stepNames: Set<string>;
  /** v1.3: lint warnings for this step. When non-null and non-empty, adds
   *  the warning indicator to the card. */
  warnings?: Array<{ rule: string; message: string; fix?: string | null }> | null;
  style?: React.CSSProperties;
  onInnerClick?: (target: { kind: "goto"; stepName: string } | { kind: "runflow"; flowName: string }) => void;
}

function FlowCardImpl({ step, selected, flash, stepNames, warnings, style, onInnerClick }: FlowCardProps) {
  const colour = TYPE_COLOUR[step.type];
  const typeLabel = TYPE_LABEL[step.type];

  const blocksHtml = step.blocks
    .map((b) => renderBlock(b, { stepNames }))
    .join("");

  // Delegate inner chip clicks (GOTO, RUN FLOW) to the parent so FlowCanvas
  // can pan/navigate. We listen at the card root and read data attributes.
  const handleInnerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!onInnerClick) return;
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-goto], [data-runflow]");
    if (!el) return;
    e.stopPropagation();
    const goto = el.getAttribute("data-goto");
    const runflow = el.getAttribute("data-runflow");
    if (goto) onInnerClick({ kind: "goto", stepName: goto });
    else if (runflow) onInnerClick({ kind: "runflow", flowName: runflow });
  };

  const hasWarning = warnings !== undefined && warnings !== null && warnings.length > 0;
  const warningTooltip = hasWarning
    ? warnings!.map((w) => `[${w.rule}] ${w.message}`).join("\n")
    : undefined;

  return (
    <div
      className={cn(
        "fc",
        selected && "fc--selected",
        hasWarning && "fc--has-warning",
        flash === "added" && "fc--flash-added",
        flash === "changed" && "fc--flash-changed",
        flash === "removed" && "fc--flash-removed",
      )}
      style={style}
      data-step-name={step.name}
      data-step-type={step.type}
      title={warningTooltip}
    >
      <div className="fc-box">
        <div className="fc-stripe" style={{ background: colour }} />
        <div className="fc-inner">
          <div className="fc-head">
            <span className="fc-type" style={{ color: colour }}>
              {typeLabel}
            </span>
          </div>
          <div className="fc-name">{step.name}</div>

          {/* v1.3: context skills chips (advisory - not enforced) */}
          {step.contextSkills && step.contextSkills.length > 0 && (
            <div className="fc-skills" title="Advisory context skills - not guaranteed capabilities">
              {step.contextSkills.map((name) => (
                <span key={name} className="fk-ctx" title="Advisory context skill - not a guaranteed capability">
                  {name}
                </span>
              ))}
            </div>
          )}

          {/* v1.3: hint callout */}
          {step.hint && (
            <div className="fc-hint">
              <span className="fc-hint-icon" aria-hidden="true">💡</span>
              <span
                className="fc-hint-text"
                dangerouslySetInnerHTML={{
                  __html: highlight(step.hint, { stepNames }),
                }}
              />
            </div>
          )}

          {/* v1.4: extended notes -- multi-paragraph detail block */}
          {step.notes && (
            <details className="fc-notes">
              <summary className="fc-notes-summary">Notes</summary>
              <div
                className="fc-notes-body"
                dangerouslySetInnerHTML={{
                  __html: step.notes
                    .split(/\n\n+/)
                    .map((p) => `<p>${highlight(p.replace(/\n/g, " "), { stepNames })}</p>`)
                    .join(""),
                }}
              />
            </details>
          )}

          <div
            className="fc-body"
            onClick={handleInnerClick}
            dangerouslySetInnerHTML={{ __html: blocksHtml }}
          />
        </div>
      </div>
    </div>
  );
}

export const FlowCard = memo(FlowCardImpl);
