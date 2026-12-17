"""Post-meeting processing pipeline (Jira CSV is source of truth).

audio stored -> queued -> processing:
  1. pyannoteAI API: transcription + diarization/speaker labels
  2. pyannoteAI voiceprints: identify known speakers above threshold
  3. OpenAI provider: summary + action items
-> ready (or failed, flagged for retry)

Stages run behind provider interfaces. If pyannoteAI is not configured, the
pipeline returns an explicit unavailable-provider transcript rather than fake
speaker identities.
"""

import asyncio
import json
import logging
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID

from app import store
from app.config import get_settings
from app.paths import audio_dir
from app.schemas import (
    AccessRole,
    BlobStatus,
    DeliveryStatus,
    InviteeDecision,
    InviteeDeliveryStatus,
    MeetingAccessEntry,
    MeetingSource,
    PipelineStage,
    PipelineStatus,
    TranscriptSegment,
)
from app.services import audio_checks
from app.services.blob_delivery import deliver_meeting_to_blob
from app.services.context_file import get_company_context
from app.services.failure_reasons import (
    USER_SENTENCES,
    FailureCategory,
    FailureReason,
    classify,
    log_delivery_failure,
)
from app.services.llm import (
    action_items_from_output,
    compose_plain_summary,
    get_llm_provider,
    render_summary_html,
)
from app.services.meeting_export import derive_meeting_type, refresh_meeting_export
from app.services.meeting_voiceprints import resolve_meeting_voiceprints
from app.services.speaker_matching import get_speaker_matcher
from app.services.speech import StubSpeechProvider, get_speech_provider

logger = logging.getLogger(__name__)
# The frozen runner configures uvicorn.error at INFO on stderr. Electron
# forwards that stream to main.log, which the existing report can include.
_support_logger = logging.getLogger("uvicorn.error")
_IDENTIFICATION_UNAVAILABLE = frozenset({
    "no_voiceprint_identification", "no_enrolled_voiceprints", "pyannote_api_key_missing",
    "no_candidate_voiceprints", "no_identity_ranges",
})

# Simulated stage latency so the UI's queued/processing states are visible.
STAGE_DELAY_S = 1.5

# Keep strong references to fire-and-forget pipeline tasks until they finish.
_PIPELINE_TASKS: set[asyncio.Task[None]] = set()

# Watchdog thresholds. A meeting only sits in `queued` for a moment before its
# task advances it to `processing`, so a long stall there means no live task.
# `processing` legitimately runs until the provider poll times out, so its
# limit is that timeout plus a buffer.
WATCHDOG_INTERVAL_S = 30
QUEUE_STALL_S = 120
PROCESSING_STALL_BUFFER_S = 600


def audio_path_for(meeting_id: UUID, mime_type: str) -> Path:
    ext = "webm" if "webm" in mime_type else "bin"
    return audio_dir() / f"{meeting_id}.{ext}"


def mic_track_path(meeting_id: UUID) -> Path:
    """Raw mic capture kept alongside the merged file for dual-track uploads."""
    return audio_dir() / f"{meeting_id}.mic.webm"


async def _stamp_recorder_audio_missing(meeting_id: UUID, audio_path: Path) -> bool | None:
    """Measure the recorder's mic track and flag silent captures on the meeting.

    Runs inside the background pipeline task (a full-file ffmpeg decode is too
    slow for the upload request path). Dual-track uploads keep the raw mic file;
    single-track uploads are the mic.
    """
    meeting = store.MEETINGS.get(meeting_id)
    if meeting is None:
        return None
    # Only measure tracks that are genuinely the recorder's mic: the kept raw
    # mic file from dual-track uploads, or the single track of an in-person
    # capture (mic-only by construction). Online single-track audio may be the
    # system-audio fallback, and 'upload'-sourced files were never a mic.
    mic_track = mic_track_path(meeting_id)
    if mic_track.exists():
        probe = mic_track
    elif meeting.source is MeetingSource.in_person:
        probe = audio_path
    else:
        return None
    mic_silent = await asyncio.to_thread(audio_checks.is_silent, probe)
    meeting = store.MEETINGS.get(meeting_id)
    if mic_silent is None or meeting is None:
        return None
    store.MEETINGS[meeting_id] = meeting.model_copy(update={"recorder_audio_missing": mic_silent})
    if mic_silent:
        logger.warning("mic track is silent for meeting %s — recorder audio missing", meeting_id)
    return mic_silent


