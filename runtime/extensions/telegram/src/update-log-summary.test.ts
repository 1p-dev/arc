import { describe, expect, it } from "vitest";
import { summarizeTelegramUpdateForLog } from "./update-log-summary.js";

const SENTINEL = "SENTINEL-telegram-update";

describe("summarizeTelegramUpdateForLog", () => {
  it("describes a message update by ids, sizes and media kinds, never its content", () => {
    const line = summarizeTelegramUpdateForLog({
      update_id: 9001,
      message: {
        message_id: 17,
        message_thread_id: 3,
        chat: { id: -100123, type: "supergroup", title: `${SENTINEL} group` },
        from: { id: 42, first_name: `${SENTINEL} Ada`, username: `${SENTINEL}_ada` },
        caption: `${SENTINEL} caption`,
        document: { file_id: "f1", file_name: `${SENTINEL}.pdf` },
        contact: { phone_number: "+15550001111", first_name: SENTINEL },
      },
    });

    expect(line).toBe(
      `telegram update: id=9001 type=message chatId=-100123 chatType=supergroup messageId=17 topic=3 fromId=42 captionLen=${SENTINEL.length + 8} media=document,contact`,
    );
    expect(line).not.toContain(SENTINEL);
    expect(line).not.toContain("+15550001111");
  });

  it("describes a callback query by the message it sits on and the data's length", () => {
    const line = summarizeTelegramUpdateForLog({
      update_id: 5,
      callback_query: {
        id: "cb1",
        from: { id: 7, first_name: SENTINEL },
        data: `${SENTINEL}:choice`,
        message: { message_id: 11, chat: { id: 99, type: "private" }, text: SENTINEL },
      },
    });

    expect(line).toContain("type=callback_query");
    expect(line).toContain("chatId=99");
    expect(line).toContain("messageId=11");
    expect(line).toContain("fromId=7");
    expect(line).toContain(`dataLen=${SENTINEL.length + 7}`);
    expect(line).not.toContain(SENTINEL);
  });

  it("copes with an empty update", () => {
    expect(summarizeTelegramUpdateForLog(undefined)).toBe("telegram update: (empty)");
  });
});
