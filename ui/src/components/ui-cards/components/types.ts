/**
 * The types the components-a primitives share. The host side of the contract
 * (seam S8) is the renderer lane's `./contract`; this file adds the canon's
 * vocabulary (tones, options, checks, the common props) and the helpers the
 * components use to read it. Prop names, enums and caps follow the canon
 * catalogue (`runtime/src/canon/a2ui-chat-catalogue.mjs`), which owns them.
 */
import type { CSSProperties } from "react";
import type { ActionProp, ComponentProps as HostComponentProps, Density, UiEvent } from "./contract";

export type { Density } from "./contract";

/** The canon's TONES. */
export type Tone = "neutral" | "brand" | "success" | "warning" | "danger" | "info";

export type ActionEvent = UiEvent;

/** An action prop as the host hands it over (the canon's CardAction). */
export type ActionRef = ActionProp;

/** The common `accessibility` object every component may carry. */
export interface Accessibility {
  label?: string;
  description?: string;
}

/** A check, resolved by the host from `{ condition, message }`. */
export interface CheckResult {
  ok: boolean;
  message: string;
}

/** A ChoicePicker or Segmented option; `description` is ChoicePicker's only. */
export interface ChoiceOption {
  label: string;
  value: string;
  description?: string;
}

/** Props every component carries (the canon's COMMON_PROPS). */
export interface CommonProps {
  accessibility?: Accessibility;
  /** Flex weight inside a Row or Column. */
  weight?: number;
}

/** Props every input component carries (the 2026-10-08 field-props ruling). */
export interface FieldProps {
  label?: string;
  description?: string;
  required?: boolean;
  checks?: CheckResult[];
}

/** What the host adds to every component: the contract's half, on its own, for tests and galleries. */
export type HostProps = HostComponentProps<Record<never, never>>;

export type ComponentProps<P> = HostComponentProps<P & CommonProps>;

/** The style a `weight` resolves to on a component's root. */
export function weightStyle(weight: number | undefined): CSSProperties | undefined {
  if (typeof weight !== "number" || !Number.isFinite(weight) || weight <= 0) return undefined;
  return { flex: `${weight} 1 0%` };
}

/** The options a choice draws: those with a text value and label, in order; anything else a binding resolved to is left out. */
export function choiceOptions(options: unknown): ChoiceOption[] {
  if (!Array.isArray(options)) return [];
  return options.filter(
    (option): option is ChoiceOption => Boolean(option) && typeof option === "object" && typeof option.value === "string" && typeof option.label === "string",
  );
}

/** The failing checks, in order; an empty list when every check passes. */
export function failingChecks(checks: CheckResult[] | undefined): CheckResult[] {
  if (!Array.isArray(checks)) return [];
  return checks.filter((check) => check && check.ok === false && typeof check.message === "string");
}

/** A tone the canon knows, or undefined. */
export function toneOf(value: unknown): Tone | undefined {
  switch (value) {
    case "neutral":
    case "brand":
    case "success":
    case "warning":
    case "danger":
    case "info":
      return value;
    default:
      return undefined;
  }
}
