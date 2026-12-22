# Sidekick alpha.3 to alpha.5: what the bench found

Sidekick session, 2026-09-11. Three releases in one evening (alpha.3, alpha.4, alpha.5) tested on the
operator's Mac (over SSH, with the SidekickShot.app helper) and by the operator on Windows.

## What works end to end now

- Mac update path, twice: badge on the menu bar icon and one menu item, no window; panel from the item;
  download; restart into the new version; reconnect. alpha.3 to alpha.4 and alpha.4 to alpha.5.
- Start at login turns itself on once on the first launch of an installed copy (Login Items on the Mac,
  a Run entry pointing at Velopack's stub on Windows). macOS shows its own "Login Item Added" notice.
- Both setup wizards with the step indicator; About in both menus with the full version.

## Findings worth keeping

1. **A WinUI resource key is looked up when the page loads, not when it compiles.** alpha.4's wizard named
   `BodyLargeTextBlockStyle`, which WinUI 3 does not define; the build was clean and "Set up Player One
   Sidekick..." did nothing (XamlParseException in the log, three times). `scripts/ci/check-xaml-resources.ps1`
   now fails the Windows app job for any key that neither the SDK's generic.xaml nor the app's XAML defines.
   Run it locally after a restore; it reads generic.xaml from the NuGet cache.
2. **An unsigned Mac build vanishes on every update until the Keychain prompt is answered.** The first
   Keychain read runs inside `resume()` at launch and blocks; until someone clicks Allow the menu bar item
   is not painted and nothing connects. Recorded in UI-MACOS.md. Signing (Developer ID) is the fix.
3. **A TCC entry from before an update looks on and does nothing.** Screen Recording listed Sidekick as
   switched on after alpha.4, `CGPreflightScreenCaptureAccess` said false, and pressing + on the listed
   app did not renew it. The wizard's permission steps now say "select Sidekick and press − first".
4. **DispatcherQueueTimer applies a new Interval only after the tick already scheduled.** Setting the
   six-hour interval on the first tick produced a second check 30 seconds later; stop, set, start.
5. **The wizard on a first Mac launch opened behind the browser.** Cooperative activation is refused when
   the installer or `open` started the app; `orderFrontRegardless` after `makeKeyAndOrderFront` fixes it.
6. **The old "restart resets access to Off" rule outlives the build that had it.** Relaunching alpha.2 to
   trigger an update saved Off before alpha.3 took over; a person who sees Off after an update from
   alpha.2 has to choose once more.

## Bench mechanics

- SidekickShot.app (Desktop, ad-hoc signed) has Screen Recording and Accessibility: `shot`, `list`, `press`,
  `check`, answering in /tmp/sidekick-ax.txt. Remove it and its two grants when testing ends.
- `press` walks the AX tree and hangs while Sidekick's main thread is blocked (the Keychain prompt);
  `shot` still works then, which is how the prompt was found.
- Windows: `sidekick-ui.ps1` in `%LOCALAPPDATA%\Temp\sidekick-test` does PrintWindow screenshots and UIA
  invoke/scroll by name; the tray flyout is reachable by `Sidekick.exe --show-menu`.