def _log_recording_attempt(
    meeting_id: UUID,
    attempt: int,
    source: MeetingSource,
    outcome: PipelineStatus,
    mic_silent: bool | None,
    raw_segments: list[TranscriptSegment] | None,
    matched_segments: list[TranscriptSegment] | None,
    speaker_degraded: bool | None,
) -> None:
    """Write only the approved, content-free v1 fields to the report-visible log."""
    valid_spans = [
        (seg.start_ms, seg.end_ms) for seg in (raw_segments or [])
        if 0 <= seg.start_ms < seg.end_ms
    ]
    # A cluster is counted as unknown if any of its turns remain unnamed.
    # Do not substitute the rendered (possibly real-person) label for a raw label.
    have_clusters = bool(matched_segments) and all(seg.raw_speaker for seg in matched_segments)
    cluster_count = unknown_count = None
    if have_clusters and matched_segments is not None:
        cluster_count = len({seg.raw_speaker for seg in matched_segments})
        unknown_count = len({seg.raw_speaker for seg in matched_segments if not seg.speaker_known})
    identification_unavailable = not matched_segments or all(
        not seg.speaker_known and seg.unknown_reason in _IDENTIFICATION_UNAVAILABLE
        for seg in matched_segments
    )
    payload = {
        "schema_version": 1,
        "recording_id": str(meeting_id),
        "attempt": attempt,
        "source": source.value,
        "outcome": outcome.value,
        "mic": "not_measured" if mic_silent is None else "silent" if mic_silent else "signal_detected",
        "segment_count": None if raw_segments is None else len(raw_segments),
        "first_offset_ms": min((start for start, _ in valid_spans), default=None),
        "last_offset_ms": max((end for _, end in valid_spans), default=None),
        "speaker_cluster_count": cluster_count,
        "unknown_cluster_count": unknown_count,
        "speaker_status": (
            "not_available" if speaker_degraded is None or not have_clusters or identification_unavailable
            else "degraded" if speaker_degraded else "normal"
        ),
    }
    event = "notetaker.recording_attempt " + json.dumps(payload, separators=(",", ":"))
    if len(event.encode("utf-8")) > 2048:
        raise ValueError("Diagnostic event exceeds size limit")
    _support_logger.info(event)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def set_pipeline_state(
    meeting_id: UUID,
    status: PipelineStatus,
    stage: PipelineStage,
    message: str,
    *,
    error_code: str | None = None,
    error_message: str | None = None,
) -> None:
    """Persist backend-owned pipeline progress for UI recovery and audits."""
    meeting = store.MEETINGS.get(meeting_id)
    if meeting is None:
        return

    now = _now()
    started_at = meeting.pipeline_started_at
    if status in (PipelineStatus.queued, PipelineStatus.processing) and started_at is None:
        started_at = now

    completed_at = meeting.pipeline_completed_at
    if status in (PipelineStatus.ready, PipelineStatus.failed):
        completed_at = now
    elif status in (PipelineStatus.queued, PipelineStatus.processing):
        completed_at = None

    updates = {
        "pipeline_status": status,
        "pipeline_stage": stage,
        "pipeline_stage_message": message,
        "pipeline_started_at": started_at,
        "pipeline_updated_at": now,
        "pipeline_completed_at": completed_at,
        "processing_error_code": error_code,
        "processing_error_message": error_message,
    }
    store.MEETINGS[meeting_id] = meeting.model_copy(update=updates)


