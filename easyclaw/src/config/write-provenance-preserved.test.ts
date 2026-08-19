import { describe, expect, it } from "vitest";
import { setAccountEnabledInConfigSection } from "../channels/plugins/config-helpers.js";
import { applyAgentConfig, pruneAgentConfig } from "../commands/agents.config.js";
import { applyAgentBindings, removeAgentBindings } from "../commands/agents.bindings.js";
import { applyWizardMetadata } from "../commands/onboard-helpers.js";
import { enableInternalHookEntries } from "../cli/plugins-command-helpers.js";
import { enablePluginInConfig } from "../plugins/enable.js";
import { setPluginEnabledInConfig } from "../plugins/toggle-config.js";
import type { OpenClawConfig } from "./types.js";
import {
  canonicalizeConfigPathSync,
  registerConfigSourceLineage,
  resolveConfigWriteBaseline,
  type ConfigSourceIdentity,
} from "./write-transaction.js";

/**
 * A `writeConfigFile` caller that passes no explicit baseline is safe only if
 * provenance survives every transform between the read and the write. Many CLI
 * call sites rely on exactly that, and their safety is currently a fact about
 * these helpers' bodies rather than anything the call sites state or the type
 * system enforces: each happens to return a root spread, which carries the
 * identity symbol along. Nothing promised that.
 *
 * So this asserts the PROPERTY, not the implementation. A helper that clones
 * and re-inherits its lineage passes; a helper that starts cloning without
 * re-inheriting fails here, by name, at the moment someone changes it -- rather
 * than surfacing weeks later as a config write refused on a fresh instance.
 *
 * Not covered, and known:
 *
 * - `buildConfigWithHookEnabled` (`cli/hooks-cli.ts`) is not exported, so the
 *   two writes at `hooks-cli.ts:429,440` depend on a helper this cannot reach.
 *   Export it, or drive it through its command, if that pair ever needs cover.
 * - `setAccountEnabledInConfigSection` below is the SHARED factory. Channel
 *   callers reach it through the adapter method `plugin.config.setAccountEnabled`,
 *   and a channel may override that instead -- feishu does. Covering overrides
 *   from here would mean iterating registered channel adapters, which drags the
 *   channel extensions into core's import graph, so feishu is covered in its own
 *   lane (`extensions/feishu/src/channel.write-provenance.test.ts`). A NEW
 *   channel override needs the same, and this guard will not tell you.
 *
 * Failing here means: whatever you just changed drops write provenance. Either
 * keep returning a projection of the input, or call `inheritConfigSourceLineage`
 * on the way out. Do NOT "fix" the affected writer by reading a fresh baseline
 * at write time -- that pins the write to bytes nobody edited and silently
 * defeats the compare-and-swap (#439).
 */

const CONFIG_PATH = "/tmp/openclaw-provenance-probe/openclaw.json";

function trackedConfig(): OpenClawConfig {
  const cfg = {
    agents: { list: [{ id: "main" }] },
    channels: { telegram: { accounts: { main: { enabled: true } } } },
    plugins: { entries: { brave: { enabled: true } } },
  } as unknown as OpenClawConfig;
  const identity: ConfigSourceIdentity = {
    canonicalPath: canonicalizeConfigPathSync(CONFIG_PATH),
    exists: true,
    rootRawHash: "f18574c03e72b5de8913f0b934347d3c9118297fec45e71fabf5a540cb3c844d",
    includes: [],
    agentFilesMode: "off",
    agentFilesPresent: false,
    agentFilesHash: "eb4a836848f7cd22eb6bc19bdcb222519610843906cbbbecf1427f3592c8862f",
  };
  registerConfigSourceLineage(identity, cfg);
  return cfg;
}

function keepsProvenance(next: unknown): boolean {
  return (
    resolveConfigWriteBaseline({
      canonicalPath: canonicalizeConfigPathSync(CONFIG_PATH),
      candidate: next,
    }) !== null
  );
}

/** Each entry maps a helper to a call that exercises its normal path. */
const HELPERS: Array<{ name: string; apply: (cfg: OpenClawConfig) => unknown }> = [
  {
    name: "applyAgentBindings",
    apply: (cfg) =>
      applyAgentBindings(cfg, [{ agentId: "main", match: { channel: "telegram" } }] as never)
        .config,
  },
  {
    name: "removeAgentBindings",
    apply: (cfg) =>
      removeAgentBindings(cfg, [{ agentId: "main", match: { channel: "telegram" } }] as never)
        .config,
  },
  { name: "applyAgentConfig", apply: (cfg) => applyAgentConfig(cfg, { agentId: "probe" }) },
  { name: "pruneAgentConfig", apply: (cfg) => pruneAgentConfig(cfg, "main").config },
  {
    name: "setPluginEnabledInConfig",
    apply: (cfg) => setPluginEnabledInConfig(cfg, "brave", false),
  },
  {
    name: "setAccountEnabledInConfigSection",
    apply: (cfg) =>
      setAccountEnabledInConfigSection({
        cfg,
        sectionKey: "telegram",
        accountId: "main",
        enabled: false,
      }),
  },
  {
    name: "enablePluginInConfig",
    apply: (cfg) => enablePluginInConfig(cfg, "brave").config,
  },
  {
    name: "enableInternalHookEntries",
    apply: (cfg) => enableInternalHookEntries(cfg, ["probe-hook"]),
  },
  {
    name: "applyWizardMetadata",
    apply: (cfg) => applyWizardMetadata(cfg, { command: "probe", mode: "local" as never }),
  },
];

describe("config transform helpers preserve write provenance", () => {
  it("the probe itself tracks a config, so a pass means something", () => {
    expect(keepsProvenance(trackedConfig())).toBe(true);
    expect(keepsProvenance({ agents: {} })).toBe(false);
  });

  for (const helper of HELPERS) {
    it(`${helper.name} keeps the write baseline resolvable`, () => {
      expect(keepsProvenance(helper.apply(trackedConfig()))).toBe(true);
    });
  }
});
