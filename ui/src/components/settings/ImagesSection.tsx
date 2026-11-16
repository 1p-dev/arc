import type { ReactNode } from "react";
import { useModelPurposes, type ModelPurposesState, type PurposeLists } from "@/gateway/modelPurposesApi";
import type { ListedKind } from "@/gateway/kindLists";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { ListScopeNote } from "@/components/settings/ListScopeNote";
import { useRowAccountTests } from "@/components/account-test/useRowAccountTests";
import { imagesTabPath, IMAGES_PAGE_LABEL, type ImagesTab } from "@/components/settings/image-tabs";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";

// Image Models has two tabs, and every list on them is the routing list (the
// routing experience, section 05, frames 3 and 4): "Right now", then the models
// used automatically in the order a call tries them, the line, and the models
// used only when a call names them.
// - Generation: the models the image_generate tool creates images with. One
//   order, whatever the chat model is, and the ChatGPT sign-in's image model is
//   a row like any other;
// - Vision: three lists down the page, each with its heading: the models that
//   describe the images an agent is sent, its videos, and its PDFs.
// Rows, places and order are the runtime's (`models.purposes`: `image-generation`,
// `image-description` and `video-description`, each with `lists`, and PDFs'
// beside the purposes as `pdfReading.lists`);
// a drag writes the order and a move across the line one switch (`KindLists`).
// A provider that was never connected has no row. No page here writes a config key.

// One definition per tab, each registered by the list it describes, so the
// assistant answers about the tab that is open.
const PANEL = { autoOpen: true, title: IMAGES_PAGE_LABEL, placeholder: "Ask about image models…" } as const;

const GENERATION_ASSIST_DEF = defineAssist({
  id: "settings-images",
  title: `${IMAGES_PAGE_LABEL}: Generation`,
  coverage: {
    level: "partial",
    notes:
      "The assistant generates images and can recommend image models; ordering the models on this tab is the " +
      "operator's choice. Generating is a tool, not this page.",
  },
  summary:
    "Admin → Image Models → Generation: the models the image-generation tool creates images with. Right now " +
    "names the model that would draw now. Used automatically is the order they are tried in: the first model " +
    "that can serve creates the image, and the next takes over when it fails. Only when you pick it is never " +
    "used by itself. The order is the same whichever chat model is in use, and a ChatGPT sign-in's image model " +
    "is a row like the others. A provider that was never connected has no row; a row whose account cannot " +
    "serve is greyed with the fix. A call that names its model is not " +
    `moved to another. The models that describe images are on the Vision tab (${imagesTabPath("vision")}). The ` +
    "assistant generates images and recommends models with its tools; the order is the operator's.",
  skills: ["ui-images"],
  panel: {
    ...PANEL,
    greeting: "I can generate an image, or help you order which models create them.",
  },
  prompts: [
    {
      id: "pick-image-model",
      label: "Which image model should I use?",
      prompt:
        "Help me order my image-generation models from the ones I have connected -- what each is " +
        "good at, and the cost trade-off.",
    },
    {
      id: "generate-image",
      label: "Generate an image",
      mode: "draft",
      prompt: "Generate an image for me: ",
    },
  ],
});

const VISION_ASSIST_DEF = defineAssist({
  id: "settings-images-vision",
  title: `${IMAGES_PAGE_LABEL}: Vision`,
  coverage: {
    level: "partial",
    notes:
      "The assistant describes images and can recommend a model for it; ordering the models on this tab is the " +
      "operator's choice. Describing is a tool, not this page.",
  },
  summary:
    "Admin → Image Models → Vision: three lists, the models that describe an image, a video or a PDF an agent " +
    "is sent. In each, Used automatically is the order they are tried in: the first model that can serve " +
    "describes it, and the next takes over when it fails; Only when you pick it is never used by itself. " +
    "Images are only described when the chat model cannot see them; the image tool uses the same list. A " +
    "provider that was never connected has no row; a row whose account cannot serve is greyed with the fix. " +
    `The models that create images are on the Generation tab (${imagesTabPath("generation")}). ` +
    "The assistant describes images and recommends models with its tools; the order is the operator's.",
  skills: ["ui-images"],
  panel: {
    ...PANEL,
    greeting: "I can describe an image, or help you order which models describe images and videos.",
  },
  prompts: [
    {
      id: "pick-image-understanding-model",
      label: "Which model should describe images?",
      prompt:
        "Help me order the models that describe the images, videos and PDFs my agents are sent, from the ones I have " +
        "connected, and explain when my chat model reads an image itself instead.",
    },
  ],
});

/**
 * The open tab's list. The page (`pages/admin/AdminImages.tsx`) owns the
 * address, the strip and the header, whose description is the tab's
 * explanation, so Generation's one list carries no heading of its own; Vision
 * has three, which are named. Only the open tab is mounted.
 */
