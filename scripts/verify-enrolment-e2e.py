"""End-to-end check of the enrolment path the wizard drives, against a live server.

Runs the real backend (FastAPI) with providers left as stubs and an isolated data
directory, then does what the renderer does:

  1. POST /people/me                — create the person on first sign-in
  2. GET  /people/{id}/enrollment   — expect not enrolled
  3. POST /people/{id}/enroll       — three clips + consent, as the wizard sends
  4. GET  /people/{id}/enrollment   — expect enrolled

Audio is synthetic (silence with a low tone), never a person's voice, and no
provider is called: MN_* keys are cleared so the stub providers answer. This
proves the request/response path, not transcription quality.

Usage: python scripts/verify-enrolment-e2e.py --port 8788
"""
import argparse
import base64
import json
import math
import os
import struct
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import wave
import io

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def wav_b64(seconds=6.0, rate=16000, freq=180.0) -> str:
    """A quiet tone: valid WAV, deliberately synthetic, never a human voice."""
    frames = int(seconds * rate)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        for i in range(frames):
            sample = int(3000 * math.sin(2 * math.pi * freq * i / rate))
            handle.writeframes(struct.pack("<h", sample))
    return base64.b64encode(buf.getvalue()).decode("ascii")


def call(method, url, payload=None, headers=None, expect=200):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Content-Type", "application/json")
    for key, value in (headers or {}).items():
        req.add_header(key, value)
    try:
        with urllib.request.urlopen(req, timeout=120) as response:
            body = response.read().decode()
            status = response.status
    except urllib.error.HTTPError as error:
        body = error.read().decode()
        status = error.code
    if status != expect:
        raise AssertionError(f"{method} {url} -> {status} (wanted {expect}): {body[:400]}")
    return json.loads(body) if body else {}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8788)
    args = parser.parse_args()

    data_dir = tempfile.mkdtemp(prefix="mn-enrolment-e2e-")
    env = {k: v for k, v in os.environ.items() if not k.startswith("MN_")}
    env.update(
        {
            "MN_DATA_DIR": data_dir,
            "PYTHONPATH": os.path.join(REPO, "backend"),
            # backend/.env carries live provider keys. Blank them explicitly:
            # environment variables outrank .env in pydantic-settings, so this
            # forces the stub providers and guarantees no paid call is made.
            "MN_PYANNOTE_API_KEY": "",
            "MN_PYANNOTE_HF_TOKEN": "",
            "MN_OPENAI_API_KEY": "",
            # No central store either: keeps enrolment local to the temp dir.
            "MN_STORAGE_API_URL": "",
            "MN_STORAGE_API_SCOPE": "",
            "MN_STORAGE_API_ENABLED": "false",
            # Explicitly allow the enrolment stub: synthetic voiceprints only,
            # local temp store, no provider call.
            "MN_VOICEPRINT_STUB_ENABLED": "1",
        }
    )

    python = os.path.join(REPO, "backend", ".venv", "Scripts", "python.exe")
    if not os.path.exists(python):
        python = os.path.join(REPO, "backend", ".venv", "bin", "python")

    server = subprocess.Popen(
        [python, "-m", "uvicorn", "app.main:app", "--port", str(args.port), "--log-level", "warning"],
        cwd=os.path.join(REPO, "backend"),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    base = f"http://127.0.0.1:{args.port}"
    email = "joseph.guerrero@factor1.com.au"
    # The enrol endpoint only accepts the signed-in user enrolling themselves, so
    # the identity headers must match the target person exactly.
    headers = {
        "X-MN-User": "Joseph Guerrero",
        "X-MN-User-Email": email,
        "X-MN-User-Oid": "00000000-0000-0000-0000-000000000001",
    }

    try:
        for _ in range(60):
            try:
                call("GET", f"{base}/health")
                break
            except Exception:
                time.sleep(0.5)
        else:
            raise AssertionError("backend did not start")

        person = call(
            "POST",
            f"{base}/api/v1/people/me",
            {"email": email, "name": "Joseph Guerrero"},
            headers,
        )
        employee_id = person.get("employee_id") or person.get("employeeId")
        assert employee_id, f"no employee id in {person}"
        print(f"1. person created: {employee_id} enrolled={person.get('enrolled')}")

        status = call("GET", f"{base}/api/v1/people/me/enrolment-status", None, headers)
        assert status.get("enrolled_locally") is False, f"expected not enrolled, got {status}"
        print(f"2. gate before: local={status.get('enrolled_locally')} central={status.get('centrally_enrolled')} required={status.get('central_required')}")

        clips = [wav_b64(), wav_b64(freq=200.0), wav_b64(freq=220.0)]
        result = call(
            "POST",
            f"{base}/api/v1/people/{employee_id}/enroll",
            {
                "clips_b64": clips,
                "mime_type": "audio/wav",
                "consent_confirmed": True,
                "sample_sources": ["uploaded", "uploaded", "uploaded"],
            },
            headers,
        )
        assert result.get("enrolled") is True, f"enrolment did not take: {result}"
        print(f"3. enrolled: enrolled={result.get('enrolled')} central={result.get('centrally_enrolled')}")

        after = call("GET", f"{base}/api/v1/people/me/enrolment-status", None, headers)
        assert after.get("enrolled_locally") is True, f"gate did not clear: {after}"
        print(f"4. gate after: local={after.get('enrolled_locally')} central={after.get('centrally_enrolled')}")

        # Negative paths the wizard can hit: no consent, wrong clip count.
        call(
            "POST",
            f"{base}/api/v1/people/{employee_id}/enroll",
            {"clips_b64": clips, "consent_confirmed": False},
            headers,
            expect=422,
        )
        print("5. no consent -> 422 (consent gate holds)")
        call(
            "POST",
            f"{base}/api/v1/people/{employee_id}/enroll",
            {"clips_b64": clips[:2], "consent_confirmed": True},
            headers,
            expect=422,
        )
        print("6. two clips -> 422 (three-clip rule holds)")
        print("\nverify-enrolment-e2e: ok (stub providers, synthetic audio)")
        return 0
    except Exception:
        # Surface what the server itself said; a silent client timeout hides the
        # real traceback behind uvicorn.
        server.terminate()
        try:
            output = server.communicate(timeout=10)[0] or b""
        except subprocess.TimeoutExpired:
            server.kill()
            output = b""
        print("--- server log tail ---")
        print("\n".join(output.decode(errors="replace").splitlines()[-25:]))
        raise
    finally:
        if server.poll() is None:
            server.terminate()
        try:
            server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            server.kill()


if __name__ == "__main__":
    sys.exit(main())
