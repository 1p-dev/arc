/**
 * Icon: one of the catalogue's 49 lucide names. A name outside the allow-list
 * (including the reserved lock, key, shield and payment icons kept for Player One's
 * own chrome) draws nothing and warns once. Decorative unless the card gives
 * it an accessibility label.
 */
import { iconFor, warnUnknownIcon } from "./icons";
import { weightStyle, type ComponentProps } from "./types";

export interface IconProps {
  name: string;
  /** 16 px by default; `sm` is 14 px. */
  size?: "sm" | "md";
}

export default function Icon({ name, size, accessibility, weight }: ComponentProps<IconProps>) {
  const Glyph = iconFor(name);
  if (!Glyph) {
    warnUnknownIcon(name);
    return null;
  }
  const label = accessibility?.label;
  return (
    <Glyph
      className="uc-icon"
      data-size={size === "sm" ? "sm" : undefined}
      data-icon={name}
      data-view="Icon"
      strokeWidth={2}
      aria-hidden={label ? undefined : true}
      role={label ? "img" : undefined}
      aria-label={label}
      style={weightStyle(weight)}
    />
  );
}
