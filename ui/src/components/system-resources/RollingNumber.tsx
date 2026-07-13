import { useState } from "react";

interface RollingNumberProps {
  value: string;
  className?: string;
}

interface NumberTransition {
  current: string;
  previous: string | null;
}

/** A compact departure-board roll for short resource values. */
export function RollingNumber({ value, className = "" }: RollingNumberProps) {
  const [transition, setTransition] = useState<NumberTransition>({
    current: value,
    previous: null,
  });

  // Keep the outgoing value in the same commit as the incoming one, avoiding
  // a one-frame flash that an effect-driven transition would introduce.
  if (transition.current !== value) {
    setTransition({ current: value, previous: transition.current });
  }

  const clearPrevious = () => {
    setTransition((active) =>
      active.previous === transition.previous
        ? { ...active, previous: null }
        : active,
    );
  };

  return (
    <span className="relative block h-[10px] w-full overflow-hidden leading-none">
      <span
        key={`current-${transition.current}`}
        className={`absolute inset-0 flex items-center justify-center ${className} ${
          transition.previous === null ? "" : "resource-number-roll-in"
        }`}
        onAnimationEnd={transition.previous === null ? undefined : clearPrevious}
      >
        {transition.current}
      </span>
      {transition.previous !== null && (
        <span
          key={`previous-${transition.previous}`}
          aria-hidden="true"
          className={`absolute inset-0 flex items-center justify-center resource-number-roll-out ${className}`}
        >
          {transition.previous}
        </span>
      )}
    </span>
  );
}
