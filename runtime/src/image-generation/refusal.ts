/**
 * An image request the model received and declined to draw: a safety, content or recitation filter, or the model
 * finishing without an image. Unlike a credential, network or quota failure, the prompt reached a working model and
 * was refused, so another image model may well draw it (mai, 2026-11-12: Nano Banana 2.1 stopped a plain red circle
 * with IMAGE_RECITATION, and Nano Banana 2 drew it).
 *
 * Recognised by `code`, not by class, so a provider plugin bundled with its own copy of this module still marks it.
 */
export const IMAGE_GENERATION_REFUSED = "image_generation_refused" as const;

export type ImageGenerationRefusal = Error & {
  code: typeof IMAGE_GENERATION_REFUSED;
  /** The provider's own name for the refusal, such as IMAGE_RECITATION or a prompt block reason. */
  reason: string;
};

/** A refusal with a message for the agent or operator, and the provider's reason. */
export function imageGenerationRefusal(message: string, reason: string): ImageGenerationRefusal {
  return Object.assign(new Error(message), { code: IMAGE_GENERATION_REFUSED, reason });
}

export function isImageGenerationRefusal(error: unknown): error is ImageGenerationRefusal {
  return error instanceof Error && (error as { code?: unknown }).code === IMAGE_GENERATION_REFUSED;
}