def set_delivery_state(
    meeting_id: UUID,
    status: DeliveryStatus,
    error_message: str | None = None,
    *,
    error_code: str | None = None,
    recipients: list[str] | None = None,
    emailed_at: datetime | None = None,
) -> None:
    meeting = store.MEETINGS.get(meeting_id)
    if meeting is not None:
        store.MEETINGS[meeting_id] = meeting.model_copy(
            update={
                "delivery_status": status,
                "delivery_error_message": error_message,
                "delivery_error_code": error_code,
                # Replay fields only survive while the state is emailed; any
                # other transition (reset, failure, re-upload) clears them so a
                # regenerated transcript can be emailed fresh.
                "delivery_recipients": list(recipients) if status is DeliveryStatus.emailed and recipients else [],
                "delivery_emailed_at": emailed_at if status is DeliveryStatus.emailed else None,
                "pipeline_updated_at": _now(),
            }
        )


def set_invitee_delivery_state(
    meeting_id: UUID,
    status: InviteeDeliveryStatus,
    error_message: str | None = None,
    *,
    error_code: str | None = None,
    recipients: list[str] | None = None,
) -> None:
    """Drive the invitee send's own state machine (IN-488, D7).

    Deliberately writes NO ``delivery_*`` field. ``set_delivery_state`` clears
    ``delivery_recipients`` on any move out of ``emailed``; doing that from an
    invitee failure would forget the organiser already has their copy, and the
    next retry would email them twice (the IN-478 history).
    """
    meeting = store.MEETINGS.get(meeting_id)
    if meeting is not None:
        store.MEETINGS[meeting_id] = meeting.model_copy(
            update={
                "invitee_delivery_status": status,
                "invitee_error_message": error_message,
                "invitee_error_code": error_code,
                "invitee_recipients": (
                    list(recipients)
                    if status is InviteeDeliveryStatus.sent and recipients
                    else []
                ),
            }
        )


def reset_invitee_state(meeting_id: UUID) -> None:
    """A regenerated transcript is new content, so it gets a new question."""
    meeting = store.MEETINGS.get(meeting_id)
    if meeting is not None:
        store.MEETINGS[meeting_id] = meeting.model_copy(
            update={
                "invitee_decision": InviteeDecision.pending,
                "invitee_delivery_status": InviteeDeliveryStatus.not_started,
                "invitee_error_message": None,
                "invitee_error_code": None,
                "invitee_recipients": [],
            }
        )


def _increment_attempt(meeting_id: UUID) -> int | None:
    meeting = store.MEETINGS.get(meeting_id)
    if meeting is None:
        return None
    attempt = meeting.processing_attempt + 1
    store.MEETINGS[meeting_id] = meeting.model_copy(update={"processing_attempt": attempt})
    return attempt


def reconcile_interrupted_pipelines() -> int:
    """Mark in-flight pipeline work from a prior process as retryable failed.

    Queued/processing state only exists in memory as an asyncio task. If the
    backend process restarts while a meeting is in either state, no task remains
    to advance it and upload/retry would otherwise 409 forever. On startup we
    make that state honest and retryable.
    """
    changed = 0
    for meeting_id, meeting in list(store.MEETINGS.items()):
        # An in-flight email send also only exists as in-process work. A restart
        # mid-send would otherwise leave delivery_status=emailing forever, and
        # the idempotency guard would then block every future email attempt.
        # The outcome is unknowable — Graph may have delivered before the
        # restart — so this must NOT become `failed` ("resend safe"): that is
        # exactly the duplicate-email path (IN-478). `unconfirmed` keeps the
        # retry open behind a check-your-inbox warning.
        if meeting.delivery_status is DeliveryStatus.emailing:
            set_delivery_state(
                meeting_id,
                DeliveryStatus.unconfirmed,
                "Email delivery was interrupted by a backend restart — the email "
                "may already have been delivered. Check your inbox before resending.",
                # unconfirmed is not a failure category (IN-478 regression
                # guard) — explicit to match the router's emailing→unconfirmed
                # site (meetings.py:614) rather than relying on the default.
                error_code=None,
            )
            changed += 1
        # IN-488: same reasoning for the invitee send. `sending` on disk means
        # the process died mid-send and the outcome is unknowable, so it must
        # not become `failed` ("resend safe"). Only the invitee machine moves:
        # the organiser's `emailed` record stays exactly as it was.
        if meeting.invitee_delivery_status is InviteeDeliveryStatus.sending:
            set_invitee_delivery_state(
                meeting_id,
                InviteeDeliveryStatus.unconfirmed,
                "The invitee email was interrupted by a backend restart — it "
                "may already have been delivered. Check with an invitee before "
                "resending.",
                error_code=None,
            )
            changed += 1
        if meeting.pipeline_status not in (PipelineStatus.queued, PipelineStatus.processing):
            continue
        log_delivery_failure(
            meeting_id,
            "pipeline",
            FailureReason.for_category(
                FailureCategory.interrupted, detail="startup_reconcile"
            ),
            code="startup_reconcile",
        )
        set_pipeline_state(
            meeting_id,
            PipelineStatus.failed,
            PipelineStage.failed,
            "Processing was interrupted by a backend restart. Retry processing when ready.",
            error_code=FailureCategory.interrupted.value,
            error_message=USER_SENTENCES[FailureCategory.interrupted],
        )
        changed += 1
    if changed:
        logger.warning("marked %s interrupted pipeline(s) retryable after startup", changed)
        store.save_snapshot()
    return changed


