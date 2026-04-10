import { memo } from "react";
import type { Block, StepView, StepType } from "@flowdown/parseBlocks.js";
import { cn } from "@/lib/utils";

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

// ---------------------------------------------------------------------------
// Inline keyword highlighter
// ---------------------------------------------------------------------------

interface HighlightContext {
  stepNames: Set<string>; // lowercased
  onGotoClick?: (targetStepName: string) => void;
  onRunFlowClick?: (flowName: string) => void;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Turn a line of flowdown body text into inline HTML with styled chips.
 * Returns HTML string (used with dangerouslySetInnerHTML) because building
 * React nodes for every chip adds too much overhead.
 */
function highlight(text: string, ctx: HighlightContext): string {
  let h = escapeHtml(text);

  // GOTO <name> -- target is the rest of the trimmed line
  h = h.replace(/\*\*(GOTO)\*\*\s+(.+?)(?=$|<|\.$)/gi, (_m, _kw, rawTarget) => {
    const target = rawTarget.replace(/\.$/, "").trim();
    const exists = ctx.stepNames.has(target.toLowerCase());
    return `<span class="fk fk-goto${exists ? " fk-clickable" : ""}" data-goto="${escapeHtml(target)}">GOTO ${escapeHtml(target)}</span>`;
  });

  // RUN FLOW: `name`
  h = h.replace(
    /\*\*(RUN\s+FLOW:)\*\*\s*`([^`]+)`/gi,
    (_m, _kw, name) =>
      `<span class="fk fk-runflow fk-clickable" data-runflow="${escapeHtml(name)}">RUN FLOW: ${escapeHtml(name)}</span>`,
  );

  // RUN SKILL: `name`
  h = h.replace(
    /\*\*(RUN\s+SKILL:)\*\*\s*`([^`]+)`/gi,
    (_m, _kw, name) =>
      `<span class="fk fk-runskill">RUN SKILL: ${escapeHtml(name)}</span>`,
  );

  // RUN JOB:
  h = h.replace(/\*\*(RUN\s+JOB:)\*\*/gi, '<span class="fk fk-runjob">RUN JOB:</span>');

  // ASK OPERATOR:
  h = h.replace(/\*\*(ASK\s+OPERATOR:)\*\*/gi, '<span class="fk fk-ask">ASK OPERATOR:</span>');

  // STOP / RETURN / WAIT / RETRY
  h = h.replace(/\*\*STOP\*\*/g, '<span class="fk fk-stop">STOP</span>');
  h = h.replace(/\*\*RETURN\*\*/g, '<span class="fk fk-return">RETURN</span>');
  h = h.replace(/\*\*WAIT\*\*/g, '<span class="fk fk-wait">WAIT</span>');
  h = h.replace(/\*\*RETRY\*\*/g, '<span class="fk fk-retry">RETRY</span>');

  // ON ERROR / ON TIMEOUT
  h = h.replace(/\*\*(ON\s+ERROR:)\*\*/gi, '<span class="fk fk-onerror">ON ERROR:</span>');
  h = h.replace(/\*\*(ON\s+TIMEOUT:)\*\*/gi, '<span class="fk fk-ontimeout">ON TIMEOUT:</span>');

  // Backticked identifiers (not inside RUN FLOW/SKILL which were already handled)
  h = h.replace(/`([^`]+)`/g, '<code class="fc-code">$1</code>');

  return h;
}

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
  style?: React.CSSProperties;
  onInnerClick?: (target: { kind: "goto"; stepName: string } | { kind: "runflow"; flowName: string }) => void;
}

function FlowCardImpl({ step, selected, flash, stepNames, style, onInnerClick }: FlowCardProps) {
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

  return (
    <div
      className={cn(
        "fc",
        selected && "fc--selected",
        flash === "added" && "fc--flash-added",
        flash === "changed" && "fc--flash-changed",
        flash === "removed" && "fc--flash-removed",
      )}
      style={style}
      data-step-name={step.name}
      data-step-type={step.type}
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
