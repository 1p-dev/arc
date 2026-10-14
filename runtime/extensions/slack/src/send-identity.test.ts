import { describe, expect, it } from "vitest";
import { createSlackSendTestClient, installSlackBlockTestMocks } from "./blocks.test-helpers.js";
import { noteSlackAgentNamesAvailable, slackAgentNamesUnavailable } from "./send-identity.js";

installSlackBlockTestMocks();
const { sendMessageSlack } = await import("./send.js");

function missingCustomizeScope(): Error {
  return Object.assign(new Error("An API error occurred: missing_scope"), {
    data: { error: "missing_scope", needed: "chat:write.customize" },
  });
}

// #904: on mai every message showed as the app ("Player One"), never the agent. A
// Slack app without chat:write.customize refuses the agent's name, and Player One
// posted again as the app with only a verbose log to say why.
describe("posting as the agent", () => {
  it("records that Slack refused the agent's name, and posts as the app", async () => {
    noteSlackAgentNamesAvailable("default");
    const client = createSlackSendTestClient();
    client.chat.postMessage.mockRejectedValueOnce(missingCustomizeScope());

    const result = await sendMessageSlack("channel:C123", "Done.", {
      token: "xoxb-test",
      client,
      identity: { username: "Mai", iconEmoji: ":robot_face:" },
    });

    expect(result.messageId).toBeTruthy();
    expect(client.chat.postMessage).toHaveBeenCalledTimes(2);
    expect(client.chat.postMessage.mock.calls[1]?.[0]).not.toHaveProperty("username");
    expect(slackAgentNamesUnavailable("default")).toBe(true);
  });

  it("clears it once Slack takes the agent's name again", async () => {
    const client = createSlackSendTestClient();
    client.chat.postMessage.mockRejectedValueOnce(missingCustomizeScope());
    await sendMessageSlack("channel:C123", "Done.", { token: "xoxb-test", client, identity: { username: "Mai" } });
    expect(slackAgentNamesUnavailable("default")).toBe(true);

    await sendMessageSlack("channel:C123", "Done again.", {
      token: "xoxb-test",
      client,
      identity: { username: "Mai" },
    });

    expect(client.chat.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ username: "Mai" });
    expect(slackAgentNamesUnavailable("default")).toBe(false);
  });

  it("says nothing for a message sent as the app on purpose", async () => {
    noteSlackAgentNamesAvailable("default");
    const client = createSlackSendTestClient();

    await sendMessageSlack("channel:C123", "Plain.", { token: "xoxb-test", client });

    expect(slackAgentNamesUnavailable("default")).toBe(false);
  });
});
