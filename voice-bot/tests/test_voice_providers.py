import unittest

from voice_bot.providers import GuardedElevenLabsTTSService


class GuardedElevenLabsTTSServiceTests(unittest.IsolatedAsyncioTestCase):
    async def test_recycle_uses_full_service_lifecycle(self):
        events = []

        class StubService:
            _live_ctxs = {"old-context"}
            _recent_closes = [1.0]
            _pending_close_ctx = "old-context"
            _interrupts_since_tts = 2

            async def _disconnect(self):
                events.append("disconnect")

            async def _connect(self):
                events.append("connect")

        service = StubService()

        await GuardedElevenLabsTTSService._recycle_websocket(service)

        self.assertEqual(events, ["disconnect", "connect"])
        self.assertEqual(service._live_ctxs, set())
        self.assertEqual(service._recent_closes, [])
        self.assertIsNone(service._pending_close_ctx)
        self.assertEqual(service._interrupts_since_tts, 0)


if __name__ == "__main__":
    unittest.main()
