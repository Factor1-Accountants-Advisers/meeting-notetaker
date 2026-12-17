"""Synthetic coverage at the scheduled pipeline's support-log boundary."""

import asyncio
import base64
import gzip
import json
import logging
import unittest
from contextlib import ExitStack
from datetime import datetime, timezone
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from tests import conftest_env  # noqa: F401 — isolate before app imports

from app import store
from app.paths import snapshot_path
from app.routers.support import ReportProblemRequest, report_problem
from app.schemas import Meeting, MeetingSource, PipelineStatus, TranscriptSegment
from app.services import pipeline
from app.services.meeting_voiceprints import MeetingVoiceprintResolution
from app.services.speech import StubSpeechProvider


PREFIX = "notetaker.recording_attempt "


class PipelineDiagnosticsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.meeting = Meeting(
            id=uuid4(), title="PRIVATE_TITLE", context="PRIVATE_CONTEXT",
            owner_id="PRIVATE_OWNER", created_at=datetime.now(timezone.utc),
            source=MeetingSource.online,
        )
        self.id = self.meeting.id
        self.path = pipeline.audio_path_for(self.id, "audio/webm")
        store.MEETINGS[self.id] = self.meeting
        for table in (store.MEETINGS, store.TRANSCRIPTS, store.PARTICIPANTS,
                      store.SUMMARIES, store.SUMMARY_HTML, store.MEETING_EXPORTS,
                      store.BLOB_DELIVERY_STARTED_AT):
            self.addCleanup(table.pop, self.id, None)
        guards = self.enterContext(ExitStack())
        guards.enter_context(patch("urllib.request.urlopen", side_effect=AssertionError("network denied")))
        guards.enter_context(patch("socket.socket.connect", side_effect=AssertionError("network denied")))
        guards.enter_context(patch.object(pipeline, "STAGE_DELAY_S", 0))
        self.probe = guards.enter_context(patch.object(pipeline.audio_checks, "is_silent", return_value=True))
        self.raw = [
            TranscriptSegment(speaker="PRIVATE_RAW_A", speaker_known=False, text="PRIVATE_WORDS", start_ms=20, end_ms=220),
            TranscriptSegment(speaker="PRIVATE_RAW_B", speaker_known=False, text="PRIVATE_WORDS", start_ms=250, end_ms=2050),
        ]
        self.speech = AsyncMock(return_value=self.raw)
        guards.enter_context(patch.object(pipeline, "get_speech_provider", return_value=Mock(transcribe_diarized=self.speech)))
        guards.enter_context(patch.object(pipeline, "resolve_meeting_voiceprints", return_value=MeetingVoiceprintResolution(records=[], degraded=False, request_count=0)))
        self.matched = [
            self.raw[0].model_copy(update=dict(raw_speaker="PRIVATE_RAW_A", speaker="PRIVATE_NAME", speaker_known=True)),
            self.raw[1].model_copy(update=dict(raw_speaker="PRIVATE_RAW_B", unknown_reason="PRIVATE_PROVIDER_REASON")),
        ]
        self.matcher = AsyncMock(return_value=(self.matched, [], 1))
        guards.enter_context(patch.object(pipeline, "get_speaker_matcher", return_value=Mock(match_speakers=self.matcher)))
        guards.enter_context(patch.object(pipeline, "get_company_context", return_value=None))
        guards.enter_context(patch.object(pipeline, "get_llm_provider", return_value=Mock(generate=AsyncMock())))
        for name, value in (("compose_plain_summary", ""), ("render_summary_html", ""),
                            ("action_items_from_output", []), ("refresh_meeting_export", None)):
            guards.enter_context(patch.object(pipeline, name, return_value=value))
        guards.enter_context(patch.object(pipeline, "deliver_meeting_to_blob", new=AsyncMock()))
        self.records = []
        handler = logging.Handler()
        handler.emit = self.records.append
        logger = logging.getLogger("uvicorn.error")
        previous_level = logger.level
        logger.setLevel(logging.INFO)
        logger.addHandler(handler)
        self.addCleanup(logger.removeHandler, handler)
        self.addCleanup(logger.setLevel, previous_level)

    async def schedule(self):
        pipeline.kick_pipeline(self.id, self.path)
        await asyncio.gather(*pipeline._PIPELINE_TASKS)

    def events(self):
        return [json.loads(record.getMessage().removeprefix(PREFIX)) for record in self.records
                if record.getMessage().startswith(PREFIX)]

    async def test_persisted_ready_event_reports_only_approved_fields(self):
        mic = pipeline.mic_track_path(self.id)
        mic.parent.mkdir(parents=True, exist_ok=True)
        mic.touch()
        self.addCleanup(mic.unlink, missing_ok=True)

        await self.schedule()

        self.probe.assert_called_once_with(mic)
        self.assertEqual(store.MEETINGS[self.id].pipeline_status, PipelineStatus.ready)
        self.assertEqual(self.events(), [{
            "schema_version": 1, "recording_id": str(self.id), "attempt": 1,
            "source": "online", "outcome": "ready", "mic": "silent",
            "segment_count": 2, "first_offset_ms": 20, "last_offset_ms": 2050,
            "speaker_cluster_count": 2, "unknown_cluster_count": 1, "speaker_status": "normal",
        }])
        message = next(r.getMessage() for r in self.records if r.getMessage().startswith(PREFIX))
        self.assertNotIn("PRIVATE_", message)
        self.assertLessEqual(len(message.encode()), 2048)
        persisted = json.loads(snapshot_path().read_text(encoding="utf-8"))
        self.assertEqual(persisted["meetings"][str(self.id)]["pipeline_status"], "ready")

        # Exercise real report composition with the actual emitted event, not a fabricated payload.
        encoded = base64.b64encode(gzip.compress((message + "\n").encode())).decode()
        with patch("app.routers.support.GraphEmailProvider") as provider:
            send = provider.return_value.send_meeting_notes = AsyncMock()
            result = await report_problem(
                ReportProblemRequest(issue="Synthetic test", log_gz_b64=encoded),
                user="Fixture", user_email=None, user_agent=None,
                graph_token="synthetic-only", recent_logs_b64="",
            )
        self.assertTrue(result["ok"])
        send.assert_awaited_once()
        self.assertEqual(send.await_args.kwargs["recipients"], ["innovations@factor1.com.au"])
        attached = send.await_args.kwargs["attachments"][0]["contentBytes"]
        self.assertEqual(gzip.decompress(base64.b64decode(attached)).decode().strip(), message)

    async def test_skipped_probe_and_failed_retry_do_not_reuse_prior_evidence(self):
        await self.schedule()
        self.probe.assert_not_called()  # online without a separate mic track
        self.speech.side_effect = RuntimeError("synthetic speech failure")
        await self.schedule()

        ready, failed = self.events()
        self.assertEqual((ready["attempt"], ready["outcome"], ready["mic"]), (1, "ready", "not_measured"))
        self.assertEqual((failed["attempt"], failed["outcome"], failed["mic"]), (2, "failed", "not_measured"))
        self.assertTrue(store.TRANSCRIPTS[self.id], "The older transcript still exists")
        for field in ("segment_count", "first_offset_ms", "last_offset_ms", "speaker_cluster_count", "unknown_cluster_count"):
            self.assertIsNone(failed[field], field)
        self.assertEqual(failed["speaker_status"], "not_available")

        self.speech.side_effect = None
        await self.schedule()
        retry = self.events()[-1]
        self.assertEqual((retry["attempt"], retry["outcome"], retry["segment_count"]), (3, "ready", 2))

    async def test_probe_inconclusive_then_signal_detected_and_matching_degraded(self):
        store.MEETINGS[self.id].source = MeetingSource.in_person
        self.probe.side_effect = [None, False]
        with patch.object(pipeline, "resolve_meeting_voiceprints", return_value=MeetingVoiceprintResolution(
            records=[], degraded=True, request_count=1,
        )):
            await self.schedule()
            await self.schedule()
        self.assertEqual(self.probe.call_count, 2)
        self.assertEqual([row["mic"] for row in self.events()], ["not_measured", "signal_detected"])
        self.assertEqual([row["speaker_status"] for row in self.events()], ["degraded", "degraded"])

    async def test_speech_placeholder_does_not_count_as_transcription(self):
        with patch.object(pipeline, "get_speech_provider", return_value=StubSpeechProvider()):
            await self.schedule()
        event, = self.events()
        self.assertIsNone(event["segment_count"])
        self.assertIsNone(event["last_offset_ms"])
        self.assertIsNone(event["speaker_cluster_count"])
        self.assertEqual(event["speaker_status"], "not_available")

    async def test_superseded_worker_does_not_log_a_terminal_event(self):
        entered = [asyncio.Event(), asyncio.Event()]
        release = [asyncio.Event(), asyncio.Event()]

        async def gated_speech(*_args):
            i = self.speech.await_count - 1
            entered[i].set()
            await release[i].wait()
            return self.raw

        self.speech.side_effect = gated_speech
        existing = set(pipeline._PIPELINE_TASKS)
        pipeline.kick_pipeline(self.id, self.path)
        prior, = pipeline._PIPELINE_TASKS - existing
        tasks = [prior]
        try:
            await asyncio.wait_for(entered[0].wait(), timeout=2)
            pipeline.kick_pipeline(self.id, self.path)
            current, = pipeline._PIPELINE_TASKS - existing - {prior}
            tasks.append(current)
            await asyncio.wait_for(entered[1].wait(), timeout=2)
            release[0].set()
            await asyncio.wait_for(prior, timeout=2)
            self.assertEqual(self.events(), [])
            release[1].set()
            await asyncio.wait_for(current, timeout=2)
            event, = self.events()
            self.assertEqual(event["attempt"], 2)
        finally:
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def test_unavailable_matcher_is_not_reported_as_normal(self):
        self.matcher.return_value = ([
            seg.model_copy(update=dict(raw_speaker=seg.speaker, unknown_reason="no_voiceprint_identification"))
            for seg in self.raw
        ], [], 2)
        await self.schedule()
        event, = self.events()
        self.assertEqual(event["speaker_status"], "not_available")
        self.assertEqual(event["unknown_cluster_count"], 2)

    async def test_no_event_when_terminal_snapshot_fails(self):
        original = store.save_snapshot

        def save():
            if store.MEETINGS[self.id].pipeline_status == PipelineStatus.ready:
                raise OSError("synthetic disk failure")
            original()

        with patch.object(store, "save_snapshot", side_effect=save):
            with self.assertRaisesRegex(OSError, "synthetic disk failure"):
                await self.schedule()
        self.assertEqual(self.events(), [])

    async def test_unscheduled_worker_does_not_emit_a_guessed_attempt(self):
        store.MEETINGS[self.id].processing_attempt = 7
        await pipeline.run_pipeline(self.id, self.path)
        self.assertEqual(store.MEETINGS[self.id].pipeline_status, PipelineStatus.ready)
        self.assertEqual(self.events(), [])

    async def test_cancelled_attempt_does_not_emit_a_terminal_event(self):
        self.speech.side_effect = asyncio.CancelledError
        with self.assertRaises(asyncio.CancelledError):
            await self.schedule()
        self.assertEqual(self.events(), [])

    async def test_diagnostic_failure_does_not_change_pipeline_outcome(self):
        with patch.object(pipeline, "_log_recording_attempt", side_effect=ValueError("PRIVATE_ERROR")):
            await self.schedule()
        self.assertEqual(store.MEETINGS[self.id].pipeline_status, PipelineStatus.ready)
        self.assertEqual(self.events(), [])
        self.assertIn("notetaker.recording_attempt_diagnostic_failed", [r.getMessage() for r in self.records])
        self.assertNotIn("PRIVATE_ERROR", "\n".join(r.getMessage() for r in self.records))

    async def test_delayed_workers_receive_their_own_scheduled_attempt_numbers(self):
        release = asyncio.Event()
        seen = []

        async def delayed_worker(_id, _path, *, attempt=None, **_kwargs):
            await release.wait()
            seen.append(attempt)

        with patch.object(pipeline, "run_pipeline", side_effect=delayed_worker):
            pipeline.kick_pipeline(self.id, self.path)
            await asyncio.sleep(0)
            pipeline.kick_pipeline(self.id, self.path)
            release.set()
            await asyncio.gather(*pipeline._PIPELINE_TASKS)
        self.assertEqual(sorted(seen), [1, 2])
