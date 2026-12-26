/**
 * The `models` tool's voice actions, over the loopback like the rest of the
 * tool, so the tool and the Voice Models page read one answer:
 *
 * - `reorder`: the order of the Speech (`spoken-replies`), Transcription
 *   (`transcription`), Realtime or Listening on calls list, as a drag on the
 *   page writes it. It moves rows within
 *   Used automatically only: a row below the line is used only when picked,
 *   and moving one up can bill, so that stays the operator's on the page.
 * - `voice`: what an agent's voice takes for each use and the level that
 *   decided it (`voice.config.get` with `route`, the voice resolver's explain),
 *   with the Transcription list's first row for voice notes.
 */

import { isBillingPhrase, phraseCanBill } from "../../canon/billing-phrase.js";
import { ROUTING_KIND_LABELS } from "../../canon/routing-kinds.js";
import { withLoopbackGateway } from "../../gateway/loopback/client.js";
import type { ModelPurposesPayload } from "../../gateway/server-methods/model-purposes.js";
import type { AgentVoiceExplanation } from "../../voice/resolver/explain.js";
import { turnedOffRefusal } from "../routing/kind-resolver.js";
import { kindListsOf, LIVE_CALLS_RETIRED, purposesCaller } from "./models-kinds.js";

/**
 * What Listening on calls decides beyond calls, said the same here and on Admin > Voice > Services, where one
 * choice, "Service for voice notes and dictation", puts a provider first on this list and on Transcription models.
 */
export const CALL_LISTENING_SERVICE_NOTE =
  'Live dictation in the chat box listens with this list too, and so does a chained call; voice notes and recordings follow the Transcription models list (kind=transcription) instead. One service for both: reorder each list with that provider\'s row first, or the operator picks it on Admin > Voice > Services, "Service for voice notes and dictation".';

/** What Transcription decides, and the list to reorder as well when dictation should use the same service. */
export const TRANSCRIPTION_SERVICE_NOTE =
  "Voice notes and recordings follow this list; live dictation and chained calls listen with Listening on calls (kind=call-listening) instead, so reorder that one too to put both on one service.";

/**
 * The lists `reorder` writes: Speech, whose rows are providers, and Transcription, Realtime and Listening on calls,
 * whose rows are `provider/model`.
 */
export const REORDERABLE_KINDS = ["spoken-replies", "transcription", "realtime", "call-listening"] as const;
type ReorderableKind = (typeof REORDERABLE_KINDS)[number];

/** What a list's new order applies from. */
const APPLIES_FROM: Readonly<Record<ReorderableKind, string>> = {
  "spoken-replies": "reply",
  transcription: "voice note",
  realtime: "call",
  "call-listening": "call",
};

/** What a list decides beyond its own name, for the lists that share a service. */
const SERVICE_NOTES: Partial<Record<ReorderableKind, string>> = {
  transcription: TRANSCRIPTION_SERVICE_NOTE,
  "call-listening": CALL_LISTENING_SERVICE_NOTE,
};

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
  if (kind === "live-voice") {
    return err("list_retired", LIVE_CALLS_RETIRED);
  }
  if (!isReorderableKind(kind)) {
    return err(
      "invalid_kind",
      `reorder takes kind, one of ${REORDERABLE_KINDS.join(", ")} (Speech, Transcription, Realtime or Listening on calls).`,
    );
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
    const serviceNote = SERVICE_NOTES[kind];
    // Transcription has no voice of an agent's own to say goes its own way.
    const ownVoiceNote =
      kind === "transcription"
        ? ""
        : " An agent with a voice of its own does not follow it (voice(action=explain, agent=<id>) says who does).";
    return ok({
      kind,
      order,
      note: `${label} now tries ${order.join(", ")}, first first, from the next ${APPLIES_FROM[kind]}.${ownVoiceNote}${
        serviceNote ? ` ${serviceNote}` : ""
      }${bills ? ` ${order[0]} can add to a bill: tell the operator.` : ""}`,
    });
  });
}

