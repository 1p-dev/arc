# Toasts stand in fixed places: the window's bottom left on a desktop, top centre on a phone

**Date:** 2026-11-13. Operator: "you can put the toast over the bottom left of the whole page, not just the content area"; then, for the phone, "on mobile put it at the top" and "centered". Replaces the 2026-11-12 bottom-left stack that cleared the sidebar and the composer by measuring (`f983af0046`, and the first-frame fix `d0cf9881ab` on top of it).

## Where they stand

- **Desktop:** the window's own bottom-left corner, 16px in from the left and the bottom, over the sidebar when it is open. Sonner `position="bottom-left"`, `offset={16}`.
- **Phone** (`useIsMobile`, under 768px and not the Sidekick panel): top centre, each toast at its own width up to the screen less 16px a side, under `env(safe-area-inset-top)` plus the floating row (`SHELL_PHONE_ROW_PX`, 52px: the phone has no top bar, but the sidebar icon and the bell float in that lane, 10px down and 32px tall, so a toast at the very top would cover them). Sonner `position="top-center"` with `TOAST_PHONE_TOP` and 16px sides in both `offset` and `mobileOffset` (Sonner's phone styles start at 600px, the app's phone at 768px).
- **Centring at its own width needs CSS:** Sonner draws phone toasts the stack's full width under 600px and a fixed 356px above. `index.css` `.toaster-phone.toaster[data-sonner-toaster]` spans the stack between its sides (`width: auto`, `transform: none`), and `.toaster-phone.toaster [data-sonner-toast]` centres each toast (`left: 0; right: 0; width: fit-content; max-width: 100%; margin-inline: auto`; an absolutely positioned box with both sides set and a width centres on auto margins). They weigh 0,3,0 because Sonner's rules weigh 0,2,0 and come from a style tag it adds at run time, after the app's CSS.
- The Radix toaster (`toaster.tsx`) takes the same places: its viewport's own classes on a desktop, `TOAST_PHONE_TOP` and centred items on a phone. Nothing calls its `toast()` (only `toaster.tsx` and the `ui/use-toast.ts` re-export import `useToast`); it could go.

## What went

`components/ui/toast-clearance.ts` (the measure and its pure decision), the Toaster's MutationObserver, resize listener and `flushSync`, the `toastInset` tests, and `data-bottom-tab-bar` on the tab bar (added only for the measure). With the places known at render, the first frame cannot be stale.

## Tests

- jsdom `toast-position.test.tsx`: what the Toaster asks Sonner for at 1440 and at 390.
- Browser `ui/e2e/toast-first-frame.spec.ts`: on the shell gallery's landing and chat pages with the sidebar open, the toast's box is at x 16 and 16px above the bottom and is what `elementFromPoint` finds over the sidebar; on the shell-phone gallery at 390 (raised by a `gallery:toast` window event, so nothing new shows on that gallery's screen), its top is 52, its margins are equal, it is narrower than 358 and clear of the composer. Every test also checks the stack never moves from the toast's first frame. A headless browser has no safe area, so the safe-area part of the phone's top is pinned only in jsdom.
