import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { Brain, Hash, MessageSquare, Settings, Zap } from "lucide-react";

// ---------------------------------------------------------------------------
// Static command catalog (v1 -- curated list of commonly used commands)
// ---------------------------------------------------------------------------

interface SlashCommand {
  command: string;
  description: string;
  category: "session" | "model" | "tools" | "info";
  /** If true, the command is inserted as a standalone message (no extra text). */
  standalone?: boolean;
  /**
   * Offered in a chat on a coding harness too. The rest are about Arc's own run (its compaction, effort, tools, usage
   * and skills), which a harness keeps for itself; `/model` there changes the harness's model, checked against the
   * chat's list (runtime `auto-reply/reply/directive-handling.harness-model.ts`).
   */
  harness?: true;
}

const COMMANDS: SlashCommand[] = [
  // Session
  { command: "/stop", description: "Stop the current response", category: "session", standalone: true, harness: true },
  { command: "/compact", description: "Compact conversation context", category: "session", standalone: true },

  // Model
  { command: "/model", description: "Show or switch model", category: "model", harness: true },
  { command: "/think", description: "Set effort (off…high/xhigh/max/adaptive — model dependent)", category: "model", harness: true },
  { command: "/fast", description: "Toggle fast mode (on/off)", category: "model" },
  { command: "/reasoning", description: "Toggle reasoning output (on/off/stream)", category: "model" },

  // Tools
  { command: "/verbose", description: "Toggle verbose output (on/full/off)", category: "tools" },
  { command: "/elevated", description: "Toggle elevated mode (on/off/ask)", category: "tools" },
  { command: "/usage", description: "Show token usage (off/tokens/full/cost)", category: "tools" },

  // Info
  { command: "/status", description: "Show current conversation status", category: "info", standalone: true },
  { command: "/commands", description: "List all commands", category: "info", standalone: true },
  { command: "/context", description: "Show context usage", category: "info", standalone: true },
  { command: "/whoami", description: "Show your sender identity", category: "info", standalone: true, harness: true },
  { command: "/skill", description: "Run a skill by name", category: "tools" },
];

/** The commands the palette offers: all of them, or in a chat on a coding harness those that apply there. */
export function slashCommandsFor(harnessChat: boolean): readonly SlashCommand[] {
  return harnessChat ? COMMANDS.filter((command) => command.harness) : COMMANDS;
}

const CATEGORY_LABELS: Record<string, string> = {
  session: "Conversation",
  model: "Model",
  tools: "Tools",
  info: "Info",
};

const CATEGORY_ICONS: Record<string, typeof Zap> = {
  session: MessageSquare,
  model: Brain,
  tools: Settings,
  info: Hash,
};

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/**
 * Floating command palette that appears when the user types `/` at the
 * beginning of the composer input. Must be rendered inside the Composer
 * so it can find the textarea via DOM traversal. In a chat on a coding harness
 * (`harnessChat`) it offers only the commands that apply there.
 */
