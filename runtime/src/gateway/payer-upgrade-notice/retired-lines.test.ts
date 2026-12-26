/** An open entry on who pays keeps only the lines that are true. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askOperator, getOperatorRequest } from "../../channels/operator/registry.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { retireLinesOfOpenEntries } from "./retired-lines.js";

const KEY = "payer_upgrade_checked:accounts";
const RETIRED =
  "- While an account rests, another one answers (Main), and the chat now goes back to its own account afterwards.";
const STEP = "To take an account off a routing entry, remove the row.";
const NEXT_TIME = `**From the next time it happens**\n\n${RETIRED}`;

describe("retireLinesOfOpenEntries", () => {
  beforeEach(() => setOrchestrationDbPathForTests(":memory:"));

  afterEach(() => {
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
  });

  async function afterRetiring(context: string) {
    const source = { kind: "system" as const, id: "account-pools", label: "Account pools" };
    const question = "An update changed who pays";
    const { requestId } = await askOperator({ question, context, source, expectReply: false, dedupeKey: KEY });
    await retireLinesOfOpenEntries(["payer_upgrade_checked:pools", KEY]);
    return getOperatorRequest(requestId);
  }

  it("withdraws an entry that tells nothing else", async () => {
    const entry = await afterRetiring(`${NEXT_TIME}\n\n${STEP}`);
    expect(entry).toMatchObject({ status: "cancelled", cancelReason: "superseded" });
  });

  it("keeps the entry's other parts, without a heading and a step that have no line left", async () => {
    const other = "**Another pool pays**\n\n- Agent **nova** pays from **Client A**.";
    const entry = await afterRetiring(`${other}\n\n${NEXT_TIME}\n\n${STEP}`);
    expect(entry).toMatchObject({ status: "pending", context: other });
  });

  it("keeps the heading while another line stands under it", async () => {
    const entry = await afterRetiring(`${NEXT_TIME}\n- Channels ask them in the list's order.`);
    expect(entry?.context).toBe("**From the next time it happens**\n\n- Channels ask them in the list's order.");
  });

  it("leaves every other entry as it is", async () => {
    const context = "**Another pool pays**\n\n- Agent **nova** pays from **Client A**.";
    expect(await afterRetiring(context)).toMatchObject({ status: "pending", context, revision: 1 });
  });
});
