/**
 * The lightbox's zoom layer, loaded with the first lightbox so the card chunk
 * does not carry react-zoom-pan-pinch (the workspace image viewer's library):
 * pinch, the scroll wheel and a double click or double tap zoom, a drag pans a
 * zoomed picture. It reports the picture's natural size once loaded (the
 * lightbox fits the picture with it), the scale as it changes, and hands back
 * the calls the lightbox's buttons and keys make.
 */
import { useCallback, useEffect } from "react";
import { TransformComponent, TransformWrapper, type ReactZoomPanPinchContentRef } from "react-zoom-pan-pinch";
import type { ZoomApi } from "./Lightbox";

export interface LightboxZoomProps {
  src: string;
  alt: string;
  onReady: (api: ZoomApi) => void;
  onScale: (scale: number) => void;
  onNatural: (size: { width: number; height: number }) => void;
  /** The picture failed to load here (a 404, a blocked host): the lightbox drops it. */
  onFailed: () => void;
}

function Ready({ api, onReady }: { api: ReactZoomPanPinchContentRef; onReady: (api: ZoomApi) => void }) {
  useEffect(() => {
    onReady({ zoomIn: () => api.zoomIn(0.6), zoomOut: () => api.zoomOut(0.6), reset: () => api.resetTransform(0) });
  }, [api, onReady]);
  return null;
}

export default function LightboxZoom({ src, alt, onReady, onScale, onNatural, onFailed }: LightboxZoomProps) {
  // A picture already in the cache has its size at once; one still loading reports it from onLoad.
  const measured = useCallback(
    (img: HTMLImageElement | null) => {
      if (img && img.complete && img.naturalWidth > 0) onNatural({ width: img.naturalWidth, height: img.naturalHeight });
    },
    [onNatural],
  );
  return (
    <TransformWrapper
      initialScale={1}
      minScale={1}
      maxScale={6}
      centerOnInit
      wheel={{ step: 0.2 }}
      doubleClick={{ mode: "toggle", step: 1.4 }}
      panning={{ velocityDisabled: true }}
      onTransformed={(_, state) => onScale(state.scale)}
    >
      {(api) => (
        <>
          <Ready api={api} onReady={onReady} />
          <TransformComponent wrapperClass="uc-lightbox-zoom" contentClass="uc-lightbox-zoom-content">
            <img
              className="uc-lightbox-img"
              src={src}
              alt={alt}
              draggable={false}
              onLoad={(event) => onNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
              onError={onFailed}
              ref={measured}
            />
          </TransformComponent>
        </>
      )}
    </TransformWrapper>
  );
}
