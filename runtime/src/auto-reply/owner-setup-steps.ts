/**
 * How the owner names himself on the chat apps he uses, the one wording for every refusal that tells him. Every app is
 * named because the list, once it names anyone, decides on all of them (`ownerAllowFromConfigured`).
 */
export function ownerSetupSteps(channel: string | undefined): string {
  const channelExample = channel ? `${channel}:<your id>` : "<channel>:<your id>";
  const whoamiStep =
    channel === "slack"
      ? "mention this bot with /whoami in Slack (like @Arc /whoami), and send /whoami in any other chat app you use with Arc"
      : "send /whoami in every chat app you use with Arc";
  return (
    `first ${whoamiStep}, then ask your main agent in the web app ` +
    `to add each one, like "${channelExample}", to commands.ownerAllowFrom. ` +
    `From then on, owner commands in chat apps work only for the people on that list.`
  );
}
