---
created: 2026-02-22
updated: 2026-02-22
---
# Setup Screen Patterns

Consistent layout and styling patterns for the setup flow screens in `ui/src/components/setup/`.

## Standard layout

All setup screens share: `min-h-screen flex items-center justify-center bg-background p-4` with content cards using `bg-card border border-border rounded-xl p-8 space-y-6`.

## Components

### SetupForm

Split-panel layout (diverged from the centred card pattern used by others):
- Left decorative panel (45% width, hidden on mobile): dot-grid pattern, Radio icon branding, tagline "Your AI operations, one dashboard", encryption notice
- Right panel: form fields with `h-11` inputs, `focus:ring-2` styling, ChevronDown/Up for advanced section toggle, `border-t` separator
- Mobile: logo shows inline on small screens
- Connect button: `bg-foreground text-background` (inverted style)

### ConnectingScreen (inside SetupGate)

Card panel matching PairingPrompt style:
- Radio icon in rounded tinted square
- "Connecting to Gateway" title with subtitle
- Step-by-step progress indicators per connection phase (connecting, challenge, authenticating)
- Spinner on active step, green dot completed, grey dot pending
- Live `ConnectionStatus` component
- Cancel button
- Committed: ui submodule commit 13b6554

### PairingPrompt

Centred card with:
- CopyBox component with clipboard support
- "How to approve" section: three methods (CLI, agent command, Control UI)
- Auto-retry every 1 second via useEffect interval

### SetupGate

Route guard. Now includes `isConfigured()` check: if status is `disconnected` but credentials are saved, shows ConnectingScreen while auto-connect kicks in.

## Connection state flow

disconnected -> connecting -> challenge -> authenticating -> connected (or pairing-required, or error)
