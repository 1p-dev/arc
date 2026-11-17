"""Fast voice's tools: what a call's speech-to-speech model may ask the runtime for.

The runtime declares the tools in no provider's format (`realtimeTools` on the
session: a name, what it is for, its arguments as JSON Schema) and runs each
call itself (runtime/src/voice/fast-voice-tools.ts). This module is the
voice-bot's half, on Pipecat's standard function calling, and names no
provider: the tools go to the service as a ToolsSchema of FunctionSchemas, one
handler per tool sends the call over the tunnel (`control.tool`), and its
answer goes back through the service's own result path (`result_callback`,
then a FunctionCallResultFrame the service turns into its provider's tool
output).

What Pipecat 1.16 leaves to the pipeline is asking the model to speak once a
result is in. Its assistant context aggregator does that by pushing a context
frame upstream, which a speech-to-speech service reads as "respond to what was
delivered" (llm_response_universal.py, `_maybe_push_context`). That aggregator
needs the service to hold its context from the start of the call, and a
service's first context makes it respond (the model would speak first, over the
call's own cues) and, for OpenAI Realtime, replays the context's messages into
the live conversation. So `ToolReplyTrigger` does that one job with a context
that only carries the tools and never holds a message: it asks once a result
has come back and nobody is speaking, and the service holds the request while
a response of its own is running. A response the server created just before a
result reached the conversation can still leave it unanswered, so a watchdog
asks once more when no response has taken the result in.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from typing import Awaitable, Callable, Protocol

from pipecat.adapters.llm.schemas.function_schema import FunctionSchema
from pipecat.adapters.llm.schemas.tools_schema import ToolsSchema
from pipecat.frames.frames import (
    FunctionCallResultProperties,
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    FunctionCallResultFrame,
    LLMContextFrame,
    LLMFullResponseEndFrame,
    LLMFullResponseStartFrame,
    UserStartedSpeakingFrame,
    UserStoppedSpeakingFrame,
)
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.llm_service import FunctionCallParams, LLMService

from voice_bot.control.player_one import (
    TOOL_TIMEOUT_SECONDS,
    PlayerOneControlError,
    report_voice_language,
    run_voice_tool,
)
from voice_bot.models import SessionDescriptor, VoiceTool
from voice_bot.realtime_language import REALTIME_LANGUAGE_LABELS

logger = logging.getLogger(__name__)

# Above the tunnel's wait, so the voice-bot answers a slow tool itself rather
# than Pipecat cancelling the call.
PIPECAT_TOOL_TIMEOUT_SECONDS = TOOL_TIMEOUT_SECONDS + 30

# A call with tools may sit in silence while one runs, and tool frames are not
# activity to Pipecat's idle check (BotSpeakingFrame, UserSpeakingFrame and
# transcriptions are), so its idle timeout outlasts the longest tool wait.
IDLE_TIMEOUT_WITH_TOOLS_SECONDS = PIPECAT_TOOL_TIMEOUT_SECONDS + 90

# Three failures in a row within this window and the call's tools are off: a
# tool that fails fast would otherwise fail on every turn.
FAILURE_LATCH_COUNT = 3
FAILURE_LATCH_WINDOW_SECONDS = 30.0

# How long after asking for a reply the watchdog waits before asking once more.
REPLY_WATCHDOG_SECONDS = 3.0

# What the model is told when a tool did not answer. It says it to the caller
# in the call's language.
CALL_ENDED_OUTPUT = (
    "This call is no longer live, so its tools cannot run. Do not call them again; "
    "tell the caller you can no longer reach the agent from this call."
)
# Refused or never sent: nothing ran.
NOT_RUN_OUTPUT = (
    "The tool did not run. Tell the caller it did not work, "
    "and suggest they try again or ask in the chat."
)
# Sent, but no answer came back: the agent may have acted, and its turn goes on.
UNCONFIRMED_OUTPUT = (
    "The tool's answer did not come back, so it could not be confirmed, and it may have run. "
    "Tell the caller you could not confirm it, and that they should check the chat before asking again."
)
TOOLS_DOWN_OUTPUT = (
    "The tools have stopped working on this call. Do not call them again. Tell the caller you "
    "cannot reach the agent from this call and they can carry on in the chat; anything you asked "
    "the agent to do may or may not have been done, so they should check there."
)

# Fast Chat's own hang-up (runtime/src/voice/fast-voice-tool-specs.ts): run
# here, never over the tunnel. The call ends once the goodbye has played, the
# same end as the red button; nothing is asked of the model after it.
END_CALL = "end_call"
END_CALL_OUTPUT = "The call is ending now. Say nothing more."

# The call's own language switch (runtime/src/voice/fast-voice-tool-specs.ts),
# run here on the call's realtime service (providers._FastChatRealtimeMixin.set_language),
# never over the tunnel. The model speaks once it has the result, in the new language.
# Then the runtime is told (control.language, on a call it marked for it), so a
# reconnect of the call opens in the language too (runtime/src/voice/call-language.ts).
SET_LANGUAGE = "set_language"
SET_LANGUAGE_ARGUMENT = "language"
LANGUAGE_NOT_SET_OUTPUT = (
    "That is not a language this call can switch to, so nothing changed. "
    "Give its two-letter code, such as fr, or tell the caller the call cannot switch to it."
)


def language_set_output(label: str) -> str:
    """What the model is told once the call is in a new language."""
    return f"The call is in {label} now: speak and listen in {label}."


RunTool = Callable[..., Awaitable[str]]
ReportLanguage = Callable[[SessionDescriptor, str], Awaitable[None]]


def tools_schema(tools: list[VoiceTool]) -> ToolsSchema:
    """The declared tools as Pipecat's provider-neutral tool list."""
    return ToolsSchema(
        standard_tools=[
            FunctionSchema(
                name=tool.name,
                description=tool.description,
                properties=tool.parameters.get("properties", {}),
                required=tool.parameters.get("required", []),
            )
            for tool in tools
        ]
    )


