import { describe, expect, it } from "vitest";
import type { A2UIComponent } from "../types.js";
import { flowLines } from "./project-flow.js";

describe("flowLines (Telegram projection for Flow)", () => {
  it("returns an empty list on empty or missing nodes", () => {
    const empty: A2UIComponent = { id: "flow", component: "Flow", nodes: [], edges: [] };
    expect(flowLines(empty, {}, undefined)).toEqual([]);

    const missing: A2UIComponent = {
      id: "flow",
      component: "Flow",
      nodes: { path: "/nodes" },
      edges: { path: "/edges" },
    };
    expect(flowLines(missing, {}, undefined)).toEqual([]);
  });

  it("formats a linear pipeline with status marks, edge labels, unlabelled step arrows and caption", () => {
    const component: A2UIComponent = {
      id: "flow",
      component: "Flow",
      nodes: { path: "/nodes" },
      edges: { path: "/edges" },
      caption: { path: "/caption" },
    };
    const data = {
      nodes: [
        { id: "lint", label: "Lint & unit", sublabel: "Runner cmt · 2m", status: "done" },
        { id: "build", label: "Build images", sublabel: "Runtime + UI", status: "done" },
        { id: "stage", label: "Deploy staging", status: "active" },
        { id: "prod", label: "Roll prod", sublabel: "Manual gate", status: "todo" },
      ],
      edges: [
        { from: "lint", to: "build", label: "Pass" },
        { from: "build", to: "stage" },
        { from: "stage", to: "prod", label: "Smoke" },
      ],
      caption: "Measured from runner cmt at 21:40 UTC.",
    };

    expect(flowLines(component, data, undefined)).toEqual([
      "✓ **Lint & unit** · Runner cmt · 2m",
      "  → Pass",
      "✓ **Build images** · Runtime + UI",
      "  ↓",
      "▸ **Deploy staging**",
      "  → Smoke",
      "○ **Roll prod** · Manual gate",
      "Measured from runner cmt at 21:40 UTC.",
    ]);
  });

  it("formats branched and cyclic flows in topological order with ↩ for back-edges and every status mark", () => {
    const component: A2UIComponent = {
      id: "flow",
      component: "Flow",
      nodes: [
        { id: "submit", label: "Submit claim", sublabel: "Receipt & category", status: "done" },
        { id: "auto", label: "Policy check", sublabel: "Automated rules", status: "done" },
        { id: "review", label: "Manager review", sublabel: "Budget owner", status: "active" },
        { id: "payout", label: "Payout", sublabel: "Next payroll run", status: "todo" },
        { id: "revise", label: "Return to sender", sublabel: "Fix & resubmit", status: "skipped" },
        { id: "audit", label: "Audit flag", status: "error" },
      ],
      edges: [
        { from: "submit", to: "auto", label: "< £500" },
        { from: "submit", to: "review", label: "≥ £500" },
        { from: "auto", to: "payout" },
        { from: "review", to: "payout", label: "Approve" },
        { from: "review", to: "revise", label: "Reject" },
        { from: "review", to: "audit", label: "Escalate" },
        { from: "revise", to: "submit", label: "Resubmit", style: "dashed" },
      ],
      caption: "Standard operating expenses.",
    };

    expect(flowLines(component, {}, undefined)).toEqual([
      "✓ **Submit claim** · Receipt & category",
      "  → < £500: Policy check",
      "  → ≥ £500: Manager review",
      "✓ **Policy check** · Automated rules",
      "  → Payout",
      "▸ **Manager review** · Budget owner",
      "  → Approve: Payout",
      "  → Reject: Return to sender",
      "  → Escalate: Audit flag",
      "○ **Payout** · Next payroll run",
      "– **Return to sender** · Fix & resubmit",
      "  ↩ Resubmit: Submit claim",
      "⚠ **Audit flag**",
      "Standard operating expenses.",
    ]);
  });

  it("resolves relative bindings from item scope and emits no status prefix when status is omitted", () => {
    const component: A2UIComponent = {
      id: "flow",
      component: "Flow",
      nodes: { path: "nodes" },
      edges: { path: "edges" },
    };
    const scope = {
      nodes: [
        { id: "a", label: "Draft" },
        { id: "b", label: "Publish" },
      ],
      edges: [{ from: "a", to: "b", label: "Sign off" }],
    };

    expect(flowLines(component, {}, scope)).toEqual(["**Draft**", "  → Sign off", "**Publish**"]);
  });
});