export function ImagesSection({ tab }: { tab: ImagesTab }) {
  return (
    <Tabs value={tab} className="w-full">
      <TabsContent value="generation" className="mt-0">
        <ImageGenerationList />
      </TabsContent>
      <TabsContent value="vision" className="mt-0">
        <VisionLists />
      </TabsContent>
    </Tabs>
  );
}

/** One kind's list, from `models.purposes`, with the heading that names it on a tab of several. */
function KindSection({
  kind,
  lists,
  state,
  heading,
  description,
  what,
  use,
  label,
  automaticHint,
  notice,
}: {
  kind: Extract<ListedKind, "image-generation" | "image-description" | "video-description" | "pdf-reading">;
  lists: PurposeLists | undefined;
  state: ModelPurposesState;
  /** Absent on a tab with one list: the page's own header says what it is. */
  heading?: string;
  description?: ReactNode;
  what: string;
  use: string;
  label: string;
  automaticHint: ReactNode;
  notice?: ReactNode;
}) {
  const { purposes, loading, error, refresh } = state;
  // A row that runs on an account has Test: the Accounts page's own, on the account that would serve (never a real image).
  const accountTests = useRowAccountTests();
  const id = `${kind}-heading`;
  return (
    <section className="space-y-4" aria-labelledby={heading ? id : undefined} aria-label={heading ? undefined : label} data-kind={kind}>
      {heading ? (
        <div>
          <h2 id={id} className="text-lg font-semibold">
            {heading}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
        </div>
      ) : null}
      {notice}
      {error && !purposes ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : (
        <KindLists
          kind={kind}
          lists={lists}
          loading={loading && !purposes}
          refresh={refresh}
          what={what}
          use={use}
          label={label}
          automaticHint={automaticHint}
          renderControls={accountTests.controls}
          renderStatus={accountTests.status}
        />
      )}
    </section>
  );
}

/**
 * Generation: the image-generation rows of every provider the runtime can call,
 * the ChatGPT sign-in's image model among them, in the order a call tries them.
 */
function ImageGenerationList() {
  useAssistDefinition(GENERATION_ASSIST_DEF, "tab");
  const state = useModelPurposes();
  return (
    <KindSection
      kind="image-generation"
      lists={state.purposes?.purposes["image-generation"]?.lists}
      state={state}
      what="the image generation models"
      use="Making images"
      label="Image generation models"
      automaticHint="Tried in this order. The first that can serve creates the image."
      notice={
        <ListScopeNote scope="image-generation">
          When an agent names a model for an image, that model makes it instead of this list.
        </ListScopeNote>
      }
    />
  );
}

/**
 * Vision: the models that describe the images an agent is sent, then on lists
 * of their own its videos and its PDFs. PDFs' lists come beside the purposes
 * (`pdfReading`, the routing experience's lane 3); a gateway from before
 * 4.0.29 does not answer them, and the list is not drawn.
 */
function VisionLists() {
  useAssistDefinition(VISION_ASSIST_DEF, "tab");
  const state = useModelPurposes();
  const answers = state.purposes?.purposes;
  const custom = answers?.["image-description"]?.custom === true;
  const pdfs = state.purposes?.pdfReading?.lists;
  return (
    <div className="space-y-12">
      <KindSection
        kind="image-description"
        lists={answers?.["image-description"]?.lists}
        state={state}
        heading="Images"
        description="The models that describe an image an agent is sent when its chat model cannot see it, and the models the image tool uses. A chat model that sees images reads them itself."
        what="the image description models"
        use="Describing images"
        label="Image description models"
        automaticHint="Tried in this order. The first that can serve describes the image."
        notice={
          custom ? (
            <Notice>
              <NoticeText>
                This installation lists command-line describers in its config (tools.media.image). They run before the
                models below.
              </NoticeText>
            </Notice>
          ) : undefined
        }
      />
      <KindSection
        kind="video-description"
        lists={answers?.["video-description"]?.lists}
        state={state}
        heading="Video"
        description="The models that describe a video an agent is sent. Only some providers read video, so the list is shorter."
        what="the video description models"
        use="Describing video"
        label="Video description models"
        automaticHint="Tried in this order. The first that can serve describes the video."
      />
      {pdfs ? (
        <KindSection
          kind="pdf-reading"
          lists={pdfs}
          state={state}
          heading="PDFs"
          description="The models that read a PDF an agent is sent, when its chat model cannot read the file itself."
          what="the PDF models"
          use="Reading PDFs"
          label="PDF models"
          automaticHint="Tried in this order. The first that can serve reads the PDF."
        />
      ) : null}
    </div>
  );
}
