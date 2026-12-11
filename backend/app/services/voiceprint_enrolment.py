"""Voiceprint enrolment provider seam.

Every other cloud dependency in this backend sits behind a provider interface
that falls back to a stub when its configuration is empty (see speech.py,
llm.py, email.py). Enrolment did not: the router built a PyannoteAIClient
inline and raised 503 without a key, which made the whole sign-up path
unverifiable without a live, paid pyannoteAI account.

The stub is NOT automatic, unlike those other services. Enrolling a person with
synthetic voiceprints would make them look enrolled while being unmatchable, so
it must be asked for explicitly with MN_VOICEPRINT_STUB_ENABLED=1. Production behaviour
without a key is unchanged: a clear 503.
"""
from __future__ import annotations

from typing import Protocol

from app.config import get_settings
from app.services.storage_api import central_enrolment_required
from app.services.pyannote_client import PyannoteAIClient, PyannotePollConfig


class VoiceprintEnrolmentUnavailable(Exception):
    """No provider can create voiceprints, and no stub was allowed."""


class VoiceprintEnrolmentProvider(Protocol):
    #: What created these voiceprints. Recorded on the person and in the central
    #: store so a synthetic enrolment can never pass for a real one.
    model_version: str

    def create_voiceprints(
        self, employee_id: str, clips: list[bytes], mime_type: str
    ) -> list[str]:
        """One provider voiceprint per clip, in the same order as the clips."""
        ...


class PyannoteEnrolmentProvider:
    def __init__(self, api_key: str, endpoint: str, poll: PyannotePollConfig, model: str) -> None:
        self._client = PyannoteAIClient(api_key, endpoint)
        self._poll = poll
        self._model = model
        self.model_version = model

    def create_voiceprints(
        self, employee_id: str, clips: list[bytes], mime_type: str
    ) -> list[str]:
        suffix = ".webm" if "webm" in mime_type else ".bin"
        values: list[str] = []
        for index, clip in enumerate(clips):
            values.append(
                self._client.extract_voiceprint_from_audio(
                    clip,
                    media_prefix=f"voiceprint-samples/{employee_id}/clip-{index + 1}",
                    model=self._model,
                    suffix=suffix,
                    content_type=mime_type,
                    poll=self._poll,
                )
            )
        return values


class StubEnrolmentProvider:
    """Deterministic placeholders, for local runs and tests only."""

    #: Deliberately not a pyannote model name: nothing downstream should mistake
    #: a synthetic enrolment for a real one.
    model_version = "stub"

    def create_voiceprints(
        self, employee_id: str, clips: list[bytes], mime_type: str
    ) -> list[str]:
        return [f"stub-voiceprint-{employee_id}-{index + 1}" for index in range(len(clips))]


def get_enrolment_provider() -> VoiceprintEnrolmentProvider:
    settings = get_settings()
    if settings.pyannote_api_key:
        return PyannoteEnrolmentProvider(
            settings.pyannote_api_key,
            settings.pyannote_api_endpoint or "https://api.pyannote.ai",
            PyannotePollConfig(
                interval_seconds=settings.pyannote_poll_interval_seconds,
                timeout_seconds=settings.pyannote_poll_timeout_seconds,
            ),
            settings.pyannote_model_version or "precision-2",
        )
    if settings.voiceprint_stub_enabled:
        # The stub is for local runs. Its output is written into the central
        # store and shared with every other Notetaker, so when central
        # registration is configured a synthetic voiceprint would clear the gate
        # for someone who can never be matched. Refuse rather than ship that.
        if central_enrolment_required():
            raise VoiceprintEnrolmentUnavailable(
                "voiceprint stub refused: central enrolment is configured"
            )
        return StubEnrolmentProvider()
    raise VoiceprintEnrolmentUnavailable("pyannoteAI API key is not configured")
