import { Minus, Plus, RotateCcw } from "lucide-react";
import { TransformComponent, TransformWrapper } from "react-zoom-pan-pinch";
import { cn } from "@/lib/utils";

// Lazy-loaded by FileViewer so react-zoom-pan-pinch (~80 kB) only downloads
// when an image is actually opened, not as part of the workspace route chunk.

function imageSrc(content: string, mime: string): string {
  if (content.startsWith("data:")) return content;
  return `data:${mime};base64,${content}`;
}

export default function ImageViewer({
  content,
  mime,
  directUrl,
  fileName,
  className,
}: {
  content: string;
  mime: string;
  directUrl?: string;
  fileName?: string;
  className?: string;
}) {
  if (!directUrl && !content) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading image...
      </div>
    );
  }

  const src = directUrl || imageSrc(content, mime);
  const zoomBtnCls =
    "inline-flex h-7 w-7 items-center justify-center rounded-xl text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer";
  return (
    <div
      className={cn(
        "relative flex items-center justify-center w-full h-[85vh] max-h-full overflow-hidden",
        className,
      )}
    >
      <TransformWrapper
        key={src}
        initialScale={1}
        minScale={1}
        maxScale={8}
        centerOnInit
        wheel={{ step: 0.2 }}
        doubleClick={{ mode: "zoomIn", step: 1 }}
      >
        {({ zoomIn, zoomOut, resetTransform }) => (
          <>
            <TransformComponent
              wrapperStyle={{ width: "100%", height: "100%" }}
              contentStyle={{
                width: "100%",
                height: "100%",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <img
                src={src}
                alt={fileName || "image"}
                className="max-h-full max-w-full object-contain select-none"
                draggable={false}
              />
            </TransformComponent>
            <div className="absolute bottom-4 right-4 z-10 flex gap-0.5 rounded-xl border border-border bg-card/80 p-1 shadow-lg backdrop-blur-sm">
              <button
                type="button"
                onClick={() => zoomOut()}
                title="Zoom out"
                className={zoomBtnCls}
              >
                <Minus className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => resetTransform()}
                title="Reset zoom"
                className={zoomBtnCls}
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => zoomIn()}
                title="Zoom in"
                className={zoomBtnCls}
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>
          </>
        )}
      </TransformWrapper>
    </div>
  );
}
