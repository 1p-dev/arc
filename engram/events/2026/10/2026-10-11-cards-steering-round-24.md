> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# Cards steering, round 24: the recipe shape names verified

Lane cards-steering (an internal plan), branch `lane/cards-steering-6`, on `main` at `13bbb0b85` (recipes renamed for their shape, with a hint each in the Recipes line).

- No agent called an old recipe name in 136 `ui_show` calls; cards shown under the old names in round 23 still read on the new build.
- The hints steer: the agents choose by the words in brackets before fetching ("progress (phases, states, figures)", "time-slots (days of timed entries, to show or pick)"). A hint that names a case wins over the prompt's rules: "chats" in `linked-rows` carded the nine chat links on both models; "a release" in `tabbed-detail` put a changelog behind tabs.
- A hint that does not match its recipe body sends the agent to compose: `time-slots` still draws an approval plan, `sections` a priced menu.
- Fixed link labels in recipes ("See the hotel", "See the restaurant") mislabel a card used for another kind.

## Current retrieval

- an internal note
- [UI cards: Cards prompt section, skills, steering and the fluency harness](../../../concepts/projects/ui-cards-teaching-and-steering.md)
- an internal note
