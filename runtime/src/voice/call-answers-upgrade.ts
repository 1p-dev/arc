import { getKnownProvider } from "../agents/providers/known-providers.js";
import type { KindOrder } from "../agents/routing/kind-resolver.js";
import type { PlayerOneConfig } from "../config/config.js";
import { callListeningPickKey, callListeningRows } from "./call-listening-kind.js";
import type { AgentVoiceConfig } from "./config.js";
import { chooseLiveVoiceProvider } from "./live-voice-kind.js";
import { hasOwnSpeakingVoice, hasOwnVoice } from "./own-voice.js";
import { inferListeningProvider } from "./resolver/call-listening.js";
import { inferVoiceProviderBy } from "./resolver/call-providers.js";
import { unnamedSpeechVoice, speaksWithoutANamedVoice } from "./unnamed-speech-voice.js";

/**
 * The upgrade that keeps every answer (voice routing plan, section 05), run once when phase 3's calls first boot.
 *
 * Before phase 3 a chained call listened on the provider it spoke on, and an agent with no voice of its own spoke on
 * the Live calls list's first. Now listening reads Listening on calls and speaking reads Speech's order. So, once:
 *
 * - a Live calls order the operator placed by hand seeds Listening on calls' order, each provider's pick row;
 * - an agent whose calls would now listen on another provider keeps the old one as its own "listens with"
 *   (`sttProvider`), which binds nothing but a call's listening;
 * - a speaking change cannot be kept without giving the agent a speech provider, which binds its spoken replies too
 *   (resolver/speech.ts `ownVoiceProvider`) and so would move them: for agents with no voice at all (Speech's order
 *   disagreeing with Live calls') and for an agent whose only voice settings were listening ones (a listening choice
 *   alone no longer counts as a voice), the notice says so instead.
 *
 * One bell notice says what was written and what could not be kept, an agent whose settings could not be written
 * included. The record (`done`) keeps the result, so a second boot changes nothing; a routing store that cannot be
 * read records nothing, so the next boot tries again. Decisions are pure; every read and write is in `deps`.
 */

export type CallAnswersRecord = {
  version: 1;
  done?: true;
  /** The notice's lines, until the bell has them. */
  pending: string[];
};

export type CallAnswersDeps = {
  cfg: PlayerOneConfig | undefined;
  agentIds: () => string[];
  readVoice: (agentId: string) => AgentVoiceConfig | null;
  writeVoice: (agentId: string, patch: Pick<AgentVoiceConfig, "sttProvider">) => void;
  /** Whether the routing store, which holds the lists' orders, can be read. */
  storeReadable: () => boolean;
  connected: () => string[];
  /** The orders before and after: Live calls, the new speaking order, and Listening on calls (read after the seed). */
  liveCallsOrder: (connected: readonly string[]) => KindOrder;
  speakingOrder: (connected: readonly string[]) => KindOrder;
  listeningOrder: (connected: readonly string[]) => KindOrder;
  /** The orders the operator placed by hand (empty when none). */
  placedLiveCalls: () => string[];
  placedListening: () => string[];
  writeListeningOrder: (keys: string[]) => Promise<void>;
  readRecord: () => Promise<CallAnswersRecord>;
  writeRecord: (record: CallAnswersRecord) => Promise<void>;
};

const nameOf = (provider: string) => getKnownProvider(provider)?.displayName ?? provider;

/** Listening on calls' seed: the hand-placed Live calls order as each provider's pick row, those the list has. */
export function seedFromLiveCalls(cfg: PlayerOneConfig | undefined, placed: readonly string[]): string[] {
  const rows = new Set(callListeningRows(cfg).map((row) => row.key));
  return placed.flatMap((provider) => {
    const key = callListeningPickKey(cfg, provider);
    return key && rows.has(key) ? [key] : [];
  });
}

/** What one agent's calls did before phase 3: what to write so they still listen there, and a speaking move to name. */
export type KeptAnswer = {
  patch: Pick<AgentVoiceConfig, "sttProvider">;
  /** The call now speaks on another provider, which writing would not keep without moving the agent's replies. */
  speakingMoved?: { from: string; to: string };
};

