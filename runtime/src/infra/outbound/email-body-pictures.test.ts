import { describe, expect, it } from "vitest";
import { absolutiseBodyPictures } from "./email-body-pictures.js";

describe("an email body's workspace pictures", () => {
  it("are the chat's workspace's, and everything else is left as written", () => {
    const body =
      "![a](media/generated/w.jpg) ![b](<media/x y.png>) ![c](https://e.com/c.png) ![d](/abs/d.png) ![e](cid:e@x)";
    expect(absolutiseBodyPictures(body, "/ws/p1")).toBe(
      "![a](/ws/p1/media/generated/w.jpg) ![b](<media/x y.png>) ![c](https://e.com/c.png) ![d](/abs/d.png) ![e](cid:e@x)",
    );
    expect(absolutiseBodyPictures(body, undefined)).toBe(body);
  });
});