def sweep_stuck_pipelines() -> int:
    """Flip meetings stranded mid-pipeline to retryable-failed.

    ``reconcile_interrupted_pipelines`` only runs at startup, so it catches
    process restarts but not a *live* strand — e.g. an upload that set the
    meeting to ``queued`` but whose pipeline task never advanced (observed on a
    long recording whose upload request was interrupted before the task was
    scheduled). This runs periodically so such a meeting becomes honest and
    retryable instead of spinning in the UI forever.
    """
    settings = get_settings()
    now = _now()
    processing_limit = settings.pyannote_poll_timeout_seconds + PROCESSING_STALL_BUFFER_S
    changed = 0
    for meeting_id, meeting in list(store.MEETINGS.items()):
        status = meeting.pipeline_status
        if status is PipelineStatus.queued:
            limit = QUEUE_STALL_S
        elif status is PipelineStatus.processing:
            limit = processing_limit
        else:
            continue
        reference = (
            meeting.pipeline_updated_at
            or meeting.pipeline_started_at
            or meeting.created_at
        )
        if reference is None or (now - reference).total_seconds() <= limit:
            continue
        stall_detail = f"No pipeline progress for over {int(limit)}s while {status.value}."
        log_delivery_failure(
            meeting_id,
            "pipeline",
            FailureReason.for_category(FailureCategory.stalled, detail=stall_detail),
            code="watchdog",
        )
        set_pipeline_state(
            meeting_id,
            PipelineStatus.failed,
            PipelineStage.failed,
            USER_SENTENCES[FailureCategory.stalled],
            error_code=FailureCategory.stalled.value,
            error_message=USER_SENTENCES[FailureCategory.stalled],
        )
        changed += 1
    if changed:
        logger.warning("watchdog marked %s stalled pipeline(s) retryable", changed)
        store.save_snapshot()
    return changed


async def pipeline_watchdog_loop() -> None:
    while True:
        try:
            sweep_stuck_pipelines()
        except Exception:
            logger.exception("pipeline watchdog sweep failed")
        await asyncio.sleep(WATCHDOG_INTERVAL_S)


