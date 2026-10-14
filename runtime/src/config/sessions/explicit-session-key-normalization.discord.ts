/**
 * Discord's explicit session-key normalisation: a direct chat addressed by a
 * `discord:dm:` or a phantom `discord:channel:<sender>` key collapses onto the
 * canonical `discord:direct:<sender>` key.
 *
 * Core owns this because core is its only consumer (the explicit-session-key
 * dispatch table beside this file) and it is a pure string transform. Importing
 * it from the discord extension put a channel extension in the graph of every
 * sessions seam (`player-one/plugin-sdk/player-one-sessions`, `player-one-session-files`), and
 * a load-time registry would answer differently while the discord plugin is not
 * loaded, where this answers the same in every state.
 */
type DiscordSessionKeyContext = {
  ChatType?: string;
  From?: string;
  SenderId?: string;
};

function normalizeDiscordChatType(raw?: string): "direct" | "group" | "channel" | undefined {
  const normalized = (raw ?? "").trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === "dm") {
    return "direct";
  }
  if (normalized === "group" || normalized === "channel" || normalized === "direct") {
    return normalized;
  }
  return undefined;
}

export function normalizeExplicitDiscordSessionKey(sessionKey: string, ctx: DiscordSessionKeyContext): string {
  let normalized = sessionKey.trim().toLowerCase();
  if (normalizeDiscordChatType(ctx.ChatType) !== "direct") {
    return normalized;
  }

  normalized = normalized.replace(/^(discord:)dm:/, "$1direct:");
  normalized = normalized.replace(/^(agent:[^:]+:discord:)dm:/, "$1direct:");
  const match = normalized.match(/^((?:agent:[^:]+:)?)discord:channel:([^:]+)$/);
  if (!match) {
    return normalized;
  }

  const from = (ctx.From ?? "").trim().toLowerCase();
  const senderId = (ctx.SenderId ?? "").trim().toLowerCase();
  const fromDiscordId =
    from.startsWith("discord:") && !from.includes(":channel:") && !from.includes(":group:")
      ? from.slice("discord:".length)
      : "";
  const directId = senderId || fromDiscordId;
  return directId && directId === match[2] ? `${match[1]}discord:direct:${match[2]}` : normalized;
}
