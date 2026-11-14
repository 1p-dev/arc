import type { ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { useModelPurposes, type ModelPurpose, type ModelPurposesState } from "@/gateway/modelPurposesApi";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { imagesTabPath, IMAGES_PAGE_LABEL, type ImagesTab } from "@/components/settings/image-tabs";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";

// Image Models has two tabs, and every list on them is two lists (routable model
// lists plan, phase 5): the routable one is the order a call picks in, first row
// first, and the next row serves when one cannot; the lower one is never picked
// by itself and still works when a call names its model.
// - Generation: the models the image_generate tool creates images with. One
//   order, whatever the chat model is, and the ChatGPT sign-in's image model is
//   a row like any other;
// - Vision: the models that describe the images an agent is sent, and the models
//   that describe its videos, a list of its own.
// Rows and the order are the runtime's (`models.purposes`: `image-generation`,
// `image-description` and `video-description`, each with `lists`); a move writes
// both lists (`routing.kind.set`) and Reset returns the catalogue's order. No
// page here writes a config key.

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
    "Admin → Image Models → Generation: the models the image-generation tool creates images with, in two " +
    "lists. The routable list is the order they are tried in: the first model that can serve creates the " +
    "image, and the next takes over when it fails. The Not routable list is never picked by itself. The order " +
    "is the same whichever chat model is in use, and a ChatGPT sign-in's image model is a row like the others. " +
    "Rows whose provider cannot serve are greyed out with the reason. A call that names its model is not " +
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
    "Admin → Image Models → Vision: the models that describe an image or a video an agent is sent, each in two " +
    "lists. The routable list is the order they are tried in: the first model that can serve describes it, and " +
    "the next takes over when it fails. The Not routable list is never picked by itself. Images are only " +
    "described when the chat model cannot see them; the image tool uses the same list. Rows whose provider " +
    `cannot serve are greyed out with the reason. The models that create images are on the Generation tab (${imagesTabPath("generation")}). ` +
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
        "Help me order the models that describe the images and videos my agents are sent, from the ones I have " +
        "connected, and explain when my chat model reads an image itself instead.",
    },
  ],
});

/**
 * The open tab's list. The page (`pages/admin/AdminImages.tsx`) owns the
 * address, the strip and the header, whose description is the tab's
 * explanation, so Generation's one list carries no heading of its own; Vision
 * has two, which are named. Only the open tab is mounted.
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

function Loading() {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" /> Loading models…
    </div>
  );
}

/** One kind's two lists, from `models.purposes`, with the heading that names them. */
function KindSection({
  purpose,
  state,
  heading,
  description,
  what,
  routableHint,
  notRoutableHint,
  notice,
}: {
  purpose: Extract<ModelPurpose, "image-generation" | "image-description" | "video-description">;
  state: ModelPurposesState;
  /** Absent on a tab with one list: the page's own header says what it is. */
  heading?: string;
  description?: ReactNode;
  what: string;
  routableHint: ReactNode;
  notRoutableHint: ReactNode;
  notice?: ReactNode;
}) {
  const { purposes, loading, error, refresh } = state;
  const lists = purposes?.purposes[purpose]?.lists;
  const id = `${purpose}-heading`;
  return (
    <section
      className="space-y-4"
      aria-labelledby={heading ? id : undefined}
      aria-label={heading ? undefined : what}
      data-kind={purpose}
    >
      {heading ? (
        <div>
          <h2 id={id} className="text-lg font-semibold">
            {heading}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">{description}</p>
        </div>
      ) : null}
      {notice}
      {loading && !purposes ? (
        <Loading />
      ) : error && !purposes ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : (
        <KindLists
          kind={purpose}
          lists={lists}
          refresh={refresh}
          what={what}
          routableHint={routableHint}
          notRoutableHint={notRoutableHint}
        />
      )}
    </section>
  );
}

/**
 * Generation: the image-generation rows of every provider the runtime can call,
 * the ChatGPT sign-in's image model among them, in the order a call tries them.
 * A row whose provider is not connected, is switched off or has its model
 * ignored stays in its list, greyed with the reason.
 */
function ImageGenerationList() {
  useAssistDefinition(GENERATION_ASSIST_DEF, "tab");
  const state = useModelPurposes();
  return (
    <KindSection
      purpose="image-generation"
      state={state}
      what="the image generation models"
      routableHint="Tried first to last. The first model that can serve creates the image, and the next one takes over when it fails."
      notRoutableHint="Never picked by itself or as a failover. Still creates an image when a call names it."
    />
  );
}

/**
 * Vision: the models that describe the images an agent is sent, and, on a list
 * of its own, the models that describe its videos.
 */
function VisionLists() {
  useAssistDefinition(VISION_ASSIST_DEF, "tab");
  const state = useModelPurposes();
  const custom = state.purposes?.purposes["image-description"]?.custom === true;
  return (
    <div className="space-y-10">
      <KindSection
        purpose="image-description"
        state={state}
        heading="Images"
        description="The models that describe an image an agent is sent when its chat model cannot see it, and the models the image tool uses. A chat model that sees images reads them itself."
        what="the image description models"
        routableHint="Tried first to last. The first model that can serve describes the image, and the next one takes over when it fails."
        notRoutableHint="Never picked by itself or as a failover."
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
        purpose="video-description"
        state={state}
        heading="Video"
        description="The models that describe a video an agent is sent. Only some providers read video, so the list is shorter."
        what="the video description models"
        routableHint="Tried first to last. The first model that can serve describes the video, and the next one takes over when it fails."
        notRoutableHint="Never picked by itself or as a failover."
      />
    </div>
  );
}

