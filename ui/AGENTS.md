# Player One UI

React/TypeScript front-end for the Player One platform.

## Stack

- **Framework**: React 18 + TypeScript, built with Vite (SWC)
- **Styling**: Tailwind CSS 3 with HSL CSS custom properties
- **Components**: shadcn/ui (Radix primitives underneath)
- **Icons**: Lucide React
- **Routing**: React Router DOM 6
- **Data fetching**: TanStack React Query 5
- **Forms**: React Hook Form + Zod
- **Toasts**: Sonner
- **Theming**: next-themes (light/dark via `.dark` class)
- **Font**: System font stack (`ui-sans-serif`) -- no external font dependency

## Design Rules

The full design contract is the `router-design` family in `dev-skills/` (tokens, surfaces, motion, components, responsive, performance, accessibility). The rules below are the short version.

### shadcn/ui only

All UI components **must** come from [shadcn/ui](https://ui.shadcn.com/). Do not introduce any other component library (e.g. Material UI, Ant Design, Chakra, Mantine, or hand-rolled equivalents). If a component you need is not yet installed, add it from shadcn/ui using the CLI (`npx shadcn@latest add <component>`).

Rationale: the project already has 50+ shadcn components installed in `src/components/ui/`. Every new piece of UI should compose from these primitives so the design stays unified.

### Conform to the existing design

Before building new UI, look at what already exists. Match the patterns, spacing, colours, and layout conventions that are already in place. Specifically:

- **Colour palette**: use the CSS variables defined in `src/index.css` (`--background`, `--foreground`, `--primary`, `--secondary`, `--muted`, `--accent`, `--destructive`, etc.). Never hard-code hex/rgb values.
- **Typography**: follow the type scale below. The site wears Inter (Google Fonts) with the system sans stack as fallback; the Sidekick panel wears the OS face. Add no other fonts.
- **Spacing & sizing**: follow the existing Tailwind spacing scale. Look at sibling components for reference.
- **Border radius**: `--radius` is 16px (`--radius-lg`), with 8px for inputs and chips, 12px for inner cards and menus, 24px for large sheets; nested radii are concentric. See `dev-skills/ui-tokens`.
- **Layout**: the app uses a sidebar + main content layout (`src/components/Layout.tsx`, `src/components/Sidebar.tsx`). New pages slot into this layout via React Router.
- **Responsive**: mobile-first with Tailwind breakpoints. The desktop sidebar collapses; mobile opens that same sidebar from the header's vertical-dots button or an inset rightward edge swipe, and a leftward swipe closes it. Keep the backdrop transparent with a gentle drawer-edge shadow. The drawer omits New chat and Dashboard because Chat, Home, Automation and Settings already live in the bottom bar. Check `use-mobile.tsx` for the breakpoint hook.
- **Dark mode**: all new UI must work in both light and dark themes. Use the semantic CSS variables, not raw colours.
- **Agent avatars**: use the stable pastel palette and first-letter convention from the existing agent components.

### Type scale

The project uses a fixed type scale. Do not introduce arbitrary font sizes outside this table.

| Role | Tailwind class | Size | CSS variable |
|------|---------------|------|--------------|
| Avatar initials, tertiary meta (model name, token count, badges) | `text-[10px]` | 10px | -- |
| Secondary labels (timestamps, subtitles, form labels) | `text-xs` | 12px | -- |
| Primary content (list item names, body copy, sidebar nav, buttons) | `text-sm` | 14px | `--font-size-sidebar` |
| Section headings, main body text | `text-base` | 16px | `--font-size-body` |
| Page headings | `text-xl` | 20px | -- |
| Hero/stat values | `text-2xl` | 24px | -- |

The CSS variables `--font-size-sidebar` and `--font-size-body` are defined in `src/index.css` `:root` for use outside Tailwind contexts. The body element defaults to `--font-size-body` (16px).

The font family is configured in `tailwind.config.ts` under `theme.extend.fontFamily.sans` and applied globally via `font-sans` on `body`: Inter first, then the OS native sans-serif.

### Do not over-style

- Prefer composing existing shadcn components over creating custom styled elements.
- Do not add CSS-in-JS libraries, styled-components, or inline style objects.
- Keep custom CSS to a minimum -- Tailwind utility classes should cover nearly everything.
- Motion follows `dev-skills/ui-motion`: Motion (`motion/react`) for shared elements, presence, measured size changes and gestures, CSS transitions for simple states, and nothing that runs while the page is idle.

### When adding new components

1. Check whether a suitable shadcn/ui component already exists in `src/components/ui/`.
2. If not, install it from shadcn/ui (`npx shadcn@latest add <component>`).
3. Only if shadcn/ui genuinely does not cover the use case, build a custom component -- but compose it from shadcn primitives and follow the same patterns (forwardRef, cn() utility, variant props via class-variance-authority).
4. Place shared components in `src/components/`. Page-specific components can live alongside their page or in a sub-folder.

## Project Structure

```
src/
├── App.tsx                  # Root: routing + providers
├── main.tsx                 # Entry point
├── index.css                # Global styles, Tailwind directives, CSS variables
├── pages/                   # Route-level components
├── components/
│   ├── Layout.tsx           # Main layout (sidebar + content)
│   ├── Sidebar.tsx          # Navigation sidebar
│   ├── ui/                  # shadcn/ui components (do not hand-edit)
│   ├── assistant-ui/        # AI assistant thread components
│   └── setup/               # Onboarding/pairing flow
├── contexts/                # React context providers
├── runtime/                 # WebSocket client, types, store, hooks
├── monitors/                # Agent/resource monitoring
├── hooks/                   # Custom React hooks
├── lib/
│   └── utils.ts             # cn() helper (clsx + tailwind-merge)
└── test/                    # Tests (Vitest + JSDOM)
```

## Conventions

- **Path alias**: `@/` maps to `src/`.
- **Naming**: `use*` for hooks, `*Provider` for context wrappers, `*Page` or just the noun for pages.
- **State**: server state in React Query, UI state in React Context, form state in React Hook Form.
- **Utilities**: use the `cn()` helper from `@/lib/utils` for conditional class merging. That file is shadcn's home for `cn()` (the shadcn CLI writes components that import it) and takes no new helpers: a new helper goes in a module under `src/lib/` named for its concept.
- **Exports and types**: new modules export by name. A default export is for a page loaded through `lazyWithRetry` (React `lazy` takes a module's default) and for tool config files; existing default exports stay. The UI compiles without `strict`, and with `noImplicitAny` and `strictNullChecks` off, so an untyped parameter is silently `any` and a missing null check goes unreported. New code types its parameters, adds no `any` and no cast that only silences the checker, and gives a new exported function a return type. Detail: [code-shape](../dev-skills/code-shape/SKILL.md).
- **Availability copy comes from `@/lib/modelAvailability`, never from your component.** That module owns the words, tones and selectable/unusable rule for every "you can't use this right now" state -- the chat model picker, the routing chain editor and the provider account rows all read from it, so the product says the same thing about the same state everywhere. Import `availabilityPresentation`, `availabilityToneClasses`, `formatAvailabilityUntil` and `nearestAvailabilityDeadline` rather than writing the string or the colour yourself -- a surface keeps its own GEOMETRY (padding, radius, icon) and takes only the palette from the map; if your surface needs a sentence at a scope the module does not cover, add it there instead of locally. Two rules travel with it. First, the module's tone slots are named for what they MEAN -- operator intent versus automatic -- and never for a colour, so a palette ruling changes the mapping in one place instead of every surface; read the current tone-to-class mapping from the module rather than assuming a colour from memory, because it has already been reversed once ([ui-design](../dev-skills/ui-design/SKILL.md) carries the ruling). Second, timed states carry no expiry event, so treat `until <= now` as not blocked and arm one `setTimeout` on `nearestAvailabilityDeadline` instead of polling.
- **React to a changed input at RENDER time, not in an effect.** A
  `useEffect` that derives state (or a ref) from a changed prop/URL/scope
  lands one committed paint LATE — the user sees a frame of stale UI (stale
  rows under a new heading, the old agent's welcome, a fade that engages
  after the flash it was meant to hide). Use the derived-state idiom instead:

  ```tsx
  const [seededKey, setSeededKey] = useState(key);
  if (seededKey !== key) {           // during render, before children
    setSeededKey(key);
    setRows(CACHE.get(key) ?? []);   // new input's data in the SAME commit
  }
  ```

  Pair it with a module-level cache when the data is fetched, so a revisited
  key paints instantly and the fetch only refreshes the cache. This bit us
  three times in one day (2026-07-04: `intendedAgentIdRef` vs the chat URL,
  the sidebar scope crossfade, `playHeroIntro` replay) — full history in
  [engram/inbox/2026-07-04-sidebar-nav-system-and-scope-cache-session.md](../engram/inbox/2026-07-04-sidebar-nav-system-and-scope-cache-session.md).
  Corollary: one-shot entrance animations (`animate-*` with `fill: both`)
  replay from their hidden first frame whenever a keyed subtree remounts —
  a "played once" gate must actually clear (state), not just guard the first
  mount of a component that never remounts.

## Scripts

```bash
npm run dev      # Dev server on port 3248
npm run build    # Production build
npm run lint     # ESLint
npm run test     # Vitest
```
