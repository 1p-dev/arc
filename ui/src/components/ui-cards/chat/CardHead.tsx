/**
 * The record's title and summary over a card built from components (chat/head.ts): the title as a heading at
 * the reply's size, the summary as the quiet line under it. Styled in styles/chat.css beside the template
 * head it matches; it adds no frame.
 */
import type { CardHeadText } from "./head";

export function CardHead({ head }: { head: CardHeadText }) {
  return (
    <div data-ui-cards="head" className="uc-head">
      {head.title ? <h3 className="uc-head-title">{head.title}</h3> : null}
      {head.summary ? <p className="uc-head-sub">{head.summary}</p> : null}
    </div>
  );
}
