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

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, Loader2, Plus, Shuffle, Shield, X } from "lucide-react";
import { toast } from "sonner";
import { useNavigate } from "react-router-dom";
import { GatewayContext } from "@/gateway/store";
import { panelCommandBus, type PanelCommand } from "@/components/flowdown/panelCommandBus";
import { useRightPanel, type AgentDraft } from "./RightPanelContext";

/** Shuffleable emoji set for the avatar tile. Deliberately wide -- pack
 *  defaults cover engineering / writing / design / research / sysadmin /
 *  support so the operator can pick something that fits their new
 *  agent's character without browsing an emoji picker. */
const AVATAR_EMOJI_POOL = [
  "\u{1F4BB}", "\u{270D}\u{FE0F}", "\u{1F3A8}", "\u{1F50D}", "\u{1F6E0}\u{FE0F}",
  "\u{1F4CB}", "\u{1F4AC}", "\u{2753}", "\u{1F9E0}", "\u{1F3AF}",
  "\u{1F9EA}", "\u{1F4CA}", "\u{1F4C8}", "\u{1F5A8}\u{FE0F}", "\u{1F680}",
  "\u{1F3AD}", "\u{1F3AC}", "\u{1F4DA}", "\u{1F4F0}", "\u{1F916}",
];

interface ForgePaneProps {
  onClose: () => void;
  /** Optional click handler for the Forge button. When provided, overrides
   *  the default `agent.forge.commit` invocation -- useful for tests. */
  onForge?: (draft: AgentDraft) => Promise<void> | void;
}