async def run_pipeline(
    meeting_id: UUID,
    audio_path: Path,
    *,
    storage_token: str | None = None,
    storage_actor: str = "Unknown user",
    recorder_email: str | None = None,
    graph_token: str | None = None,
    attempt: int | None = None,
) -> None:
    meeting = store.MEETINGS.get(meeting_id)
    if meeting is None:
        return
    mic_silent: bool | None = None
    raw_segments: list[TranscriptSegment] | None = None
    matched_segments: list[TranscriptSegment] | None = None
    speaker_degraded: bool | None = None
    speech_is_stub = False
    outcome: PipelineStatus | None = None
    try:
        await asyncio.sleep(STAGE_DELAY_S)  # sitting in the queue
        set_pipeline_state(
            meeting_id,
            PipelineStatus.processing,
            PipelineStage.transcribing_diarizing,
            "Transcribing and diarizing recording...",
        )

        mic_silent = await _stamp_recorder_audio_missing(meeting_id, audio_path)

        speech = get_speech_provider()
        speech_is_stub = isinstance(speech, StubSpeechProvider)
        raw_segments = await speech.transcribe_diarized(audio_path, meeting)
        await asyncio.sleep(STAGE_DELAY_S)

        # Speaker matching via pyannoteAI `/v1/identify` using enrolled
        # voiceprints (IN-69). If identification fails or confidence/overlap is
        # insufficient, segments remain Unknown rather than guessed.
        set_pipeline_state(
            meeting_id,
            PipelineStatus.processing,
            PipelineStage.identifying_speakers,
            "Identifying enrolled speakers...",
        )
        voiceprint_resolution = await asyncio.to_thread(
            resolve_meeting_voiceprints,
            meeting,
            recorder_email=recorder_email,
            access_token=storage_token,
        )
        matcher = get_speaker_matcher()
        segments, participants, unknown_count = await matcher.match_speakers(
            raw_segments,
            meeting,
            audio_path,
            enrolled_voiceprints=voiceprint_resolution.records,
        )
        matched_segments = segments
        speaker_degraded = voiceprint_resolution.degraded

        set_pipeline_state(
            meeting_id,
            PipelineStatus.processing,
            PipelineStage.extracting_notes,
            "Extracting summary and action items...",
        )
        # IN-383: fetch the company context once per pipeline run and pass the
        # string down, so map/reduce long meetings never refetch per chunk.
        # Enrichment only — the provider never raises, and None proceeds
        # identically to today. The delegated Graph token arrives via
        # X-MN-Graph-Token on upload/retry; on long meetings it may have
        # expired by this stage, which degrades to no-context inside the
        # provider (the 15-min TTL cache usually still serves content).
        company_context = await asyncio.to_thread(get_company_context, graph_token)
        llm = get_llm_provider()
        structured_output = await llm.generate(
            segments,
            company_context=company_context,
            # IN-390: same classification the export will stamp, so the prompt
            # and the canonical artifact agree.
            meeting_type=derive_meeting_type(store.MEETINGS.get(meeting_id, meeting)),
        )
        summary = compose_plain_summary(structured_output)
        summary_html = render_summary_html(structured_output)
        items = action_items_from_output(meeting_id, structured_output)
        await asyncio.sleep(STAGE_DELAY_S)

        # Items owned by an unidentified speaker stay unassigned until named.
        # Unidentified speakers are labelled "Speaker N" (IN-127); "Unknown"
        # is kept for backward compatibility with older stored data.
        for item in items:
            if item.owner is not None and (
                item.owner.startswith("Speaker ") or item.owner.startswith("Unknown")
            ):
                item.owner = None
                item.owner_email = None
                item.owner_confidence = None
                item.owner_source = None
                item.assigned_to = None
                item.assigned_to_department = None

        store.TRANSCRIPTS[meeting_id] = segments
        store.PARTICIPANTS[meeting_id] = participants
        store.SUMMARIES[meeting_id] = summary
        if summary_html:
            store.SUMMARY_HTML[meeting_id] = summary_html
        else:
            store.SUMMARY_HTML.pop(meeting_id, None)
        # A reprocessing run replaces the meeting's outputs wholesale — items
        # from the prior run reference an obsolete transcript and must not
        # accumulate alongside the new set.
        for stale_id in [
            item_id
            for item_id, item in store.ACTION_ITEMS.items()
            if item.meeting_id == meeting_id
        ]:
            del store.ACTION_ITEMS[stale_id]
        for item in items:
            store.ACTION_ITEMS[item.id] = item

        # Private to participants by default (decision #7): matched (known)
        # participants get viewer access automatically.
        access = store.ACCESS.setdefault(meeting_id, [])
        for participant in participants:
            if participant.known and not any(e.user == participant.name for e in access):
                access.append(
                    MeetingAccessEntry(user=participant.name, role=AccessRole.viewer)
                )

        current = store.MEETINGS[meeting_id]
        store.MEETINGS[meeting_id] = current.model_copy(
            update={
                "unknown_speaker_count": unknown_count,
                "action_item_count": len(items),
                "speaker_id_degraded": voiceprint_resolution.degraded,
            }
        )
        set_pipeline_state(
            meeting_id,
            PipelineStatus.ready,
            PipelineStage.ready,
            "Transcript and notes are ready.",
        )
        # Canonical IN-384 artifact for Blob upload/downstream consumers,
        # built from the just-stored transcript/summary/action items.
        refresh_meeting_export(
            meeting_id,
            structured_output=structured_output,
        )
        # Blob delivery is a non-blocking post-processing concern. Its service
        # contains normal failure handling; this boundary also protects ready
        # pipeline outputs if a future delivery bug unexpectedly escapes.
        try:
            await deliver_meeting_to_blob(
                meeting_id,
                access_token=storage_token,
                actor=storage_actor,
                include_audio=True,
            )
        except Exception:
            # Do not log the exception: a provider bug could embed the
            # delegated token or a short-lived SAS URL in its message.
            logger.error("meeting Blob delivery failed unexpectedly for %s", meeting_id)
        logger.info("pipeline ready for %s at %s", meeting_id, _now())
        outcome = PipelineStatus.ready
    except Exception as exc:
        logger.exception("pipeline failed for %s", meeting_id)
        reason = classify(exc, stage="pipeline")
        log_delivery_failure(meeting_id, "pipeline", reason, code=exc.__class__.__name__)
        set_pipeline_state(
            meeting_id,
            PipelineStatus.failed,
            PipelineStage.failed,
            reason.user_sentence,
            error_code=reason.category.value,
            error_message=reason.user_sentence,
        )
        outcome = PipelineStatus.failed
    finally:
        # Async task runs outside any request, so persist explicitly.
        store.save_snapshot()
        current = store.MEETINGS.get(meeting_id)
        if (attempt is not None and outcome is not None and current is not None
                and current.processing_attempt == attempt and current.pipeline_status == outcome):
            try:
                _log_recording_attempt(
                    meeting_id=meeting_id, attempt=attempt, source=meeting.source, outcome=outcome,
                    mic_silent=mic_silent,
                    raw_segments=None if speech_is_stub else raw_segments,
                    matched_segments=None if speech_is_stub else matched_segments,
                    speaker_degraded=None if speech_is_stub else speaker_degraded,
                )
            except Exception:
                # Diagnostics must not affect processing or include exception content.
                try:
                    _support_logger.warning("notetaker.recording_attempt_diagnostic_failed")
                except Exception:
                    pass


