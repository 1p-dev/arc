import { afterEach, describe, expect, it, vi } from "vitest";
import { modelsHandlers } from "../gateway/server-methods/models.js";
import { bundledCatalogue, replaceCatalogue } from "./catalogue-holder.js";
import { curatedCatalogueNews } from "./curated-models.js";

// The catalogue's `news` reaches the UI through the `models.news` RPC, which
// answers the catalogue in hand: its revision and its Markdown news, or null.
// The UI shows a revision's news once, so the answer must follow a refresh
// straight away, including one that changed only the news (which fires no
// catalogue-changed event, so nothing else would tell the gateway). The items
// since a revision (news history) are held in catalogue-news-history.test.ts.

async function modelsNews(): Promise<unknown> {
  const respond = vi.fn();
  await modelsHandlers["models.news"]({
    params: {},
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method: "models.news" },
    isWebchatConnect: () => false,
  });
  expect(respond).toHaveBeenCalledTimes(1);
  const [ok, payload, error] = respond.mock.calls[0] as [boolean, unknown, unknown];
  expect(ok).toBe(true);
  expect(error).toBeUndefined();
  return payload;
}

describe("models.news", () => {
  afterEach(() => {
    replaceCatalogue(bundledCatalogue());
  });

  it("answers the bundled catalogue's revision and news", async () => {
    const bundled = bundledCatalogue();
    expect(await modelsNews()).toMatchObject({ revision: bundled.revision, news: bundled.news });
    expect(curatedCatalogueNews()).toEqual({ revision: bundled.revision, news: bundled.news });
  });

  it("answers a revision that changed only the news as soon as it is swapped in", async () => {
    const bundled = bundledCatalogue();
    const news = "## Revision news\n\nNothing moved; this revision only carries news.";
    replaceCatalogue({ ...bundled, revision: bundled.revision + 1, news });
    expect(await modelsNews()).toMatchObject({ revision: bundled.revision + 1, news });
  });

  it("answers null news for a revision that carries none", async () => {
    const bundled = bundledCatalogue();
    replaceCatalogue({ ...bundled, revision: bundled.revision + 2, news: null });
    expect(await modelsNews()).toMatchObject({ revision: bundled.revision + 2, news: null });
  });
});
