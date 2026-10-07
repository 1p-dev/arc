/*
 * PLACEHOLDER. The components-a lane owns the real Segmented (DECISIONS 28a:
 * built on shadcn's ToggleGroup with the track-owned sliding thumb). The
 * coordinator drops this file at merge. CardStack's Fan or Grid chooser calls
 * it with `options` ([{ value, label }]), `value`, `onChange` and `label`.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { motion } from "framer-motion";

import type { HostProps } from "./props-b";
import { useReduce } from "./shared-b";

export type SegmentedProps = {
  label: string;
  options: Array<{ value: string; label: string }>;
  value: string;
  onChange: (value: string) => void;
};

export default function Segmented({ label, options, value, onChange, readOnly }: SegmentedProps & Partial<HostProps>) {
  const reduce = useReduce();
  const ids = options.map((o) => o.value);
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const track = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ x: number; w: number } | null>(null);
  const measure = useCallback(() => {
    const el = refs.current[value];
    if (!el || !track.current) return;
    setThumb({ x: el.offsetLeft, w: el.offsetWidth });
  }, [value]);
  useLayoutEffect(() => {
    measure();
  }, [measure]);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined" || !track.current) return;
    const ro = new ResizeObserver(measure);
    ro.observe(track.current);
    return () => ro.disconnect();
  }, [measure]);
  const move = (from: string, d: number) => {
    const i = ids.indexOf(from);
    const n = ids[(i + d + ids.length) % ids.length];
    onChange(n);
    refs.current[n]?.focus();
  };
  return (
    <div className="uicb-segc" role="radiogroup" aria-label={label} ref={track}>
      {thumb && thumb.w > 0 ? (
        <motion.span className="uicb-segc-thumb" aria-hidden="true" initial={false} animate={{ x: thumb.x, width: thumb.w }} transition={reduce ? { duration: 0 } : { type: "spring", visualDuration: 0.25, bounce: 0 }} />
      ) : null}
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value ? "true" : "false"}
          tabIndex={value === o.value ? 0 : -1}
          disabled={readOnly}
          ref={(el) => {
            refs.current[o.value] = el;
          }}
          onClick={() => onChange(o.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight" || e.key === "ArrowDown") {
              e.preventDefault();
              e.stopPropagation();
              move(o.value, 1);
            } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
              e.preventDefault();
              e.stopPropagation();
              move(o.value, -1);
            }
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