export default function ForgePane({ onClose, onForge }: ForgePaneProps) {
  const { forgeDraft, updateForgeDraft } = useRightPanel();
  const gw = useContext(GatewayContext);
  const navigate = useNavigate();

  const [forging, setForging] = useState(false);
  /** Pulsing highlight driven by `forge.highlight` panel commands.
   *  Cleared automatically after the animation settles. */
  const [highlightedSection, setHighlightedSection] = useState<string | null>(null);
  /** Short "please commit" banner driven by `forge.commit_request`. */
  const [commitPrompt, setCommitPrompt] = useState<string | null>(null);
  /** Main-suggested field values the operator can accept with one click.
   *  Keyed by field name; last-write-wins if main re-suggests. */
  const [suggestions, setSuggestions] = useState<Record<string, unknown>>({});

  // Clear the highlight after the CSS animation settles
  useEffect(() => {
    if (!highlightedSection) return;
    const t = setTimeout(() => setHighlightedSection(null), 1400);
    return () => clearTimeout(t);
  }, [highlightedSection]);

  // Subscribe to LLM-originated forge commands on the panel bus
  useEffect(() => {
    const unsub = panelCommandBus.subscribe((cmd: PanelCommand) => {
      if (cmd.kind !== "forge") return;
      switch (cmd.type) {
        case "set_field":
          updateForgeDraft({ [cmd.field]: cmd.value } as Partial<AgentDraft>);
          // Clear any pending suggestion for that field since the value
          // just landed directly.
          setSuggestions((s) => {
            if (!(cmd.field in s)) return s;
            const { [cmd.field]: _, ...rest } = s;
            return rest;
          });
          break;
        case "add_skill": {
          if (!forgeDraft) break;
          const current = forgeDraft.skills.forceLoaded ?? [];
          if (current.includes(cmd.skill)) break;
          updateForgeDraft({
            skills: { ...forgeDraft.skills, forceLoaded: [...current, cmd.skill] },
          });
          break;
        }
        case "remove_skill": {
          if (!forgeDraft) break;
          const current = forgeDraft.skills.forceLoaded ?? [];
          updateForgeDraft({
            skills: {
              ...forgeDraft.skills,
              forceLoaded: current.filter((s) => s !== cmd.skill),
            },
          });
          break;
        }
        case "suggest":
          setSuggestions((s) => ({ ...s, [cmd.field]: cmd.value }));
          setHighlightedSection(cmd.field);
          break;
        case "highlight":
          setHighlightedSection(cmd.section);
          break;
        case "commit_request":
          setCommitPrompt(cmd.reason ?? "Ready to forge?");
          setHighlightedSection("identity");
          break;
      }
    });
    return unsub;
  }, [forgeDraft, updateForgeDraft]);

  /**
   * Commit the draft via `agent.forge.commit`. Falls back to the caller-
   * supplied `onForge` when provided (for tests or alternate entry paths).
   */
  const handleForge = useCallback(async () => {
    if (!forgeDraft) return;
    if (onForge) {
      try {
        setForging(true);
        await onForge(forgeDraft);
      } finally {
        setForging(false);
      }
      return;
    }
    if (!gw) {
      toast.error("Not connected to the gateway.");
      return;
    }
    setForging(true);
    try {
      const res = await gw.request("agent.forge.commit", { draft: forgeDraft });
      if (res.ok && res.payload) {
        const payload = res.payload as { agentId?: string; created?: boolean; message?: string };
        if (payload.created && payload.agentId) {
          toast.success(payload.message ?? `Agent '${payload.agentId}' forged.`);
          navigate(`/agents/${payload.agentId}`);
        } else {
          toast.error(payload.message ?? "Forge failed.");
        }
      } else {
        const errPayload = res.error as { message?: string } | undefined;
        toast.error(errPayload?.message ?? "Forge failed.");
      }
    } catch (err: any) {
      toast.error(err?.message ?? "Forge failed.");
    } finally {
      setForging(false);
    }
  }, [forgeDraft, onForge, gw, navigate]);

  /** Accept a pending main-suggested value and drop it from the map. */
  const acceptSuggestion = useCallback((field: string) => {
    if (!(field in suggestions)) return;
    updateForgeDraft({ [field]: suggestions[field] } as Partial<AgentDraft>);
    setSuggestions((s) => {
      const { [field]: _, ...rest } = s;
      return rest;
    });
  }, [suggestions, updateForgeDraft]);

  const dismissSuggestion = useCallback((field: string) => {
    setSuggestions((s) => {
      const { [field]: _, ...rest } = s;
      return rest;
    });
  }, []);

  /** Utility for section wrappers to react to highlight pulses. */
  const sectionClasses = useCallback(
    (section: string): string => {
      return highlightedSection === section
        ? "animate-pulse ring-1 ring-primary/60 rounded-md p-2 -m-2 transition-shadow"
        : "";
    },
    [highlightedSection],
  );

  /** Suggestion renderer -- shown beneath a field when main has proposed
   *  a value. Operator accepts with ✓ or dismisses with ×. */
  const renderSuggestion = useCallback(
    (field: string) => {
      if (!(field in suggestions)) return null;
      const raw = suggestions[field];
      const display =
        typeof raw === "string"
          ? raw
          : typeof raw === "boolean"
            ? raw ? "yes" : "no"
            : JSON.stringify(raw);
      return (
        <div className="mt-1 flex items-center gap-1.5 rounded-md bg-primary/5 border border-primary/20 px-2 py-1 text-[11px]">
          <span className="text-muted-foreground shrink-0">main suggests:</span>
          <span className="flex-1 truncate text-foreground/80" title={display}>{display}</span>
          <button
            onClick={() => acceptSuggestion(field)}
            className="p-0.5 rounded text-primary hover:bg-primary/10"
            title="Accept suggestion"
          >
            <Check className="w-3 h-3" />
          </button>
          <button
            onClick={() => dismissSuggestion(field)}
            className="p-0.5 rounded text-muted-foreground hover:bg-accent"
            title="Dismiss"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      );
    },
    [suggestions, acceptSuggestion, dismissSuggestion],
  );

  // Keep the ref so non-reactive consumers can read the latest draft if needed
  const draftRef = useRef<AgentDraft | null>(null);
  useEffect(() => { draftRef.current = forgeDraft; }, [forgeDraft]);

  // --- Skill chip helpers -------------------------------------------------
  const [newSkill, setNewSkill] = useState("");
  const addSkill = useCallback((name: string) => {
    const trimmed = name.trim();
    if (!trimmed || !forgeDraft) return;
    const current = forgeDraft.skills.forceLoaded ?? [];
    if (current.includes(trimmed)) return;
    updateForgeDraft({
      skills: { ...forgeDraft.skills, forceLoaded: [...current, trimmed] },
    });
    setNewSkill("");
  }, [forgeDraft, updateForgeDraft]);
  const removeSkill = useCallback((name: string) => {
    if (!forgeDraft) return;
    const current = forgeDraft.skills.forceLoaded ?? [];
    updateForgeDraft({
      skills: { ...forgeDraft.skills, forceLoaded: current.filter((s) => s !== name) },
    });
  }, [forgeDraft, updateForgeDraft]);

  // --- Knowledge file chip helpers (sandbox-only) -------------------------
  const removeKnowledgeFile = useCallback((path: string) => {
    if (!forgeDraft?.knowledge) return;
    updateForgeDraft({
      knowledge: forgeDraft.knowledge.filter((f) => f.path !== path),
    });
  }, [forgeDraft, updateForgeDraft]);

  // --- Avatar emoji randomiser -------------------------------------------
  const randomiseEmoji = useCallback(() => {
    const choice = AVATAR_EMOJI_POOL[Math.floor(Math.random() * AVATAR_EMOJI_POOL.length)];
    updateForgeDraft({ emoji: choice });
  }, [updateForgeDraft]);

  // --- Collapsible sections ---------------------------------------------
  const [showPersonality, setShowPersonality] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Derived: short preview of the ROLE.md body for the collapsed state
  const personalityPreview = useMemo(() => {
    const body = forgeDraft?.roleBody ?? "";
    // Strip leading markdown headings + pick the first meaningful line
    const lines = body
      .split("\n")
      .map((l) => l.replace(/^#+\s*/, "").trim())
      .filter(Boolean);
    const first = lines[0] ?? "";
    return first.length > 90 ? first.slice(0, 90) + "..." : first;
  }, [forgeDraft?.roleBody]);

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
      {/* Header -- subtle hand-drawn underline under the title to echo
          the Flowdown pane's pencil-sketch accent. */}
      <div className="flex items-center justify-between border-b border-border bg-card px-4 py-2.5">
        <div className="flex items-center gap-2">
          <span className="relative inline-flex items-baseline text-base font-semibold">
            Forge
            <svg
              aria-hidden
              viewBox="0 0 64 6"
              preserveAspectRatio="none"
              className="absolute left-0 right-0 -bottom-0.5 h-1 w-full opacity-40"
            >
              <path
                d="M1,3 C10,1 20,5 30,3 S50,1 63,3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.2"
                strokeLinecap="round"
              />
            </svg>
          </span>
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

      {/* Commit prompt banner (driven by `forge.commit_request` panel
          command). Dismiss after the user clicks Forge, or by clicking ×. */}
      {commitPrompt && (
        <div className="border-b border-primary/30 bg-primary/5 px-4 py-2 flex items-center gap-2 text-xs">
          <span className="flex-1 text-foreground/90">{commitPrompt}</span>
          <button
            onClick={() => setCommitPrompt(null)}
            className="p-1 rounded hover:bg-accent text-muted-foreground"
            title="Dismiss"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Body -- profile-card layout. Headline area (avatar + title + name +
          purpose) dominates; personality + advanced live in expanders. The
          idea is the operator sees a tidy card, not a data-entry form. */}
      <div className="flex-1 overflow-y-auto">
        {/* Headline: big avatar left, title + name + inline purpose right */}
        <div className="px-5 pt-5 pb-4 flex items-start gap-4">
          <button
            onClick={randomiseEmoji}
            className={`group relative w-20 h-20 rounded-2xl border-2 border-dashed bg-muted/30 flex items-center justify-center text-4xl transition-all shrink-0 ${
              highlightedSection === "identity"
                ? "border-primary animate-pulse"
                : "border-border hover:border-primary"
            }`}
            title="Shuffle the avatar emoji"
          >
            <span className="leading-none select-none">{forgeDraft.emoji || "\u{1F916}"}</span>
            <span className="absolute -bottom-1 -right-1 w-5 h-5 rounded-full bg-background border border-border flex items-center justify-center text-muted-foreground group-hover:text-primary">
              <Shuffle className="w-2.5 h-2.5" />
            </span>
          </button>

          <div className="flex-1 min-w-0 space-y-2">
            <div className={sectionClasses("title")}>
              <input
                value={forgeDraft.title}
                onChange={(e) => updateForgeDraft({ title: e.target.value })}
                placeholder="Role -- e.g. Coder"
                aria-label="Role"
                className="w-full text-xl font-semibold bg-transparent border-0 border-b border-transparent hover:border-border focus:border-primary focus:outline-none px-0 py-0.5 transition-colors placeholder:text-muted-foreground/60"
              />
              {renderSuggestion("title")}
            </div>
            <div className={sectionClasses("name")}>
              <input
                value={forgeDraft.name}
                onChange={(e) => updateForgeDraft({ name: e.target.value })}
                placeholder="Give them a name (optional)"
                aria-label="Name"
                className="w-full text-sm bg-transparent border-0 border-b border-transparent hover:border-border focus:border-primary focus:outline-none px-0 py-0.5 text-muted-foreground transition-colors placeholder:text-muted-foreground/60"
              />
              {renderSuggestion("name")}
            </div>
          </div>
        </div>

        {/* Sandbox pill -- single, clear toggle */}
        <div className="px-5 pb-4">
          <button
            onClick={() => updateForgeDraft({ sandbox: !forgeDraft.sandbox })}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border transition-colors ${
              forgeDraft.sandbox
                ? "bg-amber-50 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200"
                : "bg-accent/40 border-border text-muted-foreground hover:bg-accent"
            }`}
            title={
              forgeDraft.sandbox
                ? "Customer-facing agent. Click to switch to internal mode."
                : "Internal agent (you and your operators). Click if external users will message this agent."
            }
          >
            <Shield className="w-3 h-3" />
            {forgeDraft.sandbox ? "Customer-facing" : "Internal"}
          </button>
        </div>

        {/* Purpose: single paragraph, always visible */}
        <div className={`px-5 pb-4 ${sectionClasses("purpose")}`}>
          <label className="block text-[11px] uppercase tracking-wider text-muted-foreground mb-1">What they do</label>
          <textarea
            value={forgeDraft.description}
            onChange={(e) => updateForgeDraft({ description: e.target.value })}
            rows={2}
            placeholder="One or two sentences -- what this agent is good at."
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm resize-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          {renderSuggestion("description")}
        </div>

        {/* Personality -- collapsed by default, shows first-line preview */}
        <div className={`border-t border-border ${sectionClasses("personality")}`}>
          <button
            onClick={() => setShowPersonality((v) => !v)}
            className="w-full flex items-center gap-2 px-5 py-3 hover:bg-accent/30 transition-colors"
          >
            {showPersonality ? (
              <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />
            )}
            <span className="text-sm font-medium flex-1 text-left">Personality</span>
            {!showPersonality && personalityPreview && (
              <span className="text-xs text-muted-foreground truncate max-w-[200px]">
                {personalityPreview}
              </span>
            )}
          </button>
          {showPersonality && (
            <div className="px-5 pb-4">
              <textarea
                value={forgeDraft.roleBody}
                onChange={(e) => updateForgeDraft({ roleBody: e.target.value })}
                rows={12}
                placeholder="# Role..."
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-mono resize-y focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              {renderSuggestion("roleBody")}
            </div>
          )}
        </div>

        {/* Sandbox-only: Channel (matters to operators, keep visible) */}
        {forgeDraft.sandbox && (
          <div className={`px-5 py-3 border-t border-border ${sectionClasses("channel")}`}>
            <label className="block text-[11px] uppercase tracking-wider text-muted-foreground mb-1">Channel</label>
            <input
              value={forgeDraft.channel ?? ""}
              onChange={(e) => updateForgeDraft({ channel: e.target.value })}
              placeholder="telegram, whatsapp, email, web..."
              className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            {renderSuggestion("channel")}
          </div>
        )}

        {/* Advanced -- everything technical lives here */}
        <div className="border-t border-border">
          <button
            onClick={() => setShowAdvanced((v) => !v)}
            className="w-full flex items-center gap-2 px-5 py-3 hover:bg-accent/30 transition-colors"
          >
            {showAdvanced ? (
              <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />
            )}
            <span className="text-sm font-medium flex-1 text-left">Advanced</span>
            <span className="text-[11px] text-muted-foreground">
              ID, skills{forgeDraft.sandbox ? ", knowledge, owner" : ""}
            </span>
          </button>

          {showAdvanced && (
            <div className="px-5 pb-4 space-y-4 bg-muted/20">
              <div className={`pt-3 ${sectionClasses("identity")}`}>
                <label className="block text-[11px] uppercase tracking-wider text-muted-foreground mb-1">
                  Agent ID
                </label>
                <input
                  value={forgeDraft.id}
                  onChange={(e) => updateForgeDraft({ id: e.target.value })}
                  placeholder="auto-derived from role + name"
                  className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-xs font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
                <p className="mt-1 text-[10px] text-muted-foreground">
                  Stable routing key. Can't change after creation. Usually leave as-is.
                </p>
                {renderSuggestion("id")}
              </div>

              <div className={sectionClasses("skills")}>
                <label className="block text-[11px] uppercase tracking-wider text-muted-foreground mb-1">
                  Skills
                </label>
                <div className="flex flex-wrap gap-1.5 min-h-[28px]">
                  {(forgeDraft.skills.forceLoaded ?? []).map((skill) => (
                    <button
                      key={skill}
                      onClick={() => removeSkill(skill)}
                      className="group inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-accent/70 hover:bg-destructive/10 text-xs font-mono border border-border transition-colors"
                      title={`Remove ${skill}`}
                    >
                      <span>{skill}</span>
                      <X className="w-3 h-3 opacity-40 group-hover:opacity-100 group-hover:text-destructive" />
                    </button>
                  ))}
                  {(forgeDraft.skills.forceLoaded ?? []).length === 0 && (
                    <span className="text-[11px] text-muted-foreground italic">
                      Template defaults apply. Add a skill to override.
                    </span>
                  )}
                </div>
                <div className="mt-2 flex items-center gap-1.5">
                  <input
                    value={newSkill}
                    onChange={(e) => setNewSkill(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addSkill(newSkill);
                      }
                    }}
                    placeholder="skill name"
                    className="flex-1 rounded-md border border-input bg-background px-2 py-1 text-xs font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <button
                    onClick={() => addSkill(newSkill)}
                    disabled={!newSkill.trim()}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-accent hover:bg-accent/80 text-xs disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Plus className="w-3 h-3" />
                    Add
                  </button>
                </div>
              </div>

              {forgeDraft.sandbox && (
                <>
                  <div className={sectionClasses("owner")}>
                    <label className="block text-[11px] uppercase tracking-wider text-muted-foreground mb-1">
                      Owner
                    </label>
                    <input
                      value={forgeDraft.owner ?? "main"}
                      onChange={(e) => updateForgeDraft({ owner: e.target.value })}
                      placeholder="main"
                      className="w-full rounded-md border border-input bg-background px-3 py-1.5 text-xs font-mono focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    <p className="mt-1 text-[10px] text-muted-foreground">
                      Agent that reviews this one's SUGGESTIONS.
                    </p>
                    {renderSuggestion("owner")}
                  </div>

                  <div className={sectionClasses("knowledge")}>
                    <label className="block text-[11px] uppercase tracking-wider text-muted-foreground mb-1">
                      Knowledge
                    </label>
                    <div className="flex flex-wrap gap-1.5 min-h-[28px]">
                      {(forgeDraft.knowledge ?? []).map((file) => (
                        <button
                          key={file.path}
                          onClick={() => removeKnowledgeFile(file.path)}
                          className="group inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/30 hover:bg-destructive/10 text-xs border border-amber-200 dark:border-amber-800/50 transition-colors"
                          title={`Remove ${file.path}`}
                        >
                          <span className="font-mono">{file.path.replace(/^KNOWLEDGE\//, "")}</span>
                          <X className="w-3 h-3 opacity-40 group-hover:opacity-100 group-hover:text-destructive" />
                        </button>
                      ))}
                      {(!forgeDraft.knowledge || forgeDraft.knowledge.length === 0) && (
                        <span className="text-[11px] text-muted-foreground italic">
                          None. Add after creation via the workspace.
                        </span>
                      )}
                    </div>
                  </div>

                  {forgeDraft.tools && forgeDraft.tools.length > 0 && (
                    <div className={sectionClasses("tools")}>
                      <label className="block text-[11px] uppercase tracking-wider text-muted-foreground mb-1">
                        Tools
                      </label>
                      <div className="text-[11px] text-muted-foreground">
                        {forgeDraft.tools.length} pending tool{forgeDraft.tools.length === 1 ? "" : "s"} -- main walks you through installing these.
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Forge button -- subtle ring when ready so the operator sees it
          becomes active. */}
      <div className="border-t border-border bg-card px-4 py-3">
        <button
          onClick={handleForge}
          disabled={!canForge || forging}
          className={`w-full inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-all disabled:opacity-50 disabled:cursor-not-allowed ${
            canForge && !forging ? "shadow-md shadow-primary/20 ring-1 ring-primary/30" : ""
          }`}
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

