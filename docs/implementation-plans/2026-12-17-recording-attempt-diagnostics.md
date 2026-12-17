# Recording attempt diagnostics (IN-621)

Notetaker writes `notetaker.recording_attempt` once for a scheduled attempt that persisted a terminal outcome and is still current. This is diagnostic evidence, not a change to recording, transcription, matching, or delivery behavior. A retry gets its own attempt number. A crashed, cancelled, superseded, or unpersisted attempt may leave no terminal event.

## Reading a report

- Find the event in the existing `main.log.gz` attachment or recent log excerpt. Match it by recording UUID, or approximate processing time and attempt if the UUID is unavailable. The tail can include other recordings, so don't use the newest event by default. Log rotation can remove older evidence; a missing event is not proof of success or failure.
- `mic`: `silent`, `signal_detected`, or `not_measured`. Signal only means the existing recorder mic probe did not classify the track as silent. It does not measure remote Teams audio or intelligibility.
- `segment_count`, `first_offset_ms`, `last_offset_ms`: turns and positive-length timing spans returned to this attempt, not proof of continuous speech or correct wording. A failed attempt does not reuse an earlier transcript. `null` means the value wasn't available from this attempt; the unconfigured speech provider's placeholder does not count as transcription.
- `speaker_cluster_count`, `unknown_cluster_count`, `speaker_status`: a raw diarization cluster is counted as unknown if any of its turns remain unnamed. `normal` means matching returned without a known unavailable or degraded indication; it is not proof that the selected names are correct. `degraded` indicates the lookup fallback when matching evidence is available. `not_available` takes precedence when matching evidence was unavailable, including when lookup also degraded.

The new event includes only an opaque recording UUID, attempt/outcome, capture source, mic result, counts and timing offsets. It has no names, meeting title, transcript, audio, voiceprints, provider references or secrets. The existing log timestamp and report destination are unchanged. A report can carry this event when a user submits it; there is no new report sender, upload, or collector.

## Verification and release gate

On 17 December 2026, 69 network-blocked backend tests passed, covering synthetic ready/failure/retry paths, superseded attempts, snapshot failure, cancellation, inconclusive mic probes, degraded matching, field allowlisting, and mocked Graph composition.

The Windows component smoke also passed. The project PyInstaller spec built an unsigned frozen backend (exe SHA-256 `E548FD591D9536A6049FBA1D2D719DFE825E793C34F9C22E9AB8098E47464320`). A separate Electron fixture ran the actual supervisor, logger and report proxy with a scratch profile, private port and no provider credentials. A generated tone went through the frozen backend's real upload and processing flow. The supervisor wrote the diagnostic event into the scratch `main.log`, and the report proxy included it in the inline excerpt and compressed attachment on one intercepted Send. The unavailable speech stub was correctly reported as unavailable evidence, not a 10-second transcription. No real report was sent and the installed Notetaker was untouched.

This was a frozen-backend/Electron component smoke, not a signed installer or live-user rollout. A release decision is separate from implementation and must re-confirm the approved report-log metadata boundary.
