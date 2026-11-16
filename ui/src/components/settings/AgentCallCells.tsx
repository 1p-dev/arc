import type { AgentVoiceRoute } from "@/components/settings/VoiceListScope";
import { voiceProviderLabel } from "@/lib/voice-providers";

/**
 * One agent's call in the Calls tab's table (voice routing phase 3): its call mode, and what its calls listen, think
 * and speak with, each with the level that decided it, from the voice resolver's answer (`voice.config.get` with
 * `route`). A realtime call runs on one speech-to-speech model, which hears, thinks and speaks, on the provider its
 * Realtime with names, else Default's (2026-11-17).
 */

/** Why a step took what it took, in the words the agent's page uses. */
function whyWords(level: string | undefined, step: "listening" | "speaking"): string {
  switch (level) {
    case "agent":
      return step === "listening" ? "its own setting" : "its own voice";
    case "request":
      return "named by the call";
    case "call":
      return "the call it reconnected to";
    case "call-mode":
      return "its call mode";
    case "config":
      return "the installation's call mode";
    default:
      return step === "listening" ? "Listening on calls" : "Speech";
  }
}

function Muted({ children }: { children: string }) {
  return <span className="text-xs text-muted-foreground">{children}</span>;
}

function With({ provider, model, why }: { provider?: string; model?: string; why: string }) {
  if (!provider) return <Muted>Nothing can serve now</Muted>;
  return (
    <span>
      {voiceProviderLabel(provider)}
      {model ? <span className="font-mono text-xs text-muted-foreground"> · {model}</span> : null}
      <span className="block text-xs text-muted-foreground">{why}</span>
    </span>
  );
}

/** The agent's own call mode as its voice file stores it, for a row whose answer could not be read. */
function storedModeWords(mode: string | undefined): string {
  if (mode === "realtime") return "Realtime (its own)";
  if (mode === "chained") return "Listen, think, speak (its own)";
  return "Default";
}

/** The four call cells of an agent's row: call mode, listens with, thinks with, speaks with. */
export function AgentCallCells({
  route,
  model,
  loading,
  storedMode,
}: {
  route: AgentVoiceRoute | undefined;
  model?: string;
  /** The answers are still being read. */
  loading?: boolean;
  /** The agent's own call mode from its voice file (an older `realtimeMode: true` read as realtime). */
  storedMode?: string;
}) {
  const cell = "px-3 py-2";
  if (!route) {
    return (
      <>
        <td className={`${cell} text-xs`}>{loading ? <Muted>Reading…</Muted> : storedModeWords(storedMode)}</td>
        <td className={cell} colSpan={3}>
          {loading ? null : <Muted>What its calls use could not be read</Muted>}
        </td>
      </>
    );
  }
  const refusal = route.answers?.call?.refusal;
  if (refusal) {
    return (
      <>
        <td className={`${cell} text-xs`}>{route.call.realtime ? "Realtime" : "Listen, think, speak"}</td>
        <td className={`${cell} text-xs text-amber-700 dark:text-amber-300`} colSpan={3} role="status">
          A call would not start: {refusal.message}
        </td>
      </>
    );
  }
  const realtime = route.call.realtime;
  if (realtime) {
    // Its Realtime with chose the row: whose call mode made the call realtime is its voice file's.
    const named = route.call.decidedBy === "agent";
    const mode = named
      ? storedMode === "realtime"
        ? "its call mode"
        : "the installation's call mode"
      : whyWords(route.call.decidedBy, "speaking");
    const passed = route.answers?.call?.steps?.find((step) => step.step === "conversing")?.passedBy?.[0];
    const chosen = named
      ? "its Realtime with"
      : passed
        ? `Realtime with: Default, as ${voiceProviderLabel(passed.key)} cannot serve now`
        : "Realtime with: Default";
    const conversing = <With provider={realtime.provider} model={realtime.model} why={`Realtime, ${chosen}`} />;
    return (
      <>
        <td className={`${cell} text-xs`}>Realtime ({mode})</td>
        <td className={cell}>{conversing}</td>
        <td className={cell}>
          <Muted>The realtime model</Muted>
        </td>
        <td className={cell}>{conversing}</td>
      </>
    );
  }
  const listens = route.call.listensWith;
  const speaks = route.call.speaksWith;
  return (
    <>
      <td className={`${cell} text-xs`}>Listen, think, speak</td>
      <td className={cell}>
        <With provider={listens?.provider} model={listens?.model} why={whyWords(listens?.decidedBy, "listening")} />
      </td>
      <td className={cell}>
        {model ? <span className="font-mono text-xs">{model}</span> : <Muted>Its default model</Muted>}
      </td>
      <td className={cell}>
        <With provider={speaks.provider} model={speaks.model} why={whyWords(speaks.decidedBy ?? route.call.decidedBy, "speaking")} />
      </td>
    </>
  );
}
