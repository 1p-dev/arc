# The sidebar's project picker closes on an outside press, and the person's card steps aside

Frank (2026-11-15): "when the project selector is open remove the lower login/user area, and the projects selector should close when any other click is made outside of it". Commit 53434f4843.

## What changed

- **The card hides with the chat list.** `SidebarUserCard` now sits inside Sidebar's `data-sidebar-below-project` wrapper (`contents` normally, `hidden` while `projectPickerOpen`), so the desktop column's inline picker fills the column to its foot. The card keeps `mt-auto`: a `contents` wrapper leaves it a flex child of the aside. The picker's bottom margin went from `mb-1.5` to `mb-2`, so the panel stands 8px off the foot as off either side (measured in Chromium: 8, 8, 8, and 4px from the New project row to the panel's edge).
- **An outside press closes it.** `ui/src/hooks/usePressOutside.ts` closes the inline picker on a pointerdown anywhere but the picker panel and its title row (capture phase). The row is excluded so the trigger's click still toggles it, and the avatar's own click closes it on the way to the Dashboard. A touch waits for the following click, as Radix's DismissableLayer does, so a finger scroll elsewhere leaves it open; any later pointerdown drops that wait. This overturns the 2026-10-23 behaviour (commit 5450b9e644), where an outside press left the picker open "as it leaves the agent list open"; the agent switcher's list in the chat list still stays open on an outside press.
- **Phone:** the drawer's picker is a modal Radix Popover, which already closed on an outside press (`project-selector.test.tsx`, "on a phone, dismisses the picker as an outside press"). The drawer only mounts where `useIsMobile()` is true, so the inline picker never appears inside it.

## For next time

- Something that opens in place with no Radix layer of its own (an inline panel, not a popover) can use `usePressOutside(active, [refs], onPressOutside)` instead of another document listener. `UsageCommandButton` still has its own `mousedown` copy.
- Pressing the sidebar's collapse icon or dragging the resize seam is an outside press too, so either closes the picker; neither was changed.
- Shots: `.local/arc-build/shots/project-picker/` (gallery-shell, 1280x800 at 2x, light and dark: closed, open, after an outside press).
