import type { ComponentProps } from "./contract";

/*
 * What the components-b lane adds beside the renderer's contract.ts (seam S8):
 * a parent's busy state and the helper that hands host props to a chrome
 * child. Prop names and enums follow runtime/src/canon/a2ui-chat-catalogue.mjs.
 */

export type { CaptureSecret, ComponentProps, Density, OpenLink, UiEvent } from "./contract";
/** The event, the action prop and the canon's tones: the shared types (types.ts), under the names this lane's drafts used. */
export type { ActionEvent, ActionRef, Tone } from "./types";

/** The props every card component receives from the host, without the component's own. */
export type HostProps = ComponentProps<object>;

/**
 * State a parent or a gallery passes beside the catalogue props: `busy` while
 * a press is in flight. The answered state is the host's (`answered` in
 * contract.ts). Never stored in a card spec; the validator never sees it.
 */
export type CardState = {
  busy?: boolean;
};

/** Derive the host props for a chrome child (an answered tag, a button) from its parent's. */
export function childHost(props: HostProps, suffix: string): HostProps {
  return {
    id: `${props.id}-${suffix}`,
    onAction: props.onAction,
    readOnly: props.readOnly,
    density: props.density,
    live: props.live,
    answered: props.answered,
    sending: props.sending,
    captureSecret: props.captureSecret, // secret-scan-ok: the host service, not a value
    openLink: props.openLink,
  };
}
