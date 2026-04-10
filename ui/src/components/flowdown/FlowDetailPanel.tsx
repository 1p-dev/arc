import { memo, useMemo } from "react";
import { X } from "lucide-react";
import type { Block, StepView, StepType } from "@flowdown/parseBlocks.js";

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

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function highlight(text: string, stepNames: Set<string>): string {
  let h = escapeHtml(text);

  h = h.replace(/\*\*(GOTO)\*\*\s+(.+?)(?=$|<|\.$)/gi, (_m, _kw, rawTarget) => {
    const target = rawTarget.replace(/\.$/, "").trim();
    const exists = stepNames.has(target.toLowerCase());
    return `<span class="fk fk-goto${exists ? " fk-clickable" : ""}" data-goto="${escapeHtml(target)}">GOTO ${escapeHtml(target)}</span>`;
  });
  h = h.replace(
    /\*\*(RUN\s+FLOW:)\*\*\s*`([^`]+)`/gi,
    (_m, _kw, name) =>
      `<span class="fk fk-runflow fk-clickable" data-runflow="${escapeHtml(name)}">RUN FLOW: ${escapeHtml(name)}</span>`,
  );
  h = h.replace(
    /\*\*(RUN\s+SKILL:)\*\*\s*`([^`]+)`/gi,
    (_m, _kw, name) =>
      `<span class="fk fk-runskill">RUN SKILL: ${escapeHtml(name)}</span>`,
  );
  h = h.replace(/\*\*(RUN\s+JOB:)\*\*/gi, '<span class="fk fk-runjob">RUN JOB:</span>');
  h = h.replace(/\*\*(ASK\s+OPERATOR:)\*\*/gi, '<span class="fk fk-ask">ASK OPERATOR:</span>');
  h = h.replace(/\*\*STOP\*\*/g, '<span class="fk fk-stop">STOP</span>');
  h = h.replace(/\*\*RETURN\*\*/g, '<span class="fk fk-return">RETURN</span>');
  h = h.replace(/\*\*WAIT\*\*/g, '<span class="fk fk-wait">WAIT</span>');
  h = h.replace(/\*\*RETRY\*\*/g, '<span class="fk fk-retry">RETRY</span>');
  h = h.replace(/\*\*(ON\s+ERROR:)\*\*/gi, '<span class="fk fk-onerror">ON ERROR:</span>');
  h = h.replace(/\*\*(ON\s+TIMEOUT:)\*\*/gi, '<span class="fk fk-ontimeout">ON TIMEOUT:</span>');
  h = h.replace(/`([^`]+)`/g, '<code class="fc-code">$1</code>');

  return h;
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
}

function FlowDetailPanelImpl({
  step,
  stepNames,
  onClose,
  onGotoClick,
  onRunFlowClick,
}: FlowDetailPanelProps) {
  const bodyHtml = useMemo(() => {
    if (!step) return "";
    return step.blocks.map((b) => renderBlock(b, stepNames)).join("");
  }, [step, stepNames]);

  const handleBodyClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-goto], [data-runflow]");
    if (!el) return;
    const goto = el.getAttribute("data-goto");
    const runflow = el.getAttribute("data-runflow");
    if (goto) onGotoClick(goto);
    else if (runflow) onRunFlowClick(runflow);
  };

  if (!step) {
    return (
      <div className="fd-detail" data-closed="true">
        <div className="fd-detail-empty">Click a step to view it.</div>
      </div>
    );
  }

  const colour = TYPE_COLOUR[step.type];
  const typeLabel = TYPE_LABEL[step.type];

  return (
    <div className="fd-detail" data-closed="false">
      <div className="fd-detail-head">
        <div className="fd-detail-dot" style={{ background: colour }} />
        <span className="fd-detail-type" style={{ color: colour }}>
          {typeLabel}
        </span>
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
        <div
          className="fd-detail-md"
          onClick={handleBodyClick}
          dangerouslySetInnerHTML={{ __html: bodyHtml }}
        />
      </div>
    </div>
  );
}

export const FlowDetailPanel = memo(FlowDetailPanelImpl);
