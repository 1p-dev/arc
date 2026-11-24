/**
 * The shared viewer for a picture that is not in a card: the chat's own images (D-d8de23b19fd6, every picture opens
 * full screen in one viewer). The page loads it as a chunk on the first click, so it carries what the viewer needs
 * and the chat page's eager graph does not: the viewer, and the card stylesheets, since the `.uc-lightbox` rules
 * live in `styles/components.css`, which loads with the card chunk and never with the chat page (styles/cards.test.ts).
 */
import "./styles";

export { default } from "./components/Lightbox";
