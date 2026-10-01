/** Telegram's own inbound media limit when nothing is configured, in megabytes. */
export const TELEGRAM_DEFAULT_INBOUND_MEDIA_MAX_MB = 100;

/**
 * The largest file this bot admits from Telegram: the bot option, else the
 * channel's `mediaMaxMb`, else Telegram's own default. The one place that
 * decides it; the bot passes the result to every download, and the media store
 * records it against each saved file, which is the limit the file is later
 * copied into the chat's workspace under.
 */
export function resolveTelegramInboundMediaMaxBytes(params: {
  optionMediaMaxMb?: number;
  channelMediaMaxMb?: number;
}): number {
  return (params.optionMediaMaxMb ?? params.channelMediaMaxMb ?? TELEGRAM_DEFAULT_INBOUND_MEDIA_MAX_MB) * 1024 * 1024;
}
