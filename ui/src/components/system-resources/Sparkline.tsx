import { cn } from "@/lib/utils";

/**
 * Tiny hand-rolled SVG area sparkline for the system-resources dropdown.
 *
 * Deliberately NOT recharts: this file is reachable from the always-mounted
 * topbar chip, and recharts must stay on the lazy-loaded System page chunk
 * only (App.tsx route-splitting).
 */
export function Sparkline({
  values,
  colorVar,
  className,
}: {
  /** Normalised samples in 0..1, oldest to newest. */
  values: number[];
  /** Semantic CSS variable name for the line/fill, e.g. "--chart-1". */
  colorVar: string;
  className?: string;
}) {
  // Fewer than two points cannot draw a line -- show a flat baseline with a
  // "gathering" hint. The label lives in an HTML overlay, not inside the SVG:
  // preserveAspectRatio="none" would stretch SVG text with the container.
  if (values.length < 2) {
    return (
      <div className={cn("relative", className)}>
        <svg
          viewBox="0 0 100 32"
          preserveAspectRatio="none"
          className="h-full w-full"
          aria-hidden="true"
        >
          <path
            d="M0 31 L100 31"
            fill="none"
            stroke={`hsl(var(${colorVar}))`}
            strokeWidth="1.5"
            strokeOpacity="0.4"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
        <span className="absolute inset-0 flex items-center justify-center text-[10px] text-muted-foreground">
          gathering data…
        </span>
      </div>
    );
  }

  const stepX = 100 / (values.length - 1);
  // 1px of head/foot room inside the 32-unit-high viewBox so a pinned 0%/100%
  // line is not clipped by the viewport edge.
  const points = values.map((v, i) => {
    const clamped = Math.min(1, Math.max(0, v));
    return [i * stepX, 31 - clamped * 30] as const;
  });
  const line = points
    .map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`)
    .join(" ");
  const area = `${line} L100 32 L0 32 Z`;

  return (
    <svg
      viewBox="0 0 100 32"
      preserveAspectRatio="none"
      className={cn("h-full w-full", className)}
      aria-hidden="true"
    >
      <path d={area} fill={`hsl(var(${colorVar}) / 0.15)`} stroke="none" />
      <path
        d={line}
        fill="none"
        stroke={`hsl(var(${colorVar}))`}
        strokeWidth="1.5"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