/** What the `voice` read says of each level. */
const LEVEL_WORDS =
  "decidedBy, highest first: request = named by the call itself; agent = the agent's own voice (voice set_voice; clear_voice clears it), and on a realtime call its Realtime with (voice set_voice realtimeProvider; clear_voice setting realtime-with); call-mode = the agent's own call mode ran the call realtime (When you call it on Admin > Voice; voice set_voice callMode); call = a reconnect stays on its call's choice; list = the order on Admin > Voice > Services for that use; config = the installation's call mode ran the call realtime, or a transcriber the config names or one on this machine ran before the list.";

/**
 * The Transcription list row to name in the top-level `transcription` summary: taken from the turn-judged
 * `voice.config.get` answer when present, so the summary never contradicts refused rows with an unjudged
 * `models.purposes` row (T-1207, Roll 92).
 */
function summaryTranscriberModel(
  route: AgentVoiceExplanation,
  purposes: ModelPurposesPayload | undefined,
): string | undefined {
  const routable = purposes?.purposes?.transcription?.lists?.routable;
  const answer = route.answers?.transcription;
  if (!answer) {
    return routable?.find((row) => row.usable)?.key;
  }
  const step = answer.steps[0];
  if (!step?.provider) {
    return undefined;
  }
  if (step.model) {
    return `${step.provider}/${step.model}`;
  }
  const provider = step.provider.toLowerCase();
  return routable?.find((row) => row.usable && row.provider.toLowerCase() === provider)?.key ?? step.provider;
}

/** `voice`: what the agent's voice takes for voice notes, spoken replies and calls, and why. */
export async function executeVoiceRoute(agentId: string, callerSessionKey?: string, callerRunId?: string) {
  return withLoopbackGateway(async (client) => {
    const [voice, purposes] = await Promise.all([
      // The loopback is a connection of its own, so the run's turn does not reach the handler: it names the calling
      // session and live run, which the handler judges as that run's turn (`resolveCallerTurnUseContext`, T-1207).
      client.request<{ route?: AgentVoiceExplanation }>("voice.config.get", {
        agentId,
        route: true,
        ...(callerSessionKey ? { callerSessionKey } : {}),
        ...(callerRunId ? { callerRunId } : {}),
      }),
      client.request<ModelPurposesPayload>("models.purposes", { ...purposesCaller(callerSessionKey, callerRunId) }),
    ]);
    const route = voice?.route;
    if (!route) {
      return err("voice_unavailable", "This runtime does not answer an agent's voice route.");
    }
    const transcription = purposes?.purposes?.transcription;
    const firstTranscriber = summaryTranscriberModel(route, purposes);
    const local = route.answers?.transcription?.steps[0];
    return ok({
      agentId: route.agentId,
      ownVoice: route.ownVoice,
      transcription:
        local?.decidedBy === "config" && local.fixed
          ? { decidedBy: "config", note: `A transcriber on this machine (${local.provider}) takes every voice note.` }
          : transcription?.custom
            ? { decidedBy: "config", note: "Command-line transcribers in tools.media.audio run before the list." }
            : { decidedBy: "list", ...(firstTranscriber ? { model: firstTranscriber } : {}) },
      speech: route.speech,
      call: route.call,
      // Every function's full answer from the voice resolver: each step's provider, model, voice, the level that
      // decided it, whether it is fixed or fails over, and the rows it passed by.
      ...(route.answers ? { answers: route.answers } : {}),
      note: `transcription = voice notes, recordings and audio attachments; speech = spoken replies (in the agent's own voice on its provider, as its calls); call = a live call started from a chat (listensWith, speaksWith, and realtime, the realtime model and voice, when one runs the call); answers = every function (spoken-reply, audio-say, narration, phone-speech, transcription, call). ${LEVEL_WORDS}`,
    });
  });
}