export function SlashCommandPalette({ harnessChat = false }: { harnessChat?: boolean } = {}) {
  const [visible, setVisible] = useState(false);
  const [filter, setFilter] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const paletteRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Find the composer textarea on mount
  useEffect(() => {
    // The ComposerPrimitive.Input renders a textarea inside ComposerPrimitive.Root
    const findTextarea = () => {
      const el = paletteRef.current?.closest("[class*='ComposerRoot'], [class*='rounded-lg']");
      return el?.querySelector("textarea") ?? document.querySelector("[class*='composer'] textarea") ?? null;
    };
    // Retry briefly in case React hasn't rendered yet
    const t = setTimeout(() => {
      textareaRef.current = findTextarea();
    }, 100);
    return () => clearTimeout(t);
  }, []);

  const filtered = useMemo(() => {
    const offered = slashCommandsFor(harnessChat);
    if (!filter) return offered;
    const q = filter.toLowerCase();
    return offered.filter(
      (c) =>
        c.command.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q),
    );
  }, [filter, harnessChat]);

  // Group by category
  const grouped = useMemo(() => {
    const map = new Map<string, SlashCommand[]>();
    for (const cmd of filtered) {
      const group = map.get(cmd.category) ?? [];
      group.push(cmd);
      map.set(cmd.category, group);
    }
    return map;
  }, [filtered]);

  // Flat list for keyboard navigation
  const flatList = useMemo(() => {
    const items: SlashCommand[] = [];
    for (const [, cmds] of grouped) items.push(...cmds);
    return items;
  }, [grouped]);

  const insertCommand = useCallback((cmd: SlashCommand) => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    // Replace the current `/...` text with the command
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype, "value",
    )?.set;

    if (nativeInputValueSetter) {
      nativeInputValueSetter.call(textarea, cmd.command + " ");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }
    textarea.focus();
    setVisible(false);
    setFilter("");
    setSelectedIndex(0);
  }, []);

  // Listen for input changes on the textarea
  useEffect(() => {
    const handleInput = (e: Event) => {
      const target = e.target as HTMLTextAreaElement;
      const val = target.value;

      if (val.startsWith("/")) {
        const afterSlash = val.slice(1).split(/\s/)[0] ?? "";
        setFilter("/" + afterSlash);
        setVisible(true);
        setSelectedIndex(0);
      } else {
        setVisible(false);
        setFilter("");
      }
    };

    // Poll for textarea since it might not exist immediately
    const interval = setInterval(() => {
      if (textareaRef.current) {
        clearInterval(interval);
        return;
      }
      const el = paletteRef.current?.closest("[class*='rounded-lg']");
      const ta = el?.querySelector("textarea") ?? null;
      if (ta) {
        textareaRef.current = ta as HTMLTextAreaElement;
        clearInterval(interval);
      }
    }, 200);

    const attach = () => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.addEventListener("input", handleInput);
      return () => ta.removeEventListener("input", handleInput);
    };

    // Try attaching now, retry if textarea not found
    let cleanup = attach();
    if (!cleanup) {
      const retryInterval = setInterval(() => {
        cleanup = attach();
        if (cleanup) clearInterval(retryInterval);
      }, 200);
      const timeout = setTimeout(() => clearInterval(retryInterval), 5000);
      return () => {
        clearInterval(retryInterval);
        clearTimeout(timeout);
        cleanup?.();
      };
    }

    return () => {
      clearInterval(interval);
      cleanup?.();
    };
  }, []);

  // Keyboard navigation
  useEffect(() => {
    if (!visible) return;

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((i) => Math.min(i + 1, flatList.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((i) => Math.max(i - 1, 0));
      } else if (e.key === "Tab" || e.key === "Enter") {
        // Only autocomplete if the user hasn't started typing arguments yet.
        // Once there's a space (e.g. "/verbose on"), let Enter submit normally.
        const val = textareaRef.current?.value ?? "";
        if (!val.includes(" ") && flatList[selectedIndex]) {
          e.preventDefault();
          insertCommand(flatList[selectedIndex]);
        }
      } else if (e.key === "Escape") {
        setVisible(false);
      }
    };

    window.addEventListener("keydown", handleKey, true);
    return () => window.removeEventListener("keydown", handleKey, true);
  }, [visible, selectedIndex, flatList, insertCommand]);

  // Track cumulative index for highlighting
  let cumulativeIndex = 0;

  return (
    <div ref={paletteRef} className="relative">
      {visible && flatList.length > 0 && (
        <div className="absolute bottom-full left-0 right-0 mb-1 z-50 bg-card border border-border rounded-lg shadow-lg max-h-64 overflow-y-auto">
          {[...grouped.entries()].map(([category, cmds]) => {
            const Icon = CATEGORY_ICONS[category] ?? Hash;
            const startIdx = cumulativeIndex;
            cumulativeIndex += cmds.length;
            return (
              <div key={category}>
                <div className="flex items-center gap-1.5 px-3 pt-2 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground/60 font-semibold">
                  <Icon className="w-3 h-3" />
                  {CATEGORY_LABELS[category] ?? category}
                </div>
                {cmds.map((cmd, i) => {
                  const flatIdx = startIdx + i;
                  return (
                    <button
                      key={cmd.command}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        insertCommand(cmd);
                      }}
                      onMouseEnter={() => setSelectedIndex(flatIdx)}
                      className={`w-full flex items-center gap-3 px-3 py-1.5 text-left transition-colors ${
                        flatIdx === selectedIndex ? "bg-accent" : "hover:bg-accent"
                      }`}
                    >
                      <span className="text-sm font-mono text-foreground">{cmd.command}</span>
                      <span className="text-xs text-muted-foreground truncate">{cmd.description}</span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
