/**
 * Forge pane -- right-panel surface for the chat+card agent creation flow.
 *
 * Scaffold only. Phase D ships the type definitions, context wiring, and
 * a visible placeholder with every draft field rendered editably in a
 * flat list. Phases E+ polish each section into its own affordance
 * (inline avatar tile, markdown expand, chip picker, sandbox-variant
 * sections, sketched-stroke accents, etc.).
 *
 * See planning/forge-redesign/README.md for the full design.
 */

import { useCallback } from "react";
import { Check, Loader2, X } from "lucide-react";
import { useRightPanel, type AgentDraft } from "./RightPanelContext";

interface ForgePaneProps {
  onClose: () => void;
  /** Click handler for the Forge button. Phase G wires this to
   *  `agent.forge.commit`. For scaffold purposes, a no-op is fine. */
  onForge?: (draft: AgentDraft) => Promise<void> | void;
  forging?: boolean;
}

export default function ForgePane({ onClose, onForge, forging }: ForgePaneProps) {
  const { forgeDraft, updateForgeDraft } = useRightPanel();

  const handleForge = useCallback(() => {
    if (!forgeDraft || !onForge) return;
    void onForge(forgeDraft);
  }, [forgeDraft, onForge]);

  if (!forgeDraft) {
    return (
      <div className="flex h-full items-center justify-center bg-background/30 p-6 text-sm text-muted-foreground">
        No draft loaded.
      </div>
    );
  }

  // `title` is the structural role (required); `name` is the friendly
  // personal label (optional -- some operators prefer to skip it).
  const canForge = !!(
    forgeDraft.id.trim() &&
    forgeDraft.title.trim() &&
    forgeDraft.description.trim() &&
    forgeDraft.roleBody.trim()
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Header */}
      <div className="flex items-center justify-between border-b border-border bg-card px-4 py-2.5">
        <div className="flex items-center gap-2">
          <span className="text-base font-semibold">Forge</span>
          <span className="text-xs text-muted-foreground">
            {forgeDraft.sandbox ? "customer-facing agent" : "internal agent"}
          </span>
        </div>
        <button
          onClick={onClose}
          className="p-1 rounded-md text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          title="Close Forge"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Body -- scaffold form. Phase E replaces each row with its
          real affordance (avatar tile, markdown editor, chip list, etc.). */}
      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
        <Field label="Agent ID" hint="Unique kebab-case identifier. Doesn't change after creation.">
          <input
            value={forgeDraft.id}
            onChange={(e) => updateForgeDraft({ id: e.target.value })}
            placeholder="e.g. jake-the-coder"
            className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </Field>

        <Field label="Title" hint="Structural role. 'Coder', 'Writer', 'Customer Support'.">
          <input
            value={forgeDraft.title}
            onChange={(e) => updateForgeDraft({ title: e.target.value })}
            placeholder="e.g. Coder"
            className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </Field>

        <Field label="Name" hint="Friendly personal label. Optional, freely editable later.">
          <input
            value={forgeDraft.name}
            onChange={(e) => updateForgeDraft({ name: e.target.value })}
            placeholder="e.g. Jake"
            className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </Field>

        <Field label="Customer-facing" hint="Turns this into a sandboxed agent with restricted tools and a separate memory channel.">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={forgeDraft.sandbox}
              onChange={(e) => updateForgeDraft({ sandbox: e.target.checked })}
              className="accent-primary"
            />
            {forgeDraft.sandbox ? "Yes -- external users will message this agent" : "No -- only you/operators use this agent"}
          </label>
        </Field>

        <Field label="Purpose" hint="One or two sentences on what this agent does.">
          <textarea
            value={forgeDraft.description}
            onChange={(e) => updateForgeDraft({ description: e.target.value })}
            rows={2}
            placeholder="What this agent is good at..."
            className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm resize-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </Field>

        <Field label="Personality (ROLE.md)" hint="The role body written to the new agent's workspace.">
          <textarea
            value={forgeDraft.roleBody}
            onChange={(e) => updateForgeDraft({ roleBody: e.target.value })}
            rows={8}
            placeholder="# Role..."
            className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm font-mono resize-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </Field>

        <Field label="Skills (force-loaded)" hint="Skills loaded into every turn's prompt.">
          <input
            value={(forgeDraft.skills.forceLoaded ?? []).join(", ")}
            onChange={(e) =>
              updateForgeDraft({
                skills: {
                  ...forgeDraft.skills,
                  forceLoaded: e.target.value
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean),
                },
              })
            }
            placeholder="comma-separated, e.g. job-worker-code"
            className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        </Field>

        {forgeDraft.sandbox && (
          <>
            <Field label="Channel" hint="telegram / whatsapp / email / web / none">
              <input
                value={forgeDraft.channel ?? ""}
                onChange={(e) => updateForgeDraft({ channel: e.target.value })}
                placeholder="telegram"
                className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </Field>

            <Field label="Owner" hint="Agent that receives SUGGESTIONS from this one.">
              <input
                value={forgeDraft.owner ?? "main"}
                onChange={(e) => updateForgeDraft({ owner: e.target.value })}
                placeholder="main"
                className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </Field>

            <Field label="Knowledge files" hint="Read-only corpus written to this agent's workspace on creation.">
              <div className="text-xs text-muted-foreground">
                {forgeDraft.knowledge?.length
                  ? `${forgeDraft.knowledge.length} file${forgeDraft.knowledge.length === 1 ? "" : "s"} seeded from template.`
                  : "None. Main can add these during the chat."}
              </div>
            </Field>
          </>
        )}
      </div>

      {/* Forge button */}
      <div className="border-t border-border bg-card px-4 py-3">
        <button
          onClick={handleForge}
          disabled={!canForge || forging || !onForge}
          className="w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {forging ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              Forging...
            </>
          ) : (
            <>
              <Check className="w-4 h-4" />
              Forge
            </>
          )}
        </button>
        {!canForge && (
          <p className="mt-2 text-[11px] text-muted-foreground text-center">
            Fill ID, title, purpose, and personality before forging. Name is optional.
          </p>
        )}
      </div>
    </div>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <label className="text-sm font-medium">{label}</label>
        {hint && <span className="text-[10px] text-muted-foreground ml-2">{hint}</span>}
      </div>
      <div className="mt-1">{children}</div>
    </div>
  );
}
