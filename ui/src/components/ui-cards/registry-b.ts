import type { ComponentType } from "react";

import AnsweredTag from "./components/AnsweredTag";
// Loaded the first time a card plays a clip (components/audio-lazy.tsx).
import AudioPlayer from "./components/audio-lazy";
import CardStack from "./components/CardStack";
import ChoiceCards from "./components/ChoiceCards";
import ConfirmField from "./components/ConfirmField";
// Loaded the first time a card draws a flow diagram (components/flow-lazy.tsx).
import Flow from "./components/flow-lazy";
import FormFlow from "./components/FormFlow";
import Image from "./components/Image";
import KeyValueField from "./components/KeyValueField";
// Loaded the first time a card asks for an order (components/sortable-lazy.tsx).
import SortableList from "./components/sortable-lazy";
import Stepper from "./components/Stepper";
// Loaded the first time a card draws a timeline schedule (components/timeline-lazy.tsx).
import Timeline from "./components/timeline-lazy";
import VaultField from "./components/VaultField";

/*
 * The components-b lane's registry (seam S8): catalogue name to component.
 * The host merges it with registry-a. `AnsweredTag` is chrome rather than a
 * catalogue component (the canon's COMPONENT_NAMES has no such entry); it is
 * exported beside the registry for the host's answered state.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const registryB: Record<string, ComponentType<any>> = {
  ChoiceCards,
  Stepper,
  ConfirmField,
  KeyValueField,
  VaultField,
  FormFlow,
  SortableList,
  CardStack,
  Image,
  AudioPlayer,
  Flow,
  Timeline,
};

export { AnsweredTag };
export { Slot } from "./components/AnsweredTag";
export { FormFlowContext, useFormField } from "./components/form-context-b";

export default registryB;
