/**
 * The key a read of a sound file leaves beside its text block (`agents/played-sound.ts`): where the file is and what
 * it held. Only the request that carries the sound needs it, so every copy of a chat made for a reader drops it.
 */
export const PLAYED_SOUND_KEY = "playedSound";
