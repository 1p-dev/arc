/**
 * "Skip to content" (WCAG 2.4.1 Bypass Blocks). The sidebar, with the whole
 * chat list, and the floating row all come before <main> in the DOM, so a
 * keyboard reaches the page only after every chat row. This link is the first
 * stop in the tab order, hidden until it has focus, and it takes focus past
 * all of that to the page.
 *
 * Where it lands: on a page that holds the chat's composer (a chat, the
 * new-chat page) the composer's field, because that is the one control the
 * page exists for, and the transcript just above it is read from there; on
 * every other page <main> itself, so the next Tab is the page's first control.
 * <main> takes a tabindex only for that moment and gives it up on blur, so a
 * click on the page never moves focus to it.
 *
 * Drawn as the floating row's surface (.shell-float: h-8, round ends, opaque
 * card on the raised tier with the square backing, ruling 4 and B34) at the
 * row's top left inset, over the sidebar icon, while it has focus.
 */
import type { MouseEvent } from "react";

export const MAIN_CONTENT_ID = "main-content";

/** The composer's text field inside `main`, when it can take focus now. */
function composerField(main: HTMLElement): HTMLElement | null {
  const field = main.querySelector<HTMLTextAreaElement>(".composer-root textarea:not([disabled])");
  if (!field || field.closest("[inert], [hidden], [aria-hidden='true']")) return null;
  return field;
}

/**
 * Moves focus to the page: the composer's field when the page has one,
 * otherwise <main>. Returns what took focus, or null when there is no <main>.
 */
function focusMainContent(doc: Document = document): HTMLElement | null {
  const main = doc.getElementById(MAIN_CONTENT_ID);
  if (!main) return null;
  const field = composerField(main);
  if (field) {
    field.focus();
    if (doc.activeElement === field) return field;
  }
  if (!main.hasAttribute("tabindex")) {
    main.setAttribute("tabindex", "-1");
    main.addEventListener("blur", () => main.removeAttribute("tabindex"), { once: true });
  }
  main.focus();
  return main;
}

export function SkipToContent() {
  return (
    <a
      href={`#${MAIN_CONTENT_ID}`}
      data-skip-to-content
      // Focus moves by hand rather than by the fragment, which would add a
      // history entry and leave the hash on the route.
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        focusMainContent(event.currentTarget.ownerDocument);
      }}
      className="shell-float sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-2.5 focus:z-[100] focus:flex focus:h-8 focus:items-center focus:whitespace-nowrap focus:px-3.5 focus:text-sm focus:font-medium focus:text-foreground"
    >
      Skip to content
    </a>
  );
}
