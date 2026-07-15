import {
  useCallback,
  useMemo,
  useRef,
  type ComponentPropsWithoutRef,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  FreshHoverIntentContext,
  type ExclusiveHoverHelpGroup,
  type FreshHoverPointerPosition,
} from "@/components/ui/fresh-hover-intent";

const MINIMUM_POINTER_MOVEMENT_PX = 2;

interface FreshHoverIntentBoundaryProps extends ComponentPropsWithoutRef<"div"> {
  hoverDelayMs?: number;
}

/**
 * Prevents controls which mount under a stationary cursor from reacting as if
 * the operator deliberately hovered them. The first real pointer movement is
 * allowed through, while focus and click events remain untouched.
 */
export function FreshHoverIntentBoundary({
  children,
  hoverDelayMs,
  onPointerMoveCapture,
  ...props
}: FreshHoverIntentBoundaryProps) {
  const originRef = useRef<{ x: number; y: number } | null>(null);
  const readyRef = useRef(false);
  const activeHelpRef = useRef<{ id: string; close: () => void } | null>(null);

  const accepts = useCallback((position: FreshHoverPointerPosition) => {
    if (readyRef.current) return true;
    if (position.pointerType === "touch") return false;

    const origin = originRef.current;
    if (!origin) {
      originRef.current = { x: position.clientX, y: position.clientY };
      return false;
    }

    const deltaX = position.clientX - origin.x;
    const deltaY = position.clientY - origin.y;
    if (
      deltaX * deltaX + deltaY * deltaY <
      MINIMUM_POINTER_MOVEMENT_PX * MINIMUM_POINTER_MOVEMENT_PX
    ) {
      return false;
    }

    readyRef.current = true;
    return true;
  }, []);

  const exclusiveHelp = useMemo<ExclusiveHoverHelpGroup>(() => ({
    activate(id, close) {
      const active = activeHelpRef.current;
      if (active?.id !== id) active?.close();
      activeHelpRef.current = { id, close };
    },
    deactivate(id) {
      if (activeHelpRef.current?.id === id) activeHelpRef.current = null;
    },
  }), []);
  const gate = useMemo(
    () => ({ accepts, exclusiveHelp, hoverDelayMs }),
    [accepts, exclusiveHelp, hoverDelayMs],
  );
  const handlePointerMoveCapture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      onPointerMoveCapture?.(event);
      if (!event.isPropagationStopped() && !accepts(event)) {
        event.stopPropagation();
      }
    },
    [accepts, onPointerMoveCapture],
  );

  return (
    <FreshHoverIntentContext.Provider value={gate}>
      <div {...props} onPointerMoveCapture={handlePointerMoveCapture}>
        {children}
      </div>
    </FreshHoverIntentContext.Provider>
  );
}