class FastVoiceTools:
    """One call's tools: their schema, and the handlers that run them on the runtime."""

    def __init__(
        self,
        session: SessionDescriptor,
        *,
        run_tool: RunTool | None = None,
        report_language: ReportLanguage | None = None,
    ):
        self._session = session
        self._run_tool = run_tool or run_voice_tool
        self._report_language = report_language or report_voice_language
        self._call_ended = False
        self._tools_down = False
        # When each failure in the current run of them ended; a success clears it.
        self._failures: deque[float] = deque()
        self.schema = tools_schema(session.realtime_tools)
        # Set by the pipeline: ends the call once the voice stops speaking.
        self.on_end_call: Callable[[], None] | None = None
        # ask_agent requests still waiting for the agent's answer.
        self.pending_requests = 0
        # Set by the pipeline: sends the caller's lines still held, before a request reaches the agent.
        self.before_request: Callable[[], Awaitable[None]] | None = None
        # The call's realtime service's language switch, taken when the tools are registered on it.
        self._switch_language: Callable[[str], Awaitable[str | None]] | None = None

    def register(self, service: LLMService) -> None:
        """Give the service a handler for each tool the call was offered, which no interruption cancels."""
        self._switch_language = getattr(service, "set_language", None)
        run_here = {END_CALL: self._end_call, SET_LANGUAGE: self._set_language}
        for tool in self._session.realtime_tools:
            service.register_function(
                tool.name,
                run_here.get(tool.name, self._handle),
                cancel_on_interruption=False,
                timeout_secs=PIPECAT_TOOL_TIMEOUT_SECONDS,
            )

    async def _end_call(self, params: FunctionCallParams) -> None:
        # A request still waiting is the agent's to finish: its answer lands in the chat.
        logger.info(
            "fast voice tool end_call call=%s pending_requests=%d", params.tool_call_id, self.pending_requests
        )
        await params.result_callback(END_CALL_OUTPUT, properties=FunctionCallResultProperties(run_llm=False))
        if self.on_end_call is not None:
            self.on_end_call()

    async def _set_language(self, params: FunctionCallParams) -> None:
        code = str((params.arguments or {}).get(SET_LANGUAGE_ARGUMENT) or "")
        language = await self._switch_language(code) if self._switch_language is not None else None
        # The code only once it is one the call takes: the model's own argument is never logged.
        logger.info(
            "fast voice tool set_language call=%s outcome=%s",
            params.tool_call_id,
            f"ok language={language}" if language else "not_set",
        )
        output = language_set_output(REALTIME_LANGUAGE_LABELS[language]) if language else LANGUAGE_NOT_SET_OUTPUT
        await params.result_callback(output)
        # After the result, so a slow tunnel never holds the voice's reply in the new language.
        if language and self._session.language_report:
            await self._tell_runtime_language(language)

    async def _tell_runtime_language(self, language: str) -> None:
        """Report the switch, so a reconnect of the call opens in it. A failure leaves the call in the language."""
        try:
            await self._report_language(self._session, language)
        except Exception as error:  # noqa: BLE001 - only a reconnect would lose the language; the call goes on
            status = error.status_code if isinstance(error, PlayerOneControlError) else type(error).__name__
            logger.warning(
                "fast voice: the runtime was not told the call is in %s (status=%s); a reconnect opens as it began",
                language,
                status or "none",
            )
            return
        logger.info("fast voice: the runtime keeps the call's language %s for a reconnect", language)

    async def _handle(self, params: FunctionCallParams) -> None:
        started = time.monotonic()
        waits_for_agent = params.function_name == "ask_agent"
        if waits_for_agent:
            self.pending_requests += 1
        try:
            outcome, output = await self._run(params)
        finally:
            if waits_for_agent:
                self.pending_requests -= 1
        # Never the arguments or the output: they hold what the caller said and the agent's answer.
        logger.info(
            "fast voice tool %s call=%s outcome=%s ms=%.0f",
            params.function_name,
            params.tool_call_id,
            outcome,
            (time.monotonic() - started) * 1000,
        )
        await params.result_callback(output)

    async def _run(self, params: FunctionCallParams) -> tuple[str, str]:
        if self._call_ended:
            return "call_ended", CALL_ENDED_OUTPUT
        if self._tools_down:
            return "tools_down", TOOLS_DOWN_OUTPUT
        if params.function_name == "ask_agent" and self.before_request is not None:
            try:
                await self.before_request()
            except Exception:  # noqa: BLE001 - the request goes ahead; only the chat's order may suffer
                logger.warning("fast voice tool ask_agent: the caller's lines could not be sent first", exc_info=True)
        try:
            output = await self._run_tool(
                self._session,
                tool_call_id=params.tool_call_id,
                name=params.function_name,
                arguments=dict(params.arguments or {}),
            )
        except PlayerOneControlError as error:
            if error.status_code == 409:
                # The runtime has ended or replaced this call: no tool of it runs again.
                self._call_ended = True
                return "call_ended", CALL_ENDED_OUTPUT
            status = f"status={error.status_code or 'none'}"
            if error.not_sent or error.status_code == 400:
                # Never sent, or refused before the runtime ran anything.
                return self._failed(f"not_run {status}", NOT_RUN_OUTPUT)
            # A timeout, a dropped tunnel or an error after the request reached the runtime.
            return self._failed(f"unconfirmed {status}", UNCONFIRMED_OUTPUT)
        except Exception as error:  # noqa: BLE001 - any failure is an answer the model can give
            return self._failed(f"unconfirmed {type(error).__name__}", UNCONFIRMED_OUTPUT)
        self._failures.clear()
        return "ok", output

    def _failed(self, outcome: str, output: str) -> tuple[str, str]:
        """A failure, which turns the call's tools off when it is the third in a row in a short time."""
        now = time.monotonic()
        self._failures.append(now)
        while now - self._failures[0] > FAILURE_LATCH_WINDOW_SECONDS:
            self._failures.popleft()
        if len(self._failures) >= FAILURE_LATCH_COUNT and not self._tools_down:
            self._tools_down = True
            logger.warning("fast voice tools off for this call after %d failures in a row", len(self._failures))
        if self._tools_down:
            return f"{outcome} tools_down", TOOLS_DOWN_OUTPUT
        return outcome, output


