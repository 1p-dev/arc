import { tabRoutePath } from "@/lib/tab-routes";

/**
 * Admin > Image Models' tabs (operator, 2026-09-25), each its own route, so a
 * deep link opens the list it means and Back walks between them. Generation is
 * at the bare path, so an older link to the page lands on it.
 *
 * Here rather than in the page so the page, the lists and the tests read one
 * list.
 */
export type ImagesTab = "generation" | "vision";

export const IMAGES_BASE_PATH = "/admin/images";

export const IMAGES_PAGE_LABEL = "Image Models";

/** In strip order. */
export const IMAGES_TABS: readonly ImagesTab[] = ["generation", "vision"];

/** The tab at the bare path. */
export const IMAGES_DEFAULT_TAB: ImagesTab = "generation";

export const IMAGES_TAB_INFO: Record<ImagesTab, { label: string; description: string; prompt: string }> = {
  generation: {
    label: "Generation",
    description:
      "The models that create new images, in the order the image generation tool tries them: the first that can serve creates the image, and the next one does when it fails. Image generation is billed per image and always uses a connected provider's credentials.",
    prompt:
      "Explain image generation: which models create new images and in what order they are tried, how it differs from the models my agents chat with, what it costs, and when to change the order.",
  },
  vision: {
    label: "Vision",
    description:
      "The models that describe an image or a video your agent is sent, in the order they are tried. Images are described only when the chat model cannot see them; a chat model that sees images reads them itself. The image tool uses the same list.",
    prompt:
      "Explain vision: which models describe the images and videos my agents are sent and in what order, when my chat model reads an image itself instead, and when to change the order.",
  },
};

/** The path a tab lives at: `/admin/images` for Generation, `/admin/images/vision` for Vision. */
export function imagesTabPath(tab: ImagesTab): string {
  return tabRoutePath(IMAGES_BASE_PATH, IMAGES_DEFAULT_TAB, tab);
}
