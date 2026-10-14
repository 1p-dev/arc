import type { CSSProperties } from "react";

export interface PlayerOneLoaderProps {
  /** Overall height of the loader. A number is treated as px; or pass any CSS
   *  length (e.g. "2rem"). Bar width/gap/radius scale from it. Default "1.5rem". */
  size?: number | string;
  className?: string;
  /** Accessible status label. Default "Loading". */
  label?: string;
}

/**
 * PlayerOneLoader — the brand loading animation: the logo's three bars, stacked,
 * in the brand red, each stretching from the left in a wave. A drop-in
 * replacement for spinners anywhere the app shows a loading state.
 *
 * The visual lives in index.css (`.player-one-loader`); size is driven by the `--eh`
 * custom property. Mirrors the inline boot splash in index.html.
 */
export function PlayerOneLoader({ size = "1.5rem", className = "", label = "Loading" }: PlayerOneLoaderProps) {
  const style = { "--eh": typeof size === "number" ? `${size}px` : size } as CSSProperties;
  return (
    <span className={`player-one-loader ${className}`.trim()} style={style} role="status" aria-label={label}>
      <span className="player-one-loader__bar" />
      <span className="player-one-loader__bar" />
      <span className="player-one-loader__bar" />
    </span>
  );
}

export default PlayerOneLoader;
