/**
 * What a typed RPC handler tells the caller when a config write lost a
 * compare-and-swap.
 *
 * "Reload the agent list and retry" was the old wording and it prescribed a
 * remedy that cannot work for a caller whose baseline is already fresh (#572):
 * such a caller is not stale, it is overtaken, so re-reading changes nothing.
 * What is true is that something else is writing config right now.
 *
 * One owner, because it is operator-facing contract text and more than one
 * handler says it: `agents.create`, `agents.delete` and `agents.update` through
 * `writeAgentConfigOrRespond`, and `skills.update` (#664). `config.set` keeps
 * its own sentence -- it has a base-hash contract, so re-running `config.get`
 * genuinely is the remedy there.
 *
 * The code is UNAVAILABLE, the same one a busy write lock answers with: both
 * mean "something else holds the config right now, try again", and a caller
 * retrying on code alone must not see two codes for one condition (six
 * concurrent writers on ai.host.example.com at 0.3.219 got four of one and one of
 * the other). INVALID_REQUEST said the caller had sent something wrong, which
 * it had not.
 */
export const CONFIG_WRITE_CONFLICT_MESSAGE =
  "another process was writing the config at the same time; nothing was changed -- try again shortly";
