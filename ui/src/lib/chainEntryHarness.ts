import { acpHarnessDisplayName } from "@/lib/acp-harness";
import {
  CHAIN_ENTRY_AUTO_HARNESS_TOKEN,
  CHAIN_ENTRY_HARNESSES,
  CHAIN_ENTRY_NATIVE_HARNESS,
  splitTrailingThinkingLevel,
  type ChainEntryHarness,
} from "@/lib/chainEntry";

export type RunOnChoice = typeof CHAIN_ENTRY_AUTO_HARNESS_TOKEN | ChainEntryHarness;

export interface RunOnOption {
  readonly id: RunOnChoice;
  /** Full option label in the Run on chooser. */
  readonly label: string;
  /** Compact label on row pills and collapsed rule badges. */
  readonly badgeLabel: string;
  /** Harness logo id for `HarnessLogo`, omitted for Auto and native Arc. */
  readonly logoId?: string;
  /** Short plain-language description of what this option names, when shown. */
  readonly note?: string;
}

const HARNESS_NOTES: Readonly<Record<ChainEntryHarness, string>> = {
  arc: "Native Arc chat, agents and tools",
  claude: "Claude Code coding harness",
  codex: "Codex coding harness",
  kimi: "Kimi Code coding harness",
  opencode: "OpenCode coding harness",
  copilot: "GitHub Copilot CLI coding harness",
  antigravity: "Antigravity CLI on a paired computer",
};

export const RUN_ON_AUTO_OPTION: RunOnOption = {
  id: CHAIN_ENTRY_AUTO_HARNESS_TOKEN,
  label: "Auto",
  badgeLabel: "Auto",
};

/**
 * Every Run on option offered in a rule entry: Auto first, then native Arc and
 * every canonical external harness id in `CHAIN_ENTRY_HARNESSES` order.
 * Data only (ids, labels, logos, and notes); model-to-harness compatibility is
 * owned by the runtime.
 */
export const RUN_ON_OPTIONS: readonly RunOnOption[] = [
  RUN_ON_AUTO_OPTION,
  ...CHAIN_ENTRY_HARNESSES.map((id): RunOnOption => {
    if (id === CHAIN_ENTRY_NATIVE_HARNESS) {
      return {
        id,
        label: "Arc (built-in)",
        badgeLabel: "Arc",
        note: HARNESS_NOTES[id],
      };
    }
    const displayName = acpHarnessDisplayName(id);
    return {
      id,
      label: displayName,
      badgeLabel: displayName,
      logoId: id,
      note: HARNESS_NOTES[id],
    };
  }),
];

/** Look up the Run on option for a parsed entry harness (`undefined` resolves to Auto). */
export function runOnOption(harness: ChainEntryHarness | undefined): RunOnOption {
  if (!harness) return RUN_ON_AUTO_OPTION;
  return RUN_ON_OPTIONS.find((opt) => opt.id === harness) ?? RUN_ON_AUTO_OPTION;
}

/**
 * Distinct named harnesses present across a chain, in order of first appearance.
 * Empty when every entry is Auto (no harness set).
 */
export function chainHarnesses(chain: readonly string[]): ChainEntryHarness[] {
  const seen = new Set<ChainEntryHarness>();
  const out: ChainEntryHarness[] = [];
  for (const raw of chain) {
    const { harness } = splitTrailingThinkingLevel(raw);
    if (harness && !seen.has(harness)) {
      seen.add(harness);
      out.push(harness);
    }
  }
  return out;
}
