import type { CSSProperties } from "react";

export interface EasyLoaderProps {
  /** Overall height of the loader. A number is treated as px; or pass any CSS
   *  length (e.g. "2rem"). Bar width/gap/radius scale from it. Default "1.5rem". */
  size?: number | string;
  className?: string;
  /** Accessible status label. Default "Loading". */
  label?: string;
}

/**
 * EasyLoader — the brand loading animation: three skewed bars in the swoosh
 * colours (amber / magenta / purple) doing an equalizer wave. A drop-in
 * replacement for spinners anywhere the app shows a loading state.
 *
 * The visual lives in index.css (`.easy-loader`); size is driven by the `--eh`
 * custom property. Mirrors the inline boot-splash equalizer in index.html.
 */
export function EasyLoader({ size = "1.5rem", className = "", label = "Loading" }: EasyLoaderProps) {
  const style = { "--eh": typeof size === "number" ? `${size}px` : size } as CSSProperties;
  return (
    <span className={`easy-loader ${className}`.trim()} style={style} role="status" aria-label={label}>
      <span className="easy-loader__bar" />
      <span className="easy-loader__bar" />
      <span className="easy-loader__bar" />
    </span>
  );
}

export default EasyLoader;
