/**
 * Discord timeout defaults, in core because core's schema help documents them.
 *
 * A leaf on purpose: zero imports, values only. `src/config/schema.help.ts`
 * interpolates both numbers into field help, and until 2026-08-19 it took them
 * straight from `extensions/discord/timeouts.ts`. That is a core -> extension
 * import, which the one-way dependency rule forbids and
 * `src/plugin-sdk/plugin-graph-budget.test.ts` fails on. It went unnoticed for
 * months because nothing on the provider path reached schema.help until
 * 6d166933e wired config/io.ts through the redaction chain, at which point
 * loading any provider plugin reached a channel extension.
 *
 * The discord monitor takes these from the SDK, so there is still one source of
 * truth; the clamping and normalisation stay in the extension, where the
 * protocol limits belong.
 */

export const DISCORD_DEFAULT_LISTENER_TIMEOUT_MS = 120_000;
export const DISCORD_DEFAULT_INBOUND_WORKER_TIMEOUT_MS = 30 * 60_000;
