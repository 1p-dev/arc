/**
 * Live browser check for `useSessionGroup` structural-only refetches:
 * - Non-structural `session_index.updated` chatter (`message`, `append_message`,
 *   `after_compaction`, `title`, `pin`) on already-known members triggers ZERO
 *   `session_group.get` refetches.
 * - Spawning a new child session (`session_start`, or an unknown child's first
 *   `message` carrying group lineage) DOES trigger a refetch and updates the
 *   rendered group view with the new child.
 * - Subsequent `message` events from that newly added child trigger ZERO
 *   refetches once it is in `group.members`.
 */
import { expect, test } from "@playwright/test";

const GALLERY = "/dev-cards/gallery-session-group.html";
const ROOT_KEY = "agent:main:aa:group-root";

test("group view ignores per-turn chatter on existing members and updates live when a new child session spawns", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
  });

  await page.goto(GALLERY);
  await expect(page.getByTestId("member-count")).toHaveText("1");
  await expect(page.getByTestId("agent-count")).toHaveText("1");
  await expect(page.getByTestId("child-count")).toHaveText("0");
  await expect(page.getByTestId(`member-${ROOT_KEY}`)).toContainText("Main chat");

  const initialCalls = await page.evaluate(() => window.__sessionGroupGallery.getCallCount());
  expect(initialCalls).toBe(1);

  // 1. Storm of non-structural events for the already-known root member.
  const stormCursor = await page.evaluate((rootKey) => {
    let last = 0;
    for (let i = 0; i < 10; i += 1) {
      last = window.__sessionGroupGallery.pushIndexEvent(rootKey, {
        action: "message",
        agentId: "main",
        rootKey,
      });
      last = window.__sessionGroupGallery.pushIndexEvent(rootKey, {
        action: "append_message",
        agentId: "main",
      });
      last = window.__sessionGroupGallery.pushIndexEvent(rootKey, {
        action: "title",
        agentId: "main",
      });
      last = window.__sessionGroupGallery.pushIndexEvent(rootKey, {
        action: "pin",
        agentId: "main",
      });
      last = window.__sessionGroupGallery.pushIndexEvent(rootKey, {
        action: "after_compaction",
        agentId: "main",
      });
    }
    return last;
  }, ROOT_KEY);

  // Wait for OrchestrationEventStream to poll and deliver every event, then wait past the 2 s refresh window.
  await expect
    .poll(() => page.evaluate(() => window.__sessionGroupGallery.getDeliveredCursor()), { timeout: 8_000 })
    .toBeGreaterThanOrEqual(stormCursor);
  await page.waitForTimeout(2_300);

  expect(await page.evaluate(() => window.__sessionGroupGallery.getCallCount())).toBe(1);

  // 2. Spawn a new child session (`session_start` with group lineage) -> group view MUST update live.
  const child1 = "agent:scout:subagent:child-1";
  await page.evaluate(
    ({ rootKey, childKey }) => {
      window.__sessionGroupGallery.addChild({
        key: childKey,
        agentId: "scout",
        label: "Scout researcher",
      });
      window.__sessionGroupGallery.pushIndexEvent(childKey, {
        action: "session_start",
        agentId: "scout",
        leadKey: rootKey,
        rootKey,
      });
    },
    { rootKey: ROOT_KEY, childKey: child1 },
  );

  await expect(page.getByTestId("member-count")).toHaveText("2", { timeout: 8_000 });
  await expect(page.getByTestId("agent-count")).toHaveText("2");
  await expect(page.getByTestId("child-count")).toHaveText("1");
  await expect(page.getByTestId(`member-${child1}`)).toContainText("Scout researcher (scout)");
  expect(await page.evaluate(() => window.__sessionGroupGallery.getCallCount())).toBe(2);

  // 3. Once child-1 is in group.members, its per-turn messages trigger zero additional refetches.
  const childChatterCursor = await page.evaluate(
    ({ rootKey, childKey }) => {
      let last = 0;
      for (let i = 0; i < 15; i += 1) {
        last = window.__sessionGroupGallery.pushIndexEvent(childKey, {
          action: "message",
          agentId: "scout",
          leadKey: rootKey,
          rootKey,
        });
      }
      return last;
    },
    { rootKey: ROOT_KEY, childKey: child1 },
  );

  await expect
    .poll(() => page.evaluate(() => window.__sessionGroupGallery.getDeliveredCursor()), { timeout: 8_000 })
    .toBeGreaterThanOrEqual(childChatterCursor);
  await page.waitForTimeout(2_300);
  expect(await page.evaluate(() => window.__sessionGroupGallery.getCallCount())).toBe(2);

  // 4. A second new child whose first observed event is `message` (before `session_start`) still updates the group view.
  const child2 = "agent:books:subagent:child-2";
  await page.evaluate(
    ({ rootKey, childKey }) => {
      window.__sessionGroupGallery.addChild({
        key: childKey,
        agentId: "books",
        label: "Books verifier",
      });
      window.__sessionGroupGallery.pushIndexEvent(childKey, {
        action: "message",
        agentId: "books",
        leadKey: rootKey,
        rootKey,
      });
    },
    { rootKey: ROOT_KEY, childKey: child2 },
  );

  await expect(page.getByTestId("member-count")).toHaveText("3", { timeout: 8_000 });
  await expect(page.getByTestId("agent-count")).toHaveText("3");
  await expect(page.getByTestId("child-count")).toHaveText("2");
  await expect(page.getByTestId(`member-${child2}`)).toContainText("Books verifier (books)");
  expect(await page.evaluate(() => window.__sessionGroupGallery.getCallCount())).toBe(3);

  expect(errors).toEqual([]);
});
