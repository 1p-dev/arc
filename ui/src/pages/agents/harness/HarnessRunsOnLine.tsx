import { Fragment } from "react";
import { Link } from "react-router-dom";
import { useConnectedModels } from "@/monitors/hooks";
import { harnessModelLabel } from "@/lib/harness-model-label";
import type { AgentHarness } from "@/lib/harness-agents";
import { settingsSubTabPath, HARNESS_SETTINGS_SECTIONS } from "../agent-settings-tabs";
import { useHarnessChoices } from "./use-harness-choices";

const LINK = "rounded-sm hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring";

/** Normalize stored machine values so `""`, `"local"`, and `null` all mean no computer. */
function normalizeMachine(machine: string | null | undefined): string | null {
  const trimmed = typeof machine === "string" ? machine.trim() : "";
  return trimmed === "" || trimmed === "local" ? null : trimmed;
}

/**
 * Where a harness agent runs, on one muted line under its description on the
 * first tab: its harness (the name and mark the roster carries, never a table
 * here), the computer, and the model its chats use now, each part a link to the
 * setting that changes it. The line under it says why the agent has no Skills
 * tab, once, where the old notice used to repeat it on every tab.
 *
 * A harness agent with no default model runs on "Automatic", and the line names
 * the model that means now (`choices.models.automatic`, which asks the runtime;
 * only asked when there is no default to name).
 */
export function HarnessRunsOnLine({ agentId, harness, note }: { agentId: string; harness: AgentHarness; note: string }) {
  const { models } = useConnectedModels();
  const { choices } = useHarnessChoices(agentId, harness, harness.model === null);
  const modelPath = settingsSubTabPath(agentId, "models", HARNESS_SETTINGS_SECTIONS);
  const computerPath = settingsSubTabPath(agentId, "computer", HARNESS_SETTINGS_SECTIONS);
  const automatic = choices?.models.automatic;
  const model = harness.model
    ? harnessModelLabel(harness.model, models)
    : automatic
      ? `Automatic: ${harnessModelLabel(automatic, models)}`
      : "Automatic";
  const machine = normalizeMachine(harness.machine);
  const computer = machine ?? (harness.ownSignIn ? "No computer set" : "Arc's own computer");
  const parts = [
    { key: "harness", to: computerPath, text: harness.displayName, mark: harness.logo },
    { key: "computer", to: computerPath, text: computer },
    { key: "model", to: modelPath, text: model },
  ];

  return (
    <div className="space-y-0.5" data-harness-runs-on={harness.id}>
      <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] text-muted-foreground">
        <span className="sr-only">Runs on</span>
        {parts.map((part, index) => (
          <Fragment key={part.key}>
            {index > 0 ? <span aria-hidden="true">·</span> : null}
            <Link to={part.to} className={`inline-flex items-center gap-1.5 ${LINK}`}>
              {part.mark ? <img src={part.mark} alt="" className="h-4 w-4 shrink-0 rounded-sm" /> : null}
              {part.text}
            </Link>
          </Fragment>
        ))}
      </p>
      <p className="text-xs text-muted-foreground/80" data-harness-agent-note="true">
        {note}
      </p>
    </div>
  );
}
