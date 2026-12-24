// An agent's card is linked to its agent by a contact channel whose address is
// the agent's id. When an import gives the agent another id here, the link in
// the Main contact list follows it.

import { AGENT_CARD_CHANNEL } from "../flowdown/runtime/agent-card-names.js";
import { textFromUnknown } from "../shared/unknown-text.js";
import { mappedId } from "./apply-fs.js";
import type { ApplyContext } from "./apply-types.js";

type ChannelRow = Record<string, unknown>;

/**
 * The list's channels with every agent link naming the agent's id on this
 * instance. A list holds one link per agent, so when a mapped agent lands on an
 * id another card of the bundle is linked to, the mapped agent's card has it
 * and the other card keeps no link.
 */
export function withMappedAgentLinks(
  channels: readonly ChannelRow[],
  ctx: Pick<ApplyContext, "entityIdMap">,
): ChannelRow[] {
  const targetOf = (row: ChannelRow): { source: string; target: string } | null => {
    if (row.channel !== AGENT_CARD_CHANNEL) {
      return null;
    }
    const source = textFromUnknown(row.address ?? "");
    return { source, target: mappedId(ctx, "agent", source) ?? source };
  };
  const movedTo = new Set<string>();
  for (const row of channels) {
    const link = targetOf(row);
    if (link && link.target !== link.source) {
      movedTo.add(link.target);
    }
  }
  const linked = new Set<string>();
  return channels.flatMap((row) => {
    const link = targetOf(row);
    if (!link || (link.target === link.source && !movedTo.has(link.target))) {
      return [row];
    }
    if (link.target === link.source || linked.has(link.target)) {
      return [];
    }
    linked.add(link.target);
    return [{ ...row, address: link.target }];
  });
}
