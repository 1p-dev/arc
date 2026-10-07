/**
 * The standard A2UI layout enums (`justify` along the main axis, `align`
 * across it) mapped to flexbox, shared by Row, Column and List.
 */
export type Justify = "start" | "center" | "end" | "spaceBetween" | "spaceAround" | "spaceEvenly" | "stretch";
export type Align = "start" | "center" | "end" | "stretch";

export const JUSTIFY_CSS: Readonly<Record<Justify, string>> = Object.freeze({
  start: "flex-start",
  center: "center",
  end: "flex-end",
  spaceBetween: "space-between",
  spaceAround: "space-around",
  spaceEvenly: "space-evenly",
  stretch: "flex-start",
});

export const ALIGN_CSS: Readonly<Record<Align, string>> = Object.freeze({
  start: "flex-start",
  center: "center",
  end: "flex-end",
  stretch: "stretch",
});

export function justifyOf(value: unknown): Justify | undefined {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(JUSTIFY_CSS, value) ? (value as Justify) : undefined;
}

export function alignOf(value: unknown): Align | undefined {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(ALIGN_CSS, value) ? (value as Align) : undefined;
}
