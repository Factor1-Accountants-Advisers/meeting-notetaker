from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Backend configuration.

    Values come from environment variables (prefix MN_) or a local .env file.
    Secrets are injected from Azure Key Vault in deployed environments — never
    committed to the repo (requirements §7).
    """

    model_config = SettingsConfigDict(env_prefix="MN_", env_file=".env", extra="ignore")

    environment: str = "dev"
    # Set by the packaged supervisor at spawn (IN-484): /health echoes it so
    # the supervisor can refuse to adopt a stale orphaned backend. Empty for
    # manually-run dev backends.
    app_version: str = ""
    api_v1_prefix: str = "/api/v1"
    data_dir: str = ""  # When set, all data paths derive from here (packaged builds)

    # Cloud resource endpoints (placeholders until provisioning).
    blob_account_url: str = ""
    postgres_dsn: str = ""
    key_vault_url: str = ""
    # OpenAI / Azure OpenAI (summaries + action items).
    openai_api_key: str = ""  # direct OpenAI API key (sk-...)
    openai_endpoint: str = ""
    openai_deployment: str = ""

    # PyannoteAI transcription + voiceprint identification per Jira IN-64/IN-69.
    similarity_threshold: float = 0.62
    # IN-79: approved key people for controlled second-pass voiceprint expansion.
    # Comma-separated employee ids/emails, e.g. "df@factor1.com.au,tc@factor1.com.au".
    voiceprint_expansion_employee_ids: str = ""
    voiceprint_expansion_cap: int = 5
    voiceprint_expansion_min_confidence: float = 0.85
    pyannote_api_key: str = ""
    pyannote_api_endpoint: str = "https://api.pyannote.ai"
    pyannote_model_version: str = "precision-2"
    # Explicit opt-in only: enrolling with synthetic voiceprints would mark a
    # person enrolled while leaving them unmatchable, so this never switches on
    # by itself the way the other provider stubs do.
    voiceprint_stub_enabled: bool = False
    pyannote_transcription_model: str = ""
    pyannote_transcription_language: str = ""
    pyannote_poll_interval_seconds: int = 10
    pyannote_poll_timeout_seconds: int = 1800
    # Optional diarization speaker-count hint (IN-86). 0 = let pyannote decide
    # (default). Set to a known speaker count to improve separation on hard
    # audio (e.g. a pre-mixed Teams downlink). Deliberately NOT auto-derived
    # from Graph attendees: attendees != speakers, and a silent recorder mic
    # means the attendee count over-estimates the audible speakers.
    pyannote_num_speakers: int = 0
    pyannote_hf_token: str = ""  # legacy/dev only; not the Slice 1 pyannoteAI API credential

    # SharePoint transcript delivery. Empty values use the local locked-folder stand-in.
    # Default drive ID is the real InnovationsandSystems/Transcriptions library
    # (provisioned by David A, 30 Jun 2026; discovered 29 Jul 2026). Safe to
    # commit — this is a non-secret identifier like the Storage API URL.
    sharepoint_drive_id: str = "b!its7p8x1KUWVWYJnCLxVhp1w_W9IycxPs8OjtR0Tbd_9RFZUGE0fTJ_8PkmnBf55"
    # Uploads land in per-owner folders under this nested library folder
    # (David A, 29 Jul 2026 — supersedes IN-387's flat library root).
    sharepoint_folder_path: str = "Transcriptions"

    # IN-383 company context file that enriches meeting summaries. Both empty
    # (default) = local stand-in mode: backend/var/context/company-context.md
    # is read when present. Both set = fetch the SharePoint drive item content
    # via Graph with the delegated token. Context is enrichment only — absence
    # or fetch failure never blocks the pipeline.
    context_drive_id: str = ""
    context_file_path: str = ""

    # Raw-audio retention (requirements §6.2 engineering default).
    audio_retention_days: int = 30

    # Delivery recipient allowlist (7 Aug 2026 incident). Comma-separated mail
    # domains permitted to receive transcripts/summaries by email or SharePoint
    # grant. Blank = the built-in group list in app.services.recipient_policy;
    # it never means "allow nothing". Widening this is the supported way to add
    # a company without a release.
    delivery_domain_allowlist: str = ""
    # Delivery mode (IN-488, D10). History: on 18 Aug 2026 a Notetaker
    # auto-recorded a scheduled meeting while its user was in an unrelated
    # in-person client conversation, and that transcript went to the meeting's
    # invitees; delivery became organiser-only (David F via David A).
    #   "ask"       (default) the recording owner is asked when notes are
    #               ready; no answer = organiser only.
    #   "organizer" never ask, organiser only: exactly the v2.0.29+ behaviour,
    #               which makes it the KILL SWITCH. It also blocks "Send to N
    #               invitees" and any stored approval.
    #   "attendees" invitees always receive it, nobody is asked.
    # Anything else reads as "organizer". Flip via the MN_DELIVERY_RECIPIENTS
    # repo variable + release, or per machine through the %PROGRAMDATA%
    # backend.env override with no release.
    delivery_recipients: str = "ask"

    # IN-471 Storage API (Slice 2). Empty = stub mode AND central enrolment
    # not yet required (config-flagged cutover). MN_STORAGE_API_SCOPE is also
    # read by the Electron main process for MSAL token acquisition — both
    # processes must see these MN_* variables.
    storage_api_url: str = ""
    storage_api_scope: str = ""
    storage_api_enabled: bool = True


@lru_cache
def get_settings() -> Settings:
    return Settings()
