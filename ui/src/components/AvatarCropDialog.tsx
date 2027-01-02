/**
 * Avatar crop dialog.
 *
 * Square mode lets the user reposition and zoom inside a crop. Raw mode keeps
 * the complete source aspect ratio and only bounds its longest edge. Avatar
 * callers stay square by default; brand logos can opt into raw output.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ZoomIn, ZoomOut } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { AVATAR_CROP_EDGE } from "@/lib/avatar-sizes";
import { fitImageWithin } from "@/lib/image-output";
import { useBackCloses } from "@/hooks/useBackCloses";

const OUTPUT_SIZE = AVATAR_CROP_EDGE;
const WEBP_QUALITY = 0.85;
// MIN_ZOOM allows zooming out enough to fit a very wide or very tall
// image entirely inside the square crop frame. 0.1 covers extreme
// aspect ratios (10:1 wordmarks) without forcing the user to drop the
// asset more than once.
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4;
const DEFAULT_VIEWPORT = 280;

export type ImageOutputMode = "square" | "raw";

interface AvatarCropDialogProps {
  file: File | null;
  onConfirm?: (dataUrl: string) => void;
  onConfirmBlob?: (blob: Blob) => void;
  onCancel: () => void;
  title?: string;
  description?: string;
  outputType?: "image/png" | "image/webp";
  outputQuality?: number;
  viewportSize?: number;
  mode?: ImageOutputMode;
  allowModeChange?: boolean;
  onCloseAutoFocus?: (event: Event) => void;
}

export function AvatarCropDialog({
  file,
  onConfirm,
  onConfirmBlob,
  onCancel,
  title = "Adjust avatar",
  description,
  outputType = "image/webp",
  outputQuality = WEBP_QUALITY,
  viewportSize = DEFAULT_VIEWPORT,
  mode = "square",
  allowModeChange = false,
  onCloseAutoFocus,
}: AvatarCropDialogProps) {
  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [naturalW, setNaturalW] = useState(0);
  const [naturalH, setNaturalH] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [modeState, setModeState] = useState(() => ({ file, requested: mode, active: mode }));
  const dragStart = useRef({ x: 0, y: 0, panX: 0, panY: 0 });
  const viewportRef = useRef<HTMLDivElement>(null);
  useBackCloses(Boolean(file), onCancel);

  if (modeState.file !== file || modeState.requested !== mode) {
    setModeState({ file, requested: mode, active: mode });
  }
  const activeMode = allowModeChange ? modeState.active : mode;
  const resolvedDescription = description ?? (activeMode === "raw"
    ? "The complete image will be resized without changing its proportions."
    : "Drag to reposition. Scroll or use the slider to zoom.");

  // Load file into an object URL when it changes
  useEffect(() => {
    if (!file) {
      setImgSrc(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setImgSrc(url);

    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      setNaturalW(w);
      setNaturalH(h);
      // Reset state for new image. Compute the zoom value that makes
      // the ENTIRE image fit inside the square viewport (not just
      // cover it). The render uses
      //   imgDisplayW = w * (viewportSize / Math.min(w, h)) * zoom
      // so to fit, we need
      //   zoom = Math.min(w, h) / Math.max(w, h)
      // For square images that's 1 (fills, no margin). For a 10:1
      // wordmark it's 0.1 (huge margins above/below the wordmark) —
      // exactly what wide logos want. Clamped to MIN_ZOOM so we never
      // make the slider go negative.
      const aspectFit = w && h ? Math.min(w, h) / Math.max(w, h) : 1;
      setZoom(Math.max(MIN_ZOOM, aspectFit));
      setPan({ x: 0, y: 0 });
    };
    img.src = url;

    return () => URL.revokeObjectURL(url);
  }, [file]);

  // The image is scaled so its shortest side fills the viewport, then zoom is applied on top.
  const baseScale = naturalW && naturalH
    ? viewportSize / Math.min(naturalW, naturalH)
    : 1;
  const scale = baseScale * zoom;
  const imgDisplayW = naturalW * scale;
  const imgDisplayH = naturalH * scale;
  const rawPreviewSize = fitImageWithin(
    naturalW,
    naturalH,
    viewportSize,
    viewportSize,
    true,
  );
  const previewWidth = activeMode === "raw" && naturalW ? rawPreviewSize.width : viewportSize;
  const previewHeight = activeMode === "raw" && naturalH ? rawPreviewSize.height : viewportSize;

  // Clamp pan so the image always covers the viewport
  const clampPan = useCallback(
    (px: number, py: number, z?: number) => {
      const s = baseScale * (z ?? zoom);
      const dw = naturalW * s;
      const dh = naturalH * s;
      const maxX = Math.max((dw - viewportSize) / 2, 0);
      const maxY = Math.max((dh - viewportSize) / 2, 0);
      return {
        x: Math.min(Math.max(px, -maxX), maxX),
        y: Math.min(Math.max(py, -maxY), maxY),
      };
    },
    [baseScale, zoom, naturalW, naturalH, viewportSize],
  );

  // Pointer handlers for drag
  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault();
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
      setDragging(true);
      dragStart.current = { x: e.clientX, y: e.clientY, panX: pan.x, panY: pan.y };
    },
    [pan],
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!dragging) return;
      const dx = e.clientX - dragStart.current.x;
      const dy = e.clientY - dragStart.current.y;
      setPan(clampPan(dragStart.current.panX + dx, dragStart.current.panY + dy));
    },
    [dragging, clampPan],
  );

  const onPointerUp = useCallback(() => setDragging(false), []);

  // Wheel to zoom
  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      e.preventDefault();
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom - e.deltaY * 0.002));
      setZoom(next);
      setPan((p) => clampPan(p.x, p.y, next));
    },
    [zoom, clampPan],
  );

  // Slider change
  const onSliderChange = useCallback(
    (val: number[]) => {
      const next = val[0];
      setZoom(next);
      setPan((p) => clampPan(p.x, p.y, next));
    },
    [clampPan],
  );

  // Render cropped output
  const handleConfirm = useCallback(async () => {
    if (!imgSrc) return;

    const img = new Image();
    await new Promise<void>((resolve) => {
      img.onload = () => resolve();
      img.src = imgSrc;
    });

    const rawOutputSize = fitImageWithin(naturalW, naturalH, OUTPUT_SIZE, OUTPUT_SIZE);
    const canvas = activeMode === "raw"
      ? new OffscreenCanvas(rawOutputSize.width, rawOutputSize.height)
      : new OffscreenCanvas(OUTPUT_SIZE, OUTPUT_SIZE);
    const ctx = canvas.getContext("2d")!;
    if (activeMode === "raw") {
      ctx.drawImage(
        img,
        0,
        0,
        naturalW,
        naturalH,
        0,
        0,
        rawOutputSize.width,
        rawOutputSize.height,
      );
    } else {
      // Work out which square region of the natural image is visible.
      const srcSize = viewportSize / scale;
      const cx = naturalW / 2 - pan.x / scale;
      const cy = naturalH / 2 - pan.y / scale;
      const sx = cx - srcSize / 2;
      const sy = cy - srcSize / 2;
      ctx.drawImage(img, sx, sy, srcSize, srcSize, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
    }

    const blob = await canvas.convertToBlob({ type: outputType, quality: outputQuality });
    if (onConfirmBlob) {
      onConfirmBlob(blob);
      return;
    }
    if (!onConfirm) return;
    const reader = new FileReader();
    reader.onload = () => onConfirm(reader.result as string);
    reader.readAsDataURL(blob);
  }, [activeMode, imgSrc, scale, naturalW, naturalH, pan, outputType, outputQuality, viewportSize, onConfirm, onConfirmBlob]);

  return (
    <Dialog open={!!file} onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent
        className={viewportSize > DEFAULT_VIEWPORT ? "max-w-[440px]" : "max-w-sm"}
        onPointerDownOutside={(e) => e.preventDefault()}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{resolvedDescription}</DialogDescription>
        </DialogHeader>

        {allowModeChange ? (
          <div className="flex justify-center">
            <div
              role="group"
              aria-label="Image shape"
              className="inline-flex rounded-full border border-border bg-muted/40 p-1"
            >
              <Button
                type="button"
                size="sm"
                variant={activeMode === "raw" ? "secondary" : "ghost"}
                aria-pressed={activeMode === "raw"}
                onClick={() => setModeState((current) => ({ ...current, active: "raw" }))}
              >
                Keep proportions
              </Button>
              <Button
                type="button"
                size="sm"
                variant={activeMode === "square" ? "secondary" : "ghost"}
                aria-pressed={activeMode === "square"}
                onClick={() => setModeState((current) => ({ ...current, active: "square" }))}
              >
                Crop square
              </Button>
            </div>
          </div>
        ) : null}

        {/* Raw preview or square crop viewport. */}
        <div className="flex justify-center">
          <div
            ref={viewportRef}
            aria-label={activeMode === "raw" ? "Image preview" : "Crop preview"}
            className={`relative overflow-hidden rounded-lg border border-border bg-background select-none touch-none hover:border-primary ${
              activeMode === "square" ? "cursor-grab active:cursor-grabbing" : "cursor-default"
            }`}
            style={{ width: previewWidth, height: previewHeight }}
            onPointerDown={activeMode === "square" ? onPointerDown : undefined}
            onPointerMove={activeMode === "square" ? onPointerMove : undefined}
            onPointerUp={activeMode === "square" ? onPointerUp : undefined}
            onPointerCancel={activeMode === "square" ? onPointerUp : undefined}
            onWheel={activeMode === "square" ? onWheel : undefined}
          >
            {imgSrc && activeMode === "raw" ? (
              <img
                src={imgSrc}
                alt=""
                draggable={false}
                className="pointer-events-none h-full w-full object-contain"
              />
            ) : imgSrc ? (
              <img
                src={imgSrc}
                alt=""
                draggable={false}
                className="pointer-events-none absolute max-w-none"
                style={{
                  width: imgDisplayW + 2,
                  height: imgDisplayH + 2,
                  left: (viewportSize - imgDisplayW) / 2 + pan.x - 1,
                  top: (viewportSize - imgDisplayH) / 2 + pan.y - 1,
                }}
              />
            ) : null}
          </div>
        </div>

        {activeMode === "square" ? (
          <div className="flex items-center gap-3 px-2">
            <ZoomOut className="w-4 h-4 text-muted-foreground shrink-0" />
            <Slider
              min={MIN_ZOOM}
              max={MAX_ZOOM}
              step={0.01}
              value={[zoom]}
              onValueChange={onSliderChange}
            />
            <ZoomIn className="w-4 h-4 text-muted-foreground shrink-0" />
          </div>
        ) : null}

        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>Cancel</Button>
          <Button onClick={handleConfirm}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
