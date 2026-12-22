---
date: 2026-11-08
topic: one way to open a chat for a job (useStartChat: agent, Project, prompt, silently pinned skills via sessionOverrides.skills), the new-chat notice slot (HomeNotices), and the decision-model notice
---

# Start a chat for a job, with skills pinned silently

**Mechanism.** `ui/src/hooks/useStartChat.ts` returns `startChat({ prompt, agentId?, projectId?, skills?, hidden? })`.
It mints the session key (`createChatKickoffSessionKey`), assigns the Project with
`session_index.assignInitial` before the chat mounts (so the first send cannot race the header's
Project), moves the header to that Project, and navigates with the kickoff in router state
(`lib/chatKickoff.ts`). The kickoff's `skills` become the auto-send's `sessionOverrides.skills`.

**Runtime.** `sessionOverrides.skills` (protocol `SessionOverridesSchema`, `chat.appendMessage`'s
parser, the `agent` handler) is read by `runtime/src/sessions/start-skills.ts` (skill names only,
checked with `isSkillName`, de-duplicated, at most 8) and pinned into the session's `loadedSkills` in
the same store write that creates the entry, before the first turn. The prompt builder force-loads
them from turn one, as `skills_load` with `persistent` would. It is not a `sessions.patch` key: a
running chat's skills stay the agent's to load. Names still resolve through the agent's own
visibility, so a jailed agent cannot be handed a skill it cannot see (it reports a force-load miss).
`isSkillName` moved to the leaf module `agents/skills/skill-name.ts` so the gateway boundary can
import it without the resolver.

Before this, "silently use a skill" meant a hidden kickoff whose text told the agent to load it
(new Project dialog) or the site-assist marker's `skills` hint; both rely on the model obeying.

**Notice slot.** `ui/src/components/chat-home/notices/HomeNotices.tsx` is the slot above the
new-chat greeting (where `PlatformUpgradeNotice` sat alone). It renders a list of self-gating
notices in order: platform upgrade, then decision model. Adding a notice is adding it to that list.

**Decision-model notice.** Shows while `models.purposes` says the judge has no target: no usable
judgement provider with a default or a saved pick (an OpenAI key alone is not enough, its Decisions
API is never automatic). "Set one up" opens main in Default Project with the visible prompt "Help me
set up a decision model." and pins `decision-provider-setup` (runtime/assets/skill-data).
Hiding (operator, 2026-11-08), both in localStorage: the close button hides it on that device for
good; starting the setup chat snoozes it for 14 days, so it comes back if the setup was never
finished. It never shows while a decision model is usable.

**Naming (operator, 2026-11-08).** Judgement models are now called *decision models*. New copy and
the new skill use the new term; the existing skills, the Admin page (`/admin/judgement-models`) and
internal ids (`judgement` role, `agents.defaults.judgementModel`, the `judge` tool) are renamed later.