export function keptAnswerFor(
  voice: AgentVoiceConfig | null,
  deps: Pick<CallAnswersDeps, "cfg" | "liveCallsOrder" | "speakingOrder" | "listeningOrder">,
  connected: readonly string[],
): KeptAnswer {
  const before = inferVoiceProviderBy(voice, connected, {
    ownVoice: hasOwnVoice,
    order: () => deps.liveCallsOrder(connected),
  });
  const after = inferVoiceProviderBy(voice, connected, {
    ownVoice: hasOwnSpeakingVoice,
    order: () => deps.speakingOrder(connected),
  });
  const kept: KeptAnswer = { patch: {} };
  // A voice of listening settings alone spoke, on calls, where the old rule guessed; its replies followed Speech.
  if (hasOwnVoice(voice) && !hasOwnSpeakingVoice(voice) && before.provider && after.provider !== before.provider) {
    kept.speakingMoved = { from: before.provider, to: after.provider ?? "" };
  }
  const listenedOn = voice?.sttProvider?.trim().toLowerCase() || before.provider;
  if (!voice?.sttProvider?.trim() && listenedOn) {
    const listensOn = inferListeningProvider(voice, connected, deps.cfg, () => deps.listeningOrder(connected)).provider;
    if (listensOn !== listenedOn) {
      kept.patch.sttProvider = listenedOn;
    }
  }
  return kept;
}

/** Runs the upgrade once; later calls return the kept record. Throws only what its deps throw. */
export async function keepCallAnswers(deps: CallAnswersDeps): Promise<CallAnswersRecord> {
  const record = await deps.readRecord();
  if (record.done) {
    return record;
  }
  // The orders the answers come from are in the routing store: unread, every answer would look unplaced.
  if (!deps.storeReadable()) {
    throw new Error("the routing store cannot be read");
  }
  const lines: string[] = [];
  const placed = deps.placedLiveCalls();
  if (placed.length > 0 && deps.placedListening().length === 0) {
    const seed = seedFromLiveCalls(deps.cfg, placed);
    if (seed.length > 0) {
      await deps.writeListeningOrder(seed);
      lines.push(
        `Listening on calls (Admin > Voice > Services, Dictation and calls) takes the order you gave Live calls: ${placed.map(nameOf).join(", ")}.`,
      );
    }
  }
  const connected = deps.connected();
  const wasFirst = chooseLiveVoiceProvider(deps.liveCallsOrder(connected));
  // The row a call now speaks on, as the call chooses it: the first that can speak with no voice named.
  const now = deps.speakingOrder(connected);
  const nowFirst =
    now.candidates.find((row) => speaksWithoutANamedVoice(deps.cfg, row.provider))?.provider ??
    chooseLiveVoiceProvider(now);
  if (wasFirst && nowFirst && wasFirst !== nowFirst) {
    const voice = unnamedSpeechVoice(deps.cfg, nowFirst) ? " with its default voice" : "";
    lines.push(
      `Calls of agents with no voice of their own now speak on ${nameOf(nowFirst)}${voice}, the first of the Speech list that can serve a call, not ${nameOf(wasFirst)}, the first of Live calls. Giving them a voice to keep it would move their spoken replies too, so it was not kept: order Speech, or give an agent its own voice, to change it.`,
    );
  }
  const kept: string[] = [];
  const moved: string[] = [];
  const failed: string[] = [];
  for (const agentId of deps.agentIds()) {
    try {
      const answer = keptAnswerFor(deps.readVoice(agentId), deps, connected);
      if (answer.patch.sttProvider) {
        deps.writeVoice(agentId, answer.patch);
        kept.push(`${agentId} (listens on calls with ${nameOf(answer.patch.sttProvider)})`);
      }
      if (answer.speakingMoved) {
        moved.push(
          `${agentId} (${answer.speakingMoved.to ? nameOf(answer.speakingMoved.to) : "nothing that can serve"}, not ${nameOf(answer.speakingMoved.from)})`,
        );
      }
    } catch (err) {
      failed.push(`${agentId} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  if (moved.length > 0) {
    lines.push(
      `These agents have listening settings but no voice of their own, so their calls now speak from the Speech list: ${moved.join("; ")}. Give one its own voice on its voice page to choose.`,
    );
  }
  if (failed.length > 0) {
    lines.push(
      `Could not keep what these agents' calls did, as their settings could not be written: ${failed.join("; ")}.`,
    );
  }
  if (kept.length > 0) {
    lines.unshift(
      `Calls now take listening from Listening on calls and speaking from Speech. So that nothing changes, these agents keep what their calls did, as their own setting on their voice page: ${kept.join("; ")}.`,
    );
  }
  const done: CallAnswersRecord = { version: 1, done: true, pending: lines };
  await deps.writeRecord(done);
  return done;
}

/** The one bell notice, when the upgrade left lines for it. */
export function callAnswersNotice(record: CallAnswersRecord): string | undefined {
  return record.pending.length > 0 ? `Voice calls were upgraded. ${record.pending.join(" ")}` : undefined;
}
