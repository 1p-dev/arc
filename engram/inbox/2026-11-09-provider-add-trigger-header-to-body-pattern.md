# A page-header action that opens a dialog the page body owns

Needed when the operator asked for the Providers page's "Add provider"
button to move from the bottom of the list (inside `ProvidersSection`) to
the top right of the title (Settings.tsx's `PageHeader` `actions`, a
sibling render tree, not a parent/child of the section). The dialog's open
state, the provider list and `onProviderAdded` all live inside
`ProvidersSection`; lifting all of that into `Settings.tsx` to reach the
header was the heavier option.

What shipped instead: `ui/src/components/settings/provider-add-trigger.tsx`,
a small context (`ProviderAddTriggerProvider`, `useRegisterProviderAddTrigger`,
`ProviderAddButton`). The section registers its own `openModal` (or `null`
while the list is empty, since the empty state carries its own CTA) with
`useRegisterProviderAddTrigger`; the header renders `ProviderAddButton`,
which calls whatever is registered and hides itself when nothing is. One
gotcha worth remembering next time: the registered function MUST be a
referentially stable value (`useMemo`, not an inline arrow), and the
Provider's context value must itself be memoized (`useMemo({ open, register })`)
-- otherwise every re-register spins the Provider's state and the
consumer's re-render into each other. Proved safe with a throwaway harness
(`dev-cards/harness-provider-trigger.tsx`, deleted after): a child that
re-renders 40+ times on its own settles at the same render count with the
trigger wired up, with no console warnings.

`ProvidersSection` also renders in `embedded` mode (`BootstrapGate.tsx`,
`UpdateGate.tsx`), outside any `PageHeader` and outside the
`ProviderAddTriggerProvider` tree -- the registration hook no-ops there
(`useContext` returns `null`), so embedded mode keeps its own bottom-of-list
button, gated on `embedded`. Missing this the first time silently removed
"Add provider" from both gate flows once the list stopped being empty.

If another page ever wants the same header-triggers-body-dialog shape, this
file is the pattern to copy rather than re-deriving it.
