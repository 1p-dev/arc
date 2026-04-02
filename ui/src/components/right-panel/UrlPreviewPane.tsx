import { useCallback, useRef, useState } from "react";
import { GripVertical, Loader2, Minimize2, RefreshCw, X } from "lucide-react";

interface UrlPreviewPaneProps {
  url: string;
  onClose: () => void;
}

export default function UrlPreviewPane({ url, onClose }: UrlPreviewPaneProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [loading, setLoading] = useState(true);

  const handleRefresh = useCallback(() => {
    if (iframeRef.current) {
      setLoading(true);
      iframeRef.current.src = url;
    }
  }, [url]);

  // Draggable controls (same pattern as FilePreviewPane)
  const controlsRef = useRef<HTMLDivElement>(null);
  const dragState = useRef<{ startX: number; startY: number; startRight: number; startTop: number } | null>(null);
  const [rightOffset, setRightOffset] = useState(12);
  const [topOffset, setTopOffset] = useState(8);

  const onPointerDown = useCallback((e: React.PointerEvent) => {
    const el = controlsRef.current;
    if (!el) return;
    el.setPointerCapture(e.pointerId);
    dragState.current = { startX: e.clientX, startY: e.clientY, startRight: rightOffset, startTop: topOffset };
  }, [rightOffset, topOffset]);

  const onPointerMove = useCallback((e: React.PointerEvent) => {
    if (!dragState.current) return;
    const dx = e.clientX - dragState.current.startX;
    const dy = e.clientY - dragState.current.startY;
    setRightOffset(Math.max(4, dragState.current.startRight - dx));
    setTopOffset(Math.max(4, dragState.current.startTop + dy));
  }, []);

  const onPointerUp = useCallback(() => {
    dragState.current = null;
  }, []);

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-card">
      {/* Floating glass controls */}
      <div
        ref={controlsRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        className="absolute z-20 flex items-center gap-0.5 rounded-full border border-white/10 bg-gray-900/80 backdrop-blur-md shadow-sm px-1 py-0.5 cursor-grab active:cursor-grabbing select-none"
        style={{ top: topOffset, right: rightOffset }}
      >
        <GripVertical className="h-3.5 w-3.5 text-white/50" />
        <button
          type="button"
          onClick={handleRefresh}
          className="inline-flex h-7 w-7 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white"
          title="Refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex h-7 w-7 items-center justify-center rounded-full text-white/70 transition-colors hover:bg-white/10 hover:text-white"
          title="Close preview"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Loading overlay */}
      {loading && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-card/80">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      )}

      {/* Iframe */}
      <iframe
        ref={iframeRef}
        src={url}
        onLoad={() => setLoading(false)}
        className="flex-1 min-h-0 w-full border-0"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
        title="URL Preview"
      />
    </div>
  );
}
