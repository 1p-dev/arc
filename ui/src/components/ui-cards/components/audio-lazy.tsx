/**
 * The audio player as the registry draws it: loaded the first time a card plays a clip, since few cards carry one and
 * the cards chunk is held to its gate (host/gates/measure-chunk.mjs). While it loads the card holds the player's 44 px
 * row, empty and busy, so nothing under it moves. Through the app's retry policy, as a list of files is, so a chunk
 * gone after a deploy does not take the card down.
 */
import { Suspense } from "react";
import { lazyWithRetry } from "@/lib/lazyWithRetry";
import type { AudioPlayerProps } from "./AudioPlayer";
import type { ComponentProps } from "./props-b";

const Player = lazyWithRetry(() => import("./AudioPlayer"));

export default function AudioPlayer(props: ComponentProps<AudioPlayerProps>) {
  return (
    <Suspense fallback={<div className="uc-audio" data-loading="" aria-busy="true" />}>
      <Player {...props} />
    </Suspense>
  );
}
