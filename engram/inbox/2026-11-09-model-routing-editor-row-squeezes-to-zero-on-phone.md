# ModelRoutingEditor row text collapses to zero width at phone width

Found while screenshotting the admin-models borderless pass
(ui/src/components/ModelRoutingEditor.tsx) at 390px in a standalone harness.
Pre-existing, not caused by that pass -- confirmed the row's internal layout
(grip, name column, effort select, arrows, trash) was untouched by the diff.

At narrow widths the row's `shrink-0` siblings (the grip, the `w-[104px]
shrink-0` effort select, the up/down arrows, the trash button) alone exceed
the available width, so the `flex-1 min-w-0` name column -- which has no
content-size floor once `min-w-0` is set -- shrinks all the way to 0 instead
of truncating with an ellipsis. The model name and provider badges disappear
and the effort control visually overlaps where the name should be. Measured
with a bounding-rect check: `nameRect.width: 0` at a 326px available row
width (390px viewport minus page/card padding).

Not fixed here (out of scope for a borders-and-switch visual pass; needs a
real responsive decision -- stack the effort control under the name, hide it
behind a menu on phone, or something else -- not a one-line class swap).
Worth a task before the admin models pages are called phone-ready.
