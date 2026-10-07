import type { ReactNode } from "react";

/*
 * The component contract of seam S8 (planning/ui-cards/BUILD.md), as the
 * components-b lane reads it. Components-a carries its own copy; the
 * coordinator unifies the two with the host's type at merge.
 */

/** What a pressed control emits: the catalogue's action event. */
export type ActionEvent = { name: string; context?: Record<string, unknown> };

/** An action prop as the host hands it to a component: `{ event: { name, context } }`. */
export type ActionRef = { event: ActionEvent };

export type Density = "comfortable" | "compact";

/** The props every card component receives from the host, on top of its own. */
export type HostProps = {
  id: string;
  children?: ReactNode;
  onAction: (event: ActionEvent) => void;
  readOnly: boolean;
  density: Density;
  live: boolean;
};

export type ComponentProps<P> = P & HostProps;

/** The tones the chrome badges and checks use; the catalogue's TONES is the canon's. */
export type Tone = "neutral" | "success" | "info" | "warning" | "danger" | "accent" | "outline";

/** Derive the host props for a chrome child (an answered tag, a button) from its parent's. */
export function childHost(props: HostProps, suffix: string): HostProps {
  return {
    id: `${props.id}-${suffix}`,
    onAction: props.onAction,
    readOnly: props.readOnly,
    density: props.density,
    live: props.live,
  };
}
