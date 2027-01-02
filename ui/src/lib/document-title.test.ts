import { describe, expect, it } from "vitest";
import { documentTitle } from "./document-title";

const instanceName = "Acme";
const title = (pathname: string, chatTitle: string | null = null) =>
  documentTitle({ instanceName, pathname, chatTitle });

describe("the browser tab title", () => {
  describe("a chat leads with the conversation", () => {
    it("names an open chat first, then the installation", () => {
      expect(title("/chat/agent/main/aa/0f3c", "Quarterly plan")).toBe("Quarterly plan | Acme");
    });

    it("shows the installation alone until the chat's row arrives", () => {
      expect(title("/chat/agent/main/aa/0f3c", null)).toBe("Acme");
    });

    it("names a blank chat New Chat, on every new-chat route", () => {
      expect(title("/")).toBe("New Chat | Acme");
      expect(title("/chat")).toBe("New Chat | Acme");
      expect(title("/chat/scarlett")).toBe("New Chat | Acme");
    });

    it("treats the Sidekick panel's chats as chats", () => {
      expect(title("/sidekick/main/0f3c", "Quarterly plan")).toBe("Quarterly plan | Acme");
    });
  });

  describe("every other page leads with the installation", () => {
    it("names a menu page by its menu label", () => {
      expect(title("/dashboard")).toBe("Acme | Dashboard");
      expect(title("/manage/flows")).toBe("Acme | Flows");
      expect(title("/admin")).toBe("Acme | Overview");
      expect(title("/admin/routing")).toBe("Acme | Routing & Models");
      expect(title("/admin/memory/accounts")).toBe("Acme | Memory Accounts");
    });

    it("names a page under a menu row by that row, the deepest match", () => {
      expect(title("/manage/flows/flow/ws-1/nightly")).toBe("Acme | Flows");
      expect(title("/admin/routing/other/images")).toBe("Acme | Routing & Models");
      expect(title("/agents/scarlett/settings")).toBe("Acme | Agents");
    });

    it("names pages that have no menu row", () => {
      expect(title("/search")).toBe("Acme | Search");
      expect(title("/trash")).toBe("Acme | Trash");
    });

    it("falls back to the installation alone on an unknown page", () => {
      expect(title("/no-such-page")).toBe("Acme");
    });
  });

  it("leaves the Sidekick viewer window's own title alone", () => {
    expect(title("/sidekick/view")).toBeNull();
  });

  it("leaves the title of an item's own window to the item", () => {
    expect(title("/items/window/todo")).toBeNull();
    expect(title("/items/window/card/ui_market")).toBeNull();
  });
});