def kick_pipeline(
    meeting_id: UUID,
    audio_path: Path,
    *,
    storage_token: str | None = None,
    storage_actor: str = "Unknown user",
    recorder_email: str | None = None,
    graph_token: str | None = None,
) -> None:
    attempt = _increment_attempt(meeting_id)
    # The canonical export describes outputs this run is about to replace;
    # IN-386 must not be able to upload a stale artifact mid-reprocess.
    store.MEETING_EXPORTS.pop(meeting_id, None)
    meeting = store.MEETINGS.get(meeting_id)
    if meeting is not None:
        meeting.blob_status = BlobStatus.pending
        meeting.blob_error_message = None
        meeting.blob_error_code = None
    store.BLOB_DELIVERY_STARTED_AT.pop(meeting_id, None)
    set_delivery_state(meeting_id, DeliveryStatus.not_started)
    reset_invitee_state(meeting_id)
    set_pipeline_state(
        meeting_id,
        PipelineStatus.queued,
        PipelineStage.queued,
        "Recording uploaded. Waiting to start processing...",
    )
    task = asyncio.create_task(
        run_pipeline(
            meeting_id,
            audio_path,
            storage_token=storage_token,
            storage_actor=storage_actor,
            recorder_email=recorder_email,
            graph_token=graph_token,
            attempt=attempt,
        )
    )
    _PIPELINE_TASKS.add(task)
    task.add_done_callback(_PIPELINE_TASKS.discard)
