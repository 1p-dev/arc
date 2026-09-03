# Parked new-chat landing pieces

Taken off the new-chat page on 2026-09-03 at the operator's request, kept here
rather than deleted because they may come back. Nothing imports this directory.
Each file carries the component as it was, so re-adding is a matter of wiring,
not rebuilding.

## What is here

- `LastUsedAgentsRow.tsx` -- the quick-switch row of the three best-used agents
  that sat above the hero, with `flyAvatarToComposer` (the picked avatar flies up
  into the composer) and `useRecentAgents` (the usage ranking that fed it).
- `NewChatAgentStripSkeleton.tsx` -- the loading skeleton that reserved the
  row's height on first paint.
- `RotatingPhrase.tsx` -- the split-flap tagline under the hero.

## Where they were wired

All in `src/pages/Index.tsx`, inside the `welcomeMessage` stack
(`<div className="w-full space-y-10 pb-10 pt-[15vh] md:pt-0">`):

```tsx
<HomeAnnouncementModal />
<LastUsedAgentsRow
  recent={recentAgents}
  onPick={(agent, sourceEl) => {
    const idx = agents.findIndex((a) => a.id === agent.id);
    if (idx < 0) return;
    // Lift the avatar up to the composer and fade the card out in place, then
    // commit the switch so the replacement bounces in once the old card has
    // visibly left.
    flyAvatarToComposer(sourceEl, getAgentAvatarUrl(agent));
    const card = sourceEl?.closest("button");
    card?.animate(
      [{ opacity: 1, transform: "scale(1)" }, { opacity: 0, transform: "scale(0.8)" }],
      { duration: 110, easing: "ease-in", fill: "forwards" },
    );
    window.setTimeout(() => handleAgentSelect(idx), 100);
  }}
/>
{/* hero h1 ... */}
<div className="w-full max-w-[795px] mx-auto px-3 text-center">
  <h2 className="text-sm font-medium text-muted-foreground">
    <RotatingPhrase />
  </h2>
</div>
```

with `const recentAgents = useRecentAgents(agents, usage, selected?.id);` and
the hero `h1` and `h2` wrapped together in a `<div className="space-y-4">`.

Three things changed alongside the removal and need reversing with it:

1. The landing's first-paint gate (`newChatLandingReady` in Index.tsx) no
   longer waits for `useAgentUsage().ready`. The row ranked by usage, so it
   needs that gate back.
2. `NewChatPageSkeleton` dropped the strip and its hero reservation shrank from
   `h-[75px] sm:h-[89px]` (h1 + 16px gap + h2) to `h-[39px] sm:h-[53px]` (h1
   alone). The skeleton test pins both.
3. The Web Animations API calls in `LastUsedAgentsRow` need no keyframes; the
   tagline needs none either.