class ToolReplies(Protocol):
    """What a speech-to-speech service tells the watchdog about its tool results."""

    @property
    def results_unanswered(self) -> bool:
        """A result reached the model and no response created since has taken it in."""

    @property
    def responding(self) -> bool:
        """A response is running."""

    async def answer_results(self) -> bool:
        """Ask for a response for those results now; True when one was asked for."""


class ToolReplyTrigger(FrameProcessor):
    """Asks the speech-to-speech service to speak once a tool's result is in.

    Sits after the service. A result that comes back while nobody speaks is
    answered at once. One that comes while the voice speaks waits for it to
    stop, so it is never cut in; the service also holds the request while a
    response of its own is running. One that comes while the caller speaks is
    left to the response to their turn, which takes it in: a request after that
    response would be a reply to nothing, and a service's first context always
    makes it respond.

    The watchdog. A response the server created just before a result reached
    the conversation does not take it in, yet still counts as the reply (the
    service's own flag is cleared by it), and two results within one round
    trip can lose the second the same way. So after each request, or each
    caller's turn that should take a result in, the watchdog waits
    REPLY_WATCHDOG_SECONDS, then until nobody speaks and no response runs, and
    asks once more if the service (`replies`) still holds a result no
    response has taken in. Once per request, never over anyone.
    """

    def __init__(self, tools: ToolsSchema, *, replies: ToolReplies | None = None, **kwargs):
        super().__init__(**kwargs)
        # The tools only: a message here would reach the service's conversation.
        self._context = LLMContext(tools=tools)
        self._replies = replies
        self._reply_owed = False
        # The caller's turn ended while a reply was owed: the next response takes the result in.
        self._turn_response_takes_it = False
        self._bot_speaking = False
        self._user_speaking = False
        self._watchdog: asyncio.Task | None = None
        # Set whenever someone starts or stops speaking or a response ends.
        self._changed = asyncio.Event()

    @property
    def reply_owed(self) -> bool:
        return self._reply_owed

    async def process_frame(self, frame, direction: FrameDirection):
        await super().process_frame(frame, direction)
        # Speaking frames are broadcast both ways, so one copy passes here whichever end sent it.
        if isinstance(frame, BotStartedSpeakingFrame):
            self._bot_speaking = True
        elif isinstance(frame, BotStoppedSpeakingFrame):
            self._bot_speaking = False
        elif isinstance(frame, UserStartedSpeakingFrame):
            self._user_speaking = True
        elif isinstance(frame, UserStoppedSpeakingFrame):
            self._user_speaking = False
            self._turn_response_takes_it = self._reply_owed
        elif isinstance(frame, LLMFullResponseStartFrame) and self._turn_response_takes_it:
            self._settle()
            # That response should take the result in; the watchdog checks it did.
            self._arm_watchdog()
        elif isinstance(frame, FunctionCallResultFrame) and direction == FrameDirection.DOWNSTREAM:
            # A result that asks for no reply (end_call's) is owed none.
            asks_no_reply = frame.properties is not None and frame.properties.run_llm is False
            if (frame.properties is None or frame.properties.is_final) and not asks_no_reply:
                self._reply_owed = True
        if isinstance(
            frame,
            (
                BotStartedSpeakingFrame,
                BotStoppedSpeakingFrame,
                UserStartedSpeakingFrame,
                UserStoppedSpeakingFrame,
                LLMFullResponseEndFrame,
            ),
        ):
            self._changed.set()
        await self.push_frame(frame, direction)
        if isinstance(frame, (FunctionCallResultFrame, BotStoppedSpeakingFrame)):
            await self._maybe_ask()

    async def cleanup(self):
        await self._cancel_watchdog()
        await super().cleanup()

    def _settle(self) -> None:
        self._reply_owed = False
        self._turn_response_takes_it = False

    async def _maybe_ask(self) -> None:
        if self._reply_owed and not self._bot_speaking and not self._user_speaking:
            self._settle()
            await self.push_frame(LLMContextFrame(context=self._context), FrameDirection.UPSTREAM)
            self._arm_watchdog()

    def _arm_watchdog(self) -> None:
        if self._replies is None:
            return
        previous, self._watchdog = self._watchdog, None
        if previous and not previous.done():
            # A newer request takes over: one retry per request, for the latest.
            previous.cancel()
        self._watchdog = self.create_task(self._watch(), "reply_watchdog")

    async def _cancel_watchdog(self) -> None:
        task, self._watchdog = self._watchdog, None
        if task and not task.done():
            await self.cancel_task(task)

    def _quiet(self) -> bool:
        return not (self._bot_speaking or self._user_speaking or self._replies.responding)

    async def _watch(self) -> None:
        await asyncio.sleep(REPLY_WATCHDOG_SECONDS)
        while True:
            if not self._replies.results_unanswered:
                return
            if self._quiet():
                break
            self._changed.clear()
            await self._changed.wait()
        if await self._replies.answer_results():
            logger.info("fast voice: no response took a tool result in; asked once more")
