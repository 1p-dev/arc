/**
 * What a caller is told when its command is refused for want of authority.
 *
 * A control command from a sender the tenant has not authorised is dropped
 * before anything runs. On a shared room that silence is right: an unauthorised
 * sender in a group is not owed an explanation, and a refusal there is noise
 * the room did not ask for.
 *
 * On the platform's own internal channel it is not. The int-7 probe of mai sent
 * `/model player-one-dev-fake/tool-128k` over `chat.send` from a write-scoped
 * connection: the RPC answered `{"runId":...,"status":"started"}` and then
 * nothing happened at all -- no reply, no refusal, and `modelOverride` still
 * null (`.local/next-stage/mai-probe-int7.md`, abnormality 4). The refusal was
 * correct (`commands.ownerAllowFrom` is configured on that tenant, so
 * `requireOwner` is on); the caller was simply never told, and a client that
 * has been promised a started turn cannot tell a refusal from a hang.
 *
 * So the internal channel gets the sentence. It names the command back, says
 * nothing changed, and says who can run it -- and it says nothing about who
 * the sender is or what the allow-list holds.
 */

/** Only a plain slash command is echoed back; anything else is described. */
const COMMAND_NAME = /^\/[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

function commandName(commandBody: string): string {
  const first = commandBody.trim().split(/\s+/, 1)[0] ?? "";
  return COMMAND_NAME.test(first) ? first : "That command";
}

export function buildUnauthorizedCommandRefusal(commandBody: string): string {
  const name = commandName(commandBody);
  return (
    `${name} was not run: this sender is not authorised to run commands on this instance, ` +
    "so nothing was changed. Ask the instance owner to run it."
  );
}
