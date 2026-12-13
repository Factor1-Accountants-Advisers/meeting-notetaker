"""Provider-selection rules for voiceprint enrolment.

The enrolment stub is the one stub in this backend whose output leaves the
machine: it is written to the local registry and, when central enrolment is
configured, registered centrally and shared with every Notetaker. So its
selection rules need their own tests rather than being assumed — a review of the
original seam found nothing asserted which provider ran, and nothing asserted
the "production still refuses" claim.

Run: PYTHONPATH=backend python -m unittest discover -s backend/tests -t backend
"""
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from app.services.voiceprint_enrolment import (
    PyannoteEnrolmentProvider,
    StubEnrolmentProvider,
    VoiceprintEnrolmentUnavailable,
    get_enrolment_provider,
)


def settings(*, api_key: str = "", stub: bool = False) -> SimpleNamespace:
    return SimpleNamespace(
        pyannote_api_key=api_key,
        pyannote_api_endpoint="https://api.pyannote.ai",
        pyannote_poll_interval_seconds=5,
        pyannote_poll_timeout_seconds=300,
        pyannote_model_version="precision-2",
        voiceprint_stub_enabled=stub,
    )


class ProviderSelectionTests(unittest.TestCase):
    def _get(self, cfg, *, central_required: bool):
        with patch(
            "app.services.voiceprint_enrolment.get_settings", return_value=cfg
        ), patch(
            "app.services.voiceprint_enrolment.central_enrolment_required",
            return_value=central_required,
        ):
            return get_enrolment_provider()

    def test_real_key_wins_over_the_stub_flag(self):
        provider = self._get(settings(api_key="key", stub=True), central_required=False)
        self.assertIsInstance(provider, PyannoteEnrolmentProvider)
        self.assertEqual(provider.model_version, "precision-2")

    def test_no_key_and_no_flag_refuses(self):
        with self.assertRaises(VoiceprintEnrolmentUnavailable):
            self._get(settings(), central_required=False)

    def test_flag_without_central_enrolment_returns_the_stub(self):
        provider = self._get(settings(stub=True), central_required=False)
        self.assertIsInstance(provider, StubEnrolmentProvider)

    def test_flag_with_central_enrolment_refuses(self):
        # The dangerous combination: a synthetic voiceprint would be registered
        # centrally and clear the gate for someone who can never be matched.
        with self.assertRaises(VoiceprintEnrolmentUnavailable):
            self._get(settings(stub=True), central_required=True)

    def test_stub_is_labelled_as_stub_not_as_a_pyannote_model(self):
        provider = self._get(settings(stub=True), central_required=False)
        self.assertEqual(provider.model_version, "stub")


if __name__ == "__main__":
    unittest.main()
