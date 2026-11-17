"""What a call says after the browser reconnects it, in the call's language (voice_bot/reconnect_notices.py)."""

import unittest
from unittest.mock import AsyncMock

from pipecat.frames.frames import InputTransportMessageFrame, TTSSpeakFrame
from pipecat.processors.frame_processor import FrameDirection

from voice_bot.bot import NonSpeechFilter, _InterruptedTextTracker
from voice_bot.reconnect_notices import RECONNECT_NOTICES, reconnect_notice

USER_SPEAKING = "Sorry, you were briefly disconnected. Please continue."
BOT_SPEAKING = "One moment, we have just reconnected."


def notice_frame(text: str, kind: str | None = None) -> InputTransportMessageFrame:
    data = {"text": text, **({"kind": kind} if kind else {})}
    return InputTransportMessageFrame(
        message={"label": "rtvi-ai", "type": "client-message", "data": {"t": "reconnect-notice", "d": data}}
    )


class ReconnectNoticeTextTests(unittest.TestCase):
    def test_english_is_the_browsers_text_unchanged(self):
        self.assertEqual(RECONNECT_NOTICES["user-speaking"]["en"], USER_SPEAKING)
        self.assertEqual(RECONNECT_NOTICES["bot-speaking"]["en"], BOT_SPEAKING)

    def test_each_kind_has_the_seven_languages(self):
        for kind in ("user-speaking", "bot-speaking"):
            self.assertEqual(sorted(RECONNECT_NOTICES[kind]), ["de", "en", "es", "fr", "it", "nl", "pt"])

    def test_a_known_kind_is_said_in_the_calls_language_regional_tags_included(self):
        self.assertEqual(reconnect_notice("bot-speaking", "fr", BOT_SPEAKING), RECONNECT_NOTICES["bot-speaking"]["fr"])
        self.assertEqual(reconnect_notice("user-speaking", "pt-BR", USER_SPEAKING), RECONNECT_NOTICES["user-speaking"]["pt"])

    def test_anything_else_says_the_browsers_text(self):
        # A language of none of the seven, an unknown kind, no kind or no language.
        self.assertEqual(reconnect_notice("bot-speaking", "ja", BOT_SPEAKING), BOT_SPEAKING)
        self.assertEqual(reconnect_notice("something-else", "fr", BOT_SPEAKING), BOT_SPEAKING)
        self.assertEqual(reconnect_notice(None, "fr", BOT_SPEAKING), BOT_SPEAKING)
        self.assertEqual(reconnect_notice("bot-speaking", None, BOT_SPEAKING), BOT_SPEAKING)


class ReconnectNoticeSpokenTests(unittest.IsolatedAsyncioTestCase):
    async def said(self, frame: InputTransportMessageFrame, language: str | None) -> list[str]:
        non_speech = NonSpeechFilter(interrupted_tracker=_InterruptedTextTracker(), language=language)
        non_speech.push_frame = AsyncMock()
        await non_speech.process_frame(frame, FrameDirection.DOWNSTREAM)
        return [call.args[0].text for call in non_speech.push_frame.await_args_list if isinstance(call.args[0], TTSSpeakFrame)]

    async def test_a_french_call_says_the_notice_in_french(self):
        said = await self.said(notice_frame(BOT_SPEAKING, "bot-speaking"), "fr")
        self.assertEqual(said, ["Un instant, la connexion vient d'être rétablie."])

    async def test_a_browser_that_names_no_kind_is_heard_as_before(self):
        self.assertEqual(await self.said(notice_frame(USER_SPEAKING), "fr"), [USER_SPEAKING])

    async def test_an_english_call_is_unchanged(self):
        self.assertEqual(await self.said(notice_frame(USER_SPEAKING, "user-speaking"), "en"), [USER_SPEAKING])


if __name__ == "__main__":
    unittest.main()
