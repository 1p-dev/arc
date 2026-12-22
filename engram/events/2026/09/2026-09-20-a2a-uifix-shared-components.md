> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A new hook in a shared UI component reds an unrelated ui suite, and it reads as a product crash

2026-09-20, lane `{uifix}` of the A2A agent-sharing round. Worktree `player-one-lanes/a2a-uifix`, branch `lane/a2a-uifix`.

## What happened

Two A2A lanes added a roster read to a shared component each: `{02n}` put `useAgentList()` in `ui/src/components/assistant-ui/thread/composer.tsx:876` for the external-audience notice, and `{01u}` put `isRemoteAgent(agent)` in `ui/src/pages/Agents.tsx:809` for the remote badge. Both lanes ran their own ui test files and were green. The whole ui suite was 11 red in two files neither lane had heard of: `home-quick-actions-photo.test.tsx` (7) and `agents-project-scope.test.tsx` (4).

Neither was a product defect. Both were the same trap in two different modules.

## The trap

A `vi.mock` factory that lists a module's exports by hand replaces the WHOLE module. Every export it does not name becomes a proxy that throws on access. So a suite that stubs a shared module for the two hooks its component used last year goes red the moment any feature makes that component read a third.

```ts
// home-quick-actions-photo.test.tsx, before
vi.mock("@/monitors/hooks", () => ({
  useSingleModelLookup: () => ({ model: undefined }),
  splitModelRef: () => [undefined, undefined],
}));
```

`useAgentList` is not in that list, so the composer's new call got the proxy.

## Why it reads as a product crash and is not one

The error names the component and a line inside it:

```
Error: [vitest] No "useAgentList" export is defined on the "@/monitors/hooks" mock. Did you forget to return it from "vi.mock"?
 ❯ Composer src/components/assistant-ui/thread/composer.tsx:876:26
```

The stack frame is the component, so the report that reaches a coordinator is "the composer dies at line 876", which is indistinguishable from a missing provider until someone reads the first line. The tell is the `[vitest]` prefix: that message is raised by the mock proxy vitest installs in place of a module named in a `vi.mock` factory, and there is no such proxy in a browser bundle. **Before investigating a component, check whether the module named in the error is under a `vi.mock` in that test file.**

## The fact that settled the product question

`useAgentList` needs no provider, no context and no gateway. It reads a module-level singleton and degrades to an empty list:

```ts
// ui/src/monitors/hooks.ts:62
export function useAgentList(): AgentEntry[] {
  const { data } = useAgentsMonitor();   // useMonitor(agentsMonitor)
  return data?.agents ?? [];
}
```

`agentsMonitor` is constructed at import in `ui/src/monitors/instances.ts`, and `ResourceMonitor` starts with `_data = null`. So before the gateway connects, every consumer gets `[]`. `isRemoteAgent` in `ui/src/lib/agent-detail-policy.ts` is a pure function over a plain object. Neither can throw at any mount point.

Proven rather than read: deleting the `@/monitors/hooks` factory from `home-quick-actions-photo.test.tsx` made all 7 tests pass against the real hook, in the real `Composer`, in jsdom, with nothing started.

## Why this is a standing property, not one bad file

Twenty-plus files in `ui/src/test/` mock `@/monitors/hooks` with a hand-listed factory. They are all green, and each is fine for the component it renders. The trap only fires when a SHARED component gains a hook, and then it fires in a suite whose subject has nothing to do with the change -- a photo button, a project-scope gallery. That is why the round's house rule follows mechanically:

> **A lane that changes a shared UI component runs the whole ui suite, not only its own files.**

The ui suite is light (about 3,455 tests), so this costs one run.

## The fix, both shapes

Prefer removing the stub when the real module is cheap. `@/monitors/hooks` loads fine in jsdom, so `home-quick-actions-photo.test.tsx` simply dropped its factory and got faster.

Where an override is genuinely needed, use the partial form, which survives a feature adding an export:

```ts
vi.mock("@/lib/agent-detail-policy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/agent-detail-policy")>()),
  canChatWithAgent: () => false,
}));
```

## The second finding: neither A2A behaviour was pinned where it is decided

`a2a-remote-agent-controls.test.ts` pinned `isRemoteAgent` as a function; `remote-author-presentation.test.tsx` pinned the notice's sentence and the leaf that draws it. Nothing asserted that the composer ASKS or that the card DRAWS. Deleting either addition failed no test. A pure-function pin plus a leaf pin leaves the wiring between them unguarded, and the wiring is what a later refactor drops.

Both are now pinned at the mount point, and both proven by mutation (baseline and restore counts printed, exact reverse pair, `trap restore EXIT`):

- `ui/src/test/a2a-composer-external-audience.test.tsx` (new) renders the real `Composer` with `useAgentList` swapped: an `a2a` entry shows the notice under the roster's display name, an `embedded` one shows nothing, an empty roster renders with nothing to say and no throw. Mutating the composer's render condition: 3 passed -> 1 failed.
- `agents-project-scope.test.tsx` marks its `beta` fixture `executionKind: "a2a"` and asserts exactly one `[data-remote-agent-badge]`, in Beta's name row and not Alpha's. Mutating the badge condition: 7 passed -> 1 failed.

Selected by the data attribute, never by the badge's words, so the pin survives translation.

## Suggested home

The mock-factory trap and its diagnostic signature belong in `dev-skills/testing-isolation` (it owns mocks and batch-only failures). Left for `{a80}` to place rather than edited from this lane, since the dev-skills tree is shared and the house rule is being recorded at round level.

## Current retrieval

- an internal note
