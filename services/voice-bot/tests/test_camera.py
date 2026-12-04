"""The caller's camera on a call: its latest still rides with the next spoken
turn as an image the agent sees, and never as the caller's words (camera.py)."""

import base64
import unittest
from unittest.mock import AsyncMock, patch

from pipecat.frames.frames import InputTransportMessageFrame
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.openai.llm import OpenAILLMService

from voice_bot.bot import CameraMessageDrop, NonSpeechFilter, _InterruptedTextTracker
from voice_bot.camera import CAMERA_FRAME_MAX_AGE_S, CameraFrameTracker, with_camera_frame
from voice_bot.chat.player_one import RESUME_PLACEHOLDER, TunnelLLMService
from voice_bot.wire import VOICE_CAMERA_HEADER, VOICE_RESUME_HEADER

STILL = base64.b64encode(b"\xff\xd8\xff\xe0 a jpeg").decode()


def client_message(t: str, d: dict | None = None) -> InputTransportMessageFrame:
    return InputTransportMessageFrame(message={"label": "rtvi-ai", "type": "client-message", "data": {"t": t, "d": d or {}}})


class CameraFrameTrackerTests(unittest.TestCase):
    def test_a_still_is_kept_while_it_is_fresh(self):
        now = [100.0]
        camera = CameraFrameTracker(clock=lambda: now[0])
        self.assertTrue(camera.set("image/jpeg", STILL))
        self.assertEqual(camera.fresh(), ("image/jpeg", STILL))
        now[0] += CAMERA_FRAME_MAX_AGE_S + 1
        self.assertIsNone(camera.fresh(), "An old still is not what the caller is looking at")

    def test_camera_off_drops_the_still(self):
        camera = CameraFrameTracker()
        camera.set("image/jpeg", STILL)
        camera.clear()
        self.assertIsNone(camera.fresh())

    def test_what_is_not_a_picture_is_refused(self):
        camera = CameraFrameTracker()
        self.assertFalse(camera.set("text/html", STILL))
        self.assertFalse(camera.set("image/jpeg", "not base64 !!"))
        self.assertFalse(camera.set("image/jpeg", ""))
        self.assertFalse(camera.set("image/jpeg", "A" * 3_000_000))
        self.assertIsNone(camera.fresh())

    def test_bytes_that_do_not_start_as_their_type_are_refused(self):
        camera = CameraFrameTracker()
        self.assertFalse(camera.set("image/jpeg", base64.b64encode(b"cut off").decode()), "a corrupt still would fail every turn")
        self.assertFalse(camera.set("image/png", STILL), "a JPEG is not a PNG")
        self.assertTrue(camera.set("image/png", base64.b64encode(b"\x89PNG\r\n\x1a\n data").decode()))
        self.assertTrue(camera.set("image/webp", base64.b64encode(b"RIFF\x00\x00\x00\x00WEBPVP8 ").decode()))


