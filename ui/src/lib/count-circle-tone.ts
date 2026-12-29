/**
 * The quiet count circle worn on the app rail's entries, the chat list's rows (and folders), the Inbox's read waiting
 * count, and the status corner's running-jobs count: a soft warm step beyond the active/lit fill (`--sidebar-primary`)
 * towards the text colour (`--foreground`), so the circle stays visibly apart from every surface it meets — the
 * sidebar, an icon's pale tile, a hovered or selected row, a lit rail entry, and the floating corner controls (idle
 * and hovered) — in both themes using existing tokens. Opaque paint, so small digits keep ClearType on Windows.
 *
 * Written out in full because Tailwind only builds class names it can read.
 */
export const COUNT_CIRCLE_FILL =
  "bg-[color-mix(in_srgb,hsl(var(--sidebar-primary))_86%,hsl(var(--foreground)))] text-foreground";
