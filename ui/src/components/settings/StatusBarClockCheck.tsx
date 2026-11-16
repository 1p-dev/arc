import { useId } from "react";

/**
 * The look at the iPhone's clock under the `default` status-bar style (private-repo/1p/plans/mobile-shell/,
 * section 01, the status bar). No page can read the clock's colour, and WebKit's documents and source do not say
 * whether iOS picks it from the page's colour or from the phone's own light or dark setting: the Home Screen app's
 * container is Apple's closed code. One case tells them apart, the phone set to dark with the app in its light theme,
 * and the card's facts above show both settings beside the theme-color the page asks for.
 */
export function StatusBarClockCheck({ address }: { address: string }) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="space-y-3 border-t border-border pt-5">
      <h3 id={titleId} className="text-sm font-semibold text-foreground">
        The clock on an iPhone
      </h3>
      <p className="text-sm text-muted-foreground">
        iOS reads the status-bar style once, when the app is added to the Home Screen, and keeps it for that icon. An icon added before the style became default keeps the old one, with a white clock in every theme.
      </p>
      <ol className="list-decimal space-y-1.5 pl-5 text-sm text-foreground">
        <li>Press and hold the Player One icon on the Home Screen, and remove it.</li>
        <li>
          Open this page in Safari: <span className="break-all font-medium">{address}</span>
        </li>
        <li>Tap Share, then Add to Home Screen, and tap Add.</li>
        <li>Open the new icon and come back here. The status-bar style row above should read default.</li>
        <li>
          Set the phone to dark (Settings, Display and Brightness) and leave the app in its light theme. A dark clock means the app's colour picks it; a light clock means the phone's own setting does.
        </li>
        <li>Tap Copy and paste the facts into a chat, with the clock's colour you saw.</li>
      </ol>
    </section>
  );
}
