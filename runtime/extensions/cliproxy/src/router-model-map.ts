import type { RouterModelMapEntry } from "player-one/plugin-sdk/router-provider";
import { splitCanonicalRef } from "player-one/plugin-sdk/router-model-map";

// The mapping engine lives behind `player-one/plugin-sdk/router-model-map`, shared with every router provider; this
// file keeps the CLIProxyAPI-only alias export and the names this extension's callers already use.
export {
  operatorRouterModelMapPath,
  parseRouterModelMapConfig,
  readOperatorRouterModelMap,
  resolveRouterModelMapping,
  splitCanonicalRef,
  stripEffortFromModelName,
  stripRouterThinkingSuffix,
  type RouterCanonicalModelRow,
  type RouterCatalogueLookup,
  type RouterIdentityHint,
} from "player-one/plugin-sdk/router-model-map";

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

/**
 * Pure outbound alias exporter (plan.md §3.3): emits CLIProxyAPI `models` /
 * `oauth-model-alias` YAML entries aligning upstream router ids to Arc's
 * canonical model ids.
 */
export function exportCliProxyModelAliases(
  entries: readonly Pick<RouterModelMapEntry, "routerId" | "canonical">[],
): string {
  const grouped = new Map<string, Array<{ name: string; alias: string }>>();
  for (const entry of entries) {
    const parsed = splitCanonicalRef(entry.canonical);
    if (!parsed) {
      continue;
    }
    const list = grouped.get(parsed.provider) ?? [];
    list.push({ name: entry.routerId.trim(), alias: parsed.modelId });
    grouped.set(parsed.provider, list);
  }
  const lines: string[] = ["oauth-model-alias:"];
  const providers = [...grouped.keys()].toSorted((a, b) => a.localeCompare(b));
  for (const provider of providers) {
    lines.push(`  ${provider}:`);
    const rows = (grouped.get(provider) ?? []).toSorted((a, b) => a.name.localeCompare(b.name));
    for (const row of rows) {
      lines.push(`    - name: ${yamlQuote(row.name)}`);
      lines.push(`      alias: ${yamlQuote(row.alias)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
