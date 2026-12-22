---
created: 2026-02-23
updated: 2026-02-23
---

# Typography Centralisation

## System font stack

Replaced DM Sans (Google Font) with `ui-sans-serif` system font stack: San Francisco on Mac, Segoe UI on Windows, Roboto on Android/Linux. Font family defined solely in `ui/tailwind.config.ts`, applied via `font-sans` utility. Google Fonts `@import` removed from `ui/src/index.css`.

Rationale: faster load (no external font download), native OS look, no Google Fonts CDN dependency.

## CSS custom properties

Added to `ui/src/index.css` `:root`:
- `--font-size-sidebar: 0.875rem` (14px)
- `--font-size-body: 1rem` (16px)

Body element uses `font-size: var(--font-size-body)`.

## Type scale

| Role | Class | Size |
|------|-------|------|
| Avatar initials | `text-[10px]` | 10px |
| Tertiary meta (model, tokens, badges) | `text-[10px]` | 10px |
| Secondary labels (timestamps, subtitles) | `text-xs` | 12px |
| Primary content (names, body, sidebar) | `text-sm` | 14px |
| Main body / section headings | `text-base` | 16px |
| Page headings | `text-xl` | 20px |
| Hero/stat values | `text-2xl` | 24px |

## Consistency fixes applied

1. `SessionRow.tsx:106` -- `text-[11px]` to `text-xs` (only 11px in codebase)
2. `Layout.tsx:37` -- page title `text-xs` to `text-sm` (was same size as subtitle)
3. `Settings.tsx:52` -- section h2 `text-sm` to `text-base` (was same size as body)
4. `Skills.tsx:82-83` -- skill name/emoji `text-base` to `text-sm` (other list pages use `text-sm`)
5. `Index.tsx:144` -- AgentSelector trigger avatar `text-xs` to `text-[10px]` (matched dropdown avatar)
6. `Agents.tsx:75` -- agent card h3 gained explicit `text-sm` (had no size class, rendered at 16px default)

## Exclusions

- Player One UI (`openclaw/ui/`) -- separate design system (Space Grotesk + JetBrains Mono + vanilla CSS), read-only
- shadcn/ui primitives (`ui/components/ui/*.tsx`) -- left at canonical sizes
- `Usage.tsx` -- Recharts axis ticks use inline `fontSize: 11` / `fontSize: "12px"` (Recharts API constraint)
- `calendar.tsx` -- `text-[0.8rem]` (12.8px) is shadcn default
