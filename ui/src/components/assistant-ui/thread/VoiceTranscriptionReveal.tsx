import { useRef, type ReactNode } from "react";

interface VoiceTranscriptionRevealProps {
  pending: boolean;
  children: ReactNode;
}

/** Expands only recorder transcripts that replace an already-mounted pending
 * state. Ordinary messages keep their existing DOM with no wrapper or motion. */
export function VoiceTranscriptionReveal({
  pending,
  children,
}: VoiceTranscriptionRevealProps) {
  const beganPending = useRef(pending).current;
  if (!beganPending) return <>{children}</>;

  return (
    <div
      data-voice-transcription-reveal
      aria-hidden={pending || undefined}
      className={`grid transition-[grid-template-rows,opacity] duration-200 [transition-timing-function:cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
        pending ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100"
      }`}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}
