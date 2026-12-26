/**
 * To-do lists in the thread layout gallery (gallery-thread-layout.tsx): `?thread=todo-unnamed` is a chat's one unnamed
 * list, `?thread=todo-named` a named one, `?thread=todo-two` two named lists in one reply, and `?thread=todo-own` a named
 * list beside one the agent keeps hidden, which only the reply's steps hold. Shot by gallery-thread-todos.shoot.mjs.
 */
import type { ThreadMessageLike } from "@assistant-ui/react";

type Status = "pending" | "in_progress" | "completed";
type Row = readonly [status: Status, text: string, detail?: string];

const STALL: readonly Row[] = [
  ["completed", "Book the pitch"],
  ["completed", "Work out how much stock to take", "Last year's sales plus a tenth, less the candles."],
  ["in_progress", "Make the price cards"],
  ["pending", "Plan who works which hours"],
  ["pending", "Pack the card reader and the change"],
];
const OWN: readonly Row[] = [
  ["completed", "Check the stock sheet against last year's sales"],
  ["completed", "Compare the pitch fee with the invoice"],
  ["in_progress", "Read the market's rules on price signs"],
  ["pending", "Look at Saturday's weather again on Friday"],
];
const DELIVERIES: readonly Row[] = [
  ["completed", "Move the two early drops to Friday"],
  ["in_progress", "Ask the driver about the 4 pm run"],
  ["pending", "Tell customers about the new times"],
];

const call = (toolCallId: string, toolName: string, args: Record<string, string>, result: string) => ({
  type: "tool-call" as const,
  toolCallId,
  toolName,
  args,
  argsText: "{}",
  result,
});
const listOf = (rows: readonly Row[]) => ({
  revision: 1,
  updatedAt: 1,
  items: rows.map(([status, text, detail], index) => ({ id: `item-${index}`, text, status, ...(detail ? { detail } : {}) })),
});
const todo = (id: string, args: Record<string, string>, answer: Record<string, unknown>) =>
  call(id, "todo", { action: "edit", ...args }, JSON.stringify({ status: "ok", action: "edit", ...answer }));
const shown = (id: string, list: string, rows: readonly Row[]) => todo(id, { list }, { list, ...listOf(rows) });

const text = (value: string) => ({ type: "text" as const, text: value });
const INTRO = text("The pitch is booked and the stock is worked out. I'm on the price cards now.");
const END = text("I'll show you the price cards before anything is printed.");
const READ_STOCK = call("read-stock", "read", { path: "stock-sheet.csv" }, "ok");
const FETCH = call("fetch-rules", "web_fetch", { url: "https://wintermarket.example/stallholders" }, "ok");
const READ_PRICES = call("read-prices", "read", { path: "price-list.csv" }, "ok");
const WRITE_CARDS = call("write-cards", "write", { path: "price-cards.docx" }, "ok");

type Scene = { ask: string; reply: ThreadMessageLike["content"] };
const ASK = "Can you get everything ready for our stall at the winter market on Saturday?";

export const TODO_SCENES: Readonly<Record<string, Scene>> = {
  "todo-unnamed": { ask: ASK, reply: [READ_STOCK, INTRO, todo("t1", {}, listOf(STALL)), END] },
  "todo-named": { ask: ASK, reply: [READ_STOCK, INTRO, shown("t1", "Winter market stall", STALL), END] },
  "todo-two": {
    ask: "Can you get the winter market stall ready, and keep Saturday's deliveries on track too?",
    reply: [
      READ_STOCK,
      text("Both are under way. The pitch is booked, and the two early drops have moved to Friday."),
      shown("t1", "Winter market stall", STALL),
      shown("t2", "Saturday deliveries", DELIVERIES),
    ],
  },
  "todo-own": {
    ask: ASK,
    reply: [
      READ_STOCK,
      FETCH,
      todo("t0", { list: "Stall checks" }, { hiddenList: { list: "Stall checks", ...listOf(OWN) } }),
      INTRO,
      shown("t1", "Winter market stall", STALL),
      READ_PRICES,
      WRITE_CARDS,
      END,
    ],
  },
};
