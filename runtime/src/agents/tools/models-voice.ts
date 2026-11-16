/**
 * The `models` tool's voice actions, over the loopback like the rest of the
 * tool, so the tool and the Voice Models page read one answer:
 *
 * - `reorder`: the order of the Speech (`spoken-replies`) or Live calls
 *   (`live-voice`) list, as a drag on the page writes it. It moves rows within
 *   Used automatically only: a row below the line is used only when picked,
 *   and moving one up can bill, so that stays the operator's on the page.
 * - `voice`: what an agent's voice takes for each use and the level that
 *   decided it (`voice.config.get` with `route`, voice/agent-voice-route.ts),
 *   with the Transcription list's first row for voice notes.
 */

import { isBillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { ROUTING_KIND_LABELS } from "../../canon/routing-kinds.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import type { ModelPurposesPayload } from "../../gateway/server-methods/model-purposes.js";
import type { AgentVoiceRoute } from "../../voice/agent-voice-route.js";
import { turnedOffRefusal } from "../routing/kind-resolver.js";
import { kindListsOf } from "./models-kinds.js";

/** The lists `reorder` writes: the voice lists whose rows are providers. */
export const REORDERABLE_KINDS = ["spoken-replies", "live-voice"] as const;
type ReorderableKind = (typeof REORDERABLE_KINDS)[number];

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}
function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

function isReorderableKind(value: unknown): value is ReorderableKind {
  return typeof value === "string" && (REORDERABLE_KINDS as readonly string[]).includes(value);
}

/** `order` as the call gave it: an array of row keys, or one comma-separated string. */
function readOrder(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
  return raw.flatMap((entry) => (typeof entry === "string" && entry.trim() ? [entry.trim()] : []));
}

/** `reorder`: the rows named come first, in the order named; the other rows used automatically keep theirs after them. */
export async function executeReorder(params: Record<string, unknown>) {
  const kind = params.kind;
  if (!isReorderableKind(kind)) {
    return err("invalid_kind", `reorder takes kind, one of ${REORDERABLE_KINDS.join(", ")} (Speech or Live calls).`);
  }
  const named = readOrder(params.order);
  if (named.length === 0) {
    return err(
      "order_required",
      "reorder needs order: the list's row keys, first first, as models(action=list) gives them.",
    );
  }
  const label = ROUTING_KIND_LABELS[kind];
  return withLoopbackGateway(async (client) => {
    const lists = kindListsOf(await client.request<ModelPurposesPayload>("models.purposes", {}), kind);
    if (!lists) {
      return err("kind_unavailable", `This runtime does not answer the ${label} list.`);
    }
    const byKey = (rows: readonly { key: string }[], key: string) =>
      rows.find((row) => row.key.toLowerCase() === key.toLowerCase());
    const keys: string[] = [];
    for (const key of named) {
      const row = byKey(lists.routable, key);
      if (row) {
        keys.push(row.key);
        continue;
      }
      if (byKey(lists.off, key)) {
        return err("turned_off", `${turnedOffRefusal(kind, key)} Nothing was changed.`);
      }
      if (byKey(lists.notRoutable, key)) {
        return err(
          "not_routable",
          `${key} is below the line on ${label}: used only when picked. Moving it into the order can bill, so it is the operator's, with Use automatically on the row's options. Nothing was changed.`,
        );
      }
      const rows = [...lists.routable, ...lists.notRoutable].map((candidate) => candidate.key);
      return err(
        "unknown_row",
        `${key} is not a row of ${label}. Its rows: ${rows.join(", ") || "none"}. Nothing was changed.`,
      );
    }
    const order = [...new Set([...keys, ...lists.routable.map((row) => row.key)])];
    try {
      await client.request("routing.kind.order.set", { kind, order });
    } catch (error) {
      return err("models_failed", `${error instanceof Error ? error.message : String(error)} Nothing was changed.`);
    }
    const first = lists.routable.find((row) => row.key === order[0]);
    const bills = first && isBillingPhrase(first.billing) && phraseCanBill(first.billing);
    return ok({
      kind,
      order,
      note: `${label} now tries ${order.join(", ")}, first first, from the next ${kind === "live-voice" ? "call" : "reply"}. An agent with a voice of its own does not follow it (models(action=voice) says who does).${
        bills ? ` ${order[0]} can add to a bill: tell the operator.` : ""
      }`,
    });
  });
}

/** What the `voice` read says of each level. */
const LEVEL_WORDS =
  "decidedBy: agent = the agent's own voice (voice_setup set_voice; follow_lists clears it), list = the Voice Models list for that use, fast-voice = the agent's Fast voice switch (OpenAI Realtime), config = command-line transcribers in the config, which run before the list.";

/** `voice`: what the agent's voice takes for voice notes, spoken replies and calls, and why. */
export async function executeVoiceRoute(agentId: string) {
  return withLoopbackGateway(async (client) => {
    const [voice, purposes] = await Promise.all([
      client.request<{ route?: AgentVoiceRoute }>("voice.config.get", { agentId, route: true }),
      client.request<ModelPurposesPayload>("models.purposes", {}),
    ]);
    const route = voice?.route;
    if (!route) {
      return err("voice_unavailable", "This runtime does not answer an agent's voice route.");
    }
    const transcription = purposes?.purposes?.transcription;
    const firstTranscriber = transcription?.lists?.routable.find((row) => row.usable)?.key;
    return ok({
      agentId: route.agentId,
      ownVoice: route.ownVoice,
      transcription: transcription?.custom
        ? { decidedBy: "config", note: "Command-line transcribers in tools.media.audio run before the list." }
        : { decidedBy: "list", ...(firstTranscriber ? { model: firstTranscriber } : {}) },
      speech: route.speech,
      call: route.call,
      note: `transcription = voice notes, recordings and audio attachments; speech = spoken replies and audio_say; call = a live call started from a chat (listensWith, speaksWith, and fastVoice when it runs the call). ${LEVEL_WORDS}`,
    });
  });
}
