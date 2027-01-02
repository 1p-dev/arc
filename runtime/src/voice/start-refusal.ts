/**
 * A voice call the runtime won't start, for a reason it can give the person in its own words: the web app shows the
 * message as it is. Any other error of a start is unexpected, and its words are for the log.
 */
export class VoiceStartRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VoiceStartRefusedError";
  }
}
