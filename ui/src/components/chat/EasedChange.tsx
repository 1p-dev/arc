/**
 * Something in the chat that goes, or turns into something else, in one commit: an approval card that is answered, a
 * list a newer one replaces, a line that is no longer true. What was drawn fades out over its old place
 * (lib/leaving-ghost.ts) while the thread's rows ease (assistant-ui/thread/row-glide.ts). What arrives needs nothing
 * here: the thread fades in every new row.
 *
 * `on` names what is drawn. When it changes, or this unmounts, the old drawing fades. With no children nothing is
 * rendered, so a thread row that draws nothing takes no gap. With `staysPut` an unmount is only its row being drawn
 * again, and nothing fades.
 */
import { Component, createRef, type ReactNode } from "react";
import { captureLeaving, LEAVE_MS, type Leaving } from "@/lib/leaving-ghost";

type EasedChangeProps = { on: string; className?: string; staysPut?: boolean; children: ReactNode };

export class EasedChange extends Component<EasedChangeProps> {
  private readonly box = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate(previous: EasedChangeProps): Leaving | null {
    return previous.on !== this.props.on && this.box.current ? captureLeaving(this.box.current) : null;
  }

  componentDidUpdate(_previous: EasedChangeProps, _state: unknown, leaving: Leaving | null): void {
    if (!leaving) return;
    const box = this.box.current;
    leaving.fade(box?.offsetHeight ?? 0);
    // What takes its place comes in as the old one clears, not through it.
    if (typeof box?.animate !== "function") return;
    box.animate([{ opacity: 0 }, { opacity: 1 }], { duration: LEAVE_MS * 0.75, delay: LEAVE_MS * 0.5, fill: "backwards" });
  }

  componentWillUnmount(): void {
    const box = this.props.staysPut ? null : this.box.current;
    const leaving = box ? captureLeaving(box) : null;
    // After the commit: a chat that closed took its layer with it, and StrictMode's rehearsal of an unmount took nothing.
    if (box && leaving) queueMicrotask(() => { if (!box.isConnected) leaving.fade(0); });
  }

  render(): ReactNode {
    const { children, className } = this.props;
    if (children === null || children === undefined || children === false) return null;
    return (
      <div ref={this.box} className={className}>
        {children}
      </div>
    );
  }
}