class WithCameraFrameTests(unittest.TestCase):
    def test_the_still_joins_the_last_user_message_and_the_kept_context_is_untouched(self):
        messages = [
            {"role": "system", "content": "You are Ada."},
            {"role": "user", "content": "What is this?"},
            {"role": "assistant", "content": "Let me look."},
            {"role": "user", "content": "This light keeps blinking."},
        ]
        sent = with_camera_frame(messages, ("image/jpeg", STILL))
        self.assertEqual(messages[3]["content"], "This light keeps blinking.", "The bot's own context keeps words only")
        self.assertEqual(sent[1], messages[1], "Earlier turns go as they were")
        parts = sent[3]["content"]
        self.assertEqual(parts[0], {"type": "text", "text": "This light keeps blinking."})
        self.assertEqual(parts[1], {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{STILL}"}})
        self.assertEqual(len(parts), 2, "No words of ours join the caller's")

    def test_no_still_or_no_user_turn_changes_nothing(self):
        messages = [{"role": "user", "content": "Hello"}]
        self.assertIs(with_camera_frame(messages, None), messages)
        system_only = [{"role": "system", "content": "x"}]
        self.assertIs(with_camera_frame(system_only, ("image/jpeg", STILL)), system_only)

    def test_the_service_sends_the_fresh_still_with_its_request(self):
        service = TunnelLLMService.__new__(TunnelLLMService)
        service._resume_heard = None
        service.camera = CameraFrameTracker()
        service.camera.set("image/jpeg", STILL)
        base = {"messages": [{"role": "user", "content": "Can you read this?"}]}
        with patch.object(OpenAILLMService, "build_chat_completion_params", return_value=dict(base)):
            params = TunnelLLMService.build_chat_completion_params(service, None)
        self.assertEqual(params["messages"][0]["content"][1]["type"], "image_url")
        self.assertEqual(params["extra_headers"][VOICE_CAMERA_HEADER], "1", "The runtime keeps the still out of the chat")

    def test_a_turn_with_no_fresh_still_says_nothing_of_the_camera(self):
        service = TunnelLLMService.__new__(TunnelLLMService)
        service._resume_heard = None
        service.camera = CameraFrameTracker()
        base = {"messages": [{"role": "user", "content": "Can you read this?"}]}
        with patch.object(OpenAILLMService, "build_chat_completion_params", return_value=dict(base)):
            params = TunnelLLMService.build_chat_completion_params(service, None)
        self.assertEqual(params["messages"], base["messages"])
        self.assertNotIn("extra_headers", params)

    def test_a_resume_after_a_reconnect_carries_no_still(self):
        service = TunnelLLMService.__new__(TunnelLLMService)
        service._resume_heard = "the 3pm slot is"
        service.camera = CameraFrameTracker()
        service.camera.set("image/jpeg", STILL)
        base = {
            "messages": [
                {"role": "user", "content": "What is on my calendar?"},
                {"role": "user", "content": RESUME_PLACEHOLDER},
            ]
        }
        with patch.object(OpenAILLMService, "build_chat_completion_params", return_value=dict(base)):
            params = TunnelLLMService.build_chat_completion_params(service, None)
        self.assertEqual(params["messages"], base["messages"], "No still rides on a resume")
        self.assertEqual(params["extra_headers"][VOICE_RESUME_HEADER], "1")
        self.assertNotIn(VOICE_CAMERA_HEADER, params["extra_headers"])


class CameraMessagesTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_still_and_camera_off_are_kept_or_dropped_and_never_passed_on(self):
        camera = CameraFrameTracker()
        non_speech = NonSpeechFilter(interrupted_tracker=_InterruptedTextTracker(), camera=camera)
        non_speech.push_frame = AsyncMock()

        await non_speech.process_frame(client_message("camera-frame", {"mime": "image/jpeg", "data": STILL}), FrameDirection.DOWNSTREAM)
        self.assertEqual(camera.fresh(), ("image/jpeg", STILL))
        await non_speech.process_frame(client_message("camera-off"), FrameDirection.DOWNSTREAM)
        self.assertIsNone(camera.fresh())
        non_speech.push_frame.assert_not_awaited()

    async def test_a_still_that_is_not_an_object_is_still_swallowed(self):
        camera = CameraFrameTracker()
        non_speech = NonSpeechFilter(interrupted_tracker=_InterruptedTextTracker(), camera=camera)
        non_speech.push_frame = AsyncMock()
        frame = InputTransportMessageFrame(message={"label": "rtvi-ai", "type": "client-message", "data": {"t": "camera-frame", "d": "not an object"}})
        await non_speech.process_frame(frame, FrameDirection.DOWNSTREAM)
        self.assertIsNone(camera.fresh())
        non_speech.push_frame.assert_not_awaited()

    async def test_a_realtime_call_drops_camera_messages_and_passes_the_rest(self):
        drop = CameraMessageDrop()
        drop.push_frame = AsyncMock()
        await drop.process_frame(client_message("camera-frame", {"mime": "image/jpeg", "data": STILL}), FrameDirection.DOWNSTREAM)
        await drop.process_frame(client_message("camera-off"), FrameDirection.DOWNSTREAM)
        drop.push_frame.assert_not_awaited()
        other = client_message("interrupted-text", {"text": "hi"})
        await drop.process_frame(other, FrameDirection.DOWNSTREAM)
        drop.push_frame.assert_awaited_once_with(other, FrameDirection.DOWNSTREAM)

    async def test_a_call_whose_model_takes_no_pictures_drops_the_still(self):
        non_speech = NonSpeechFilter(interrupted_tracker=_InterruptedTextTracker())
        non_speech.push_frame = AsyncMock()
        await non_speech.process_frame(client_message("camera-frame", {"mime": "image/jpeg", "data": STILL}), FrameDirection.DOWNSTREAM)
        non_speech.push_frame.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
