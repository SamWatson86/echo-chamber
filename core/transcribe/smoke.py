"""Exercise isolated control + SFU with synthetic, overlapping 16 kHz mono WAVs."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import wave

from livekit import rtc


def api(path, token=None, body=None, expected=200):
    request = Request("http://127.0.0.1:19443" + path,
                      None if body is None else (json.dumps(body).encode() if body else b""),
                      {"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    try:
        response = urlopen(request, timeout=5)
    except HTTPError as exc:
        response = exc
    with response:
        assert response.status == expected, (path, response.status, expected)
        return json.loads(response.read() or b"null") if expected < 300 else None


async def publish(room, source):
    audio = rtc.AudioSource(16000, 1)
    track = rtc.LocalAudioTrack.create_audio_track("test", audio)
    await room.local_participant.publish_track(track, rtc.TrackPublishOptions(source=source))
    return audio


async def speak(source, path):
    with wave.open(path) as audio:
        data = audio.readframes(audio.getnframes()) + bytes(32000)
    for i in range(0, len(data), 640):
        await source.capture_frame(rtc.AudioFrame(data[i:i+640].ljust(640, b"\0"), 16000, 1, 320))
    await source.wait_for_playout()


async def main():
    admin = api("/v1/auth/login", body={"password": "test-only"})["token"]
    base = "/api/transcripts"
    api(base, admin, {}, 401)
    api("/v1/auth/token", admin, dict(identity="echo$transcriber", room="main"), 403)
    users = []
    for key, name in [("a", "Alex"), ("b", "Sam")]:
        body = dict(identity=name.lower() + "-1234", name=name, room="main",
                    participantAuthKey=key*64)
        token = api("/v1/auth/token", admin, body)["token"]
        api(base, token, {}, 403)
        beat = api("/v1/participants/heartbeat", token, body)
        assert beat["can_transcribe"] == (key == "a")
        room = rtc.Room()
        await room.connect("ws://127.0.0.1:17880", token)
        users.append((room, token, body))

    (one, owner, body), (two, other, _) = users
    mic = rtc.TrackSource.SOURCE_MICROPHONE
    first = await publish(one, mic)
    api(base, other, {}, 403)
    sid = api(base, owner, {}, 202)["id"]
    path = f"{base}/{sid}"
    api(base, owner, {}, 409)
    api(base, other, expected=403)
    api(path, other, expected=403)
    api(path + "/stop", other, {}, 403)
    assert sid in api(base, owner)["ids"]

    async def wait_for(predicate):
        for _ in range(60):
            data = api(path, owner)
            if predicate(data):
                return data
            assert data["active"], data
            await asyncio.sleep(0.25)
        raise TimeoutError(data)

    await wait_for(lambda d: d["events"] and d["events"][0]["kind"] == "ready")
    second = await publish(two, mic)
    screen = await publish(two, rtc.TrackSource.SOURCE_SCREENSHARE_AUDIO)
    assert all("echo$transcriber" in room.remote_participants for room, *_ in users)
    await asyncio.sleep(1)
    api("/v1/participants/heartbeat", owner, body)
    started = time.time()
    await asyncio.gather(speak(first, "first.wav"), speak(second, "second.wav"), speak(screen, "first.wav"))
    api("/v1/participants/heartbeat", owner, body)
    api(path + "/stop", owner, {}, 202)
    data = await wait_for(lambda d: not d["active"])
    print(data)
    assert data["events"][-1]["kind"] == "done"
    lines = [event for event in data["events"] if event["kind"] == "line"]
    assert len(lines) == 2 and all(abs(line["at"]/1000 - started) < 2 for line in lines)
    by_name = {line["speaker"]: line["text"].lower() for line in lines}
    assert "train station" in by_name["Alex"] and "blue notebook" in by_name["Sam"]
    sid = api(base, owner, {}, 202)["id"]
    path = f"{base}/{sid}"
    await wait_for(lambda d: d["events"] and d["events"][0]["kind"] == "ready")
    await one.disconnect()
    await wait_for(lambda d: not d["active"])
    await two.disconnect()
    for _, token, info in users:
        api("/v1/participants/leave", token, info, 204)
    print("Access, simultaneous speech, screen exclusion, stop and departure passed.")


def run_candidate(exe, home):
    with tempfile.TemporaryDirectory() as work:
        root = Path(work)
        env = {k: os.environ[k] for k in ("SystemRoot", "TEMP", "TMP", "WINDIR", "SystemDrive")}
        env.update(
            CORE_BIND="127.0.0.1", CORE_PORT="19443", CORE_ADMIN_PASSWORD="test-only",
            CORE_SFU_HTTP="http://127.0.0.1:17880", CORE_SFU_PROXY="ws://127.0.0.1:17880", LK_API_KEY="smoke",
            LK_API_SECRET="0123456789abcdef"*3, CORE_TRANSCRIBE_HOME=home,
            CORE_TRANSCRIBE_OWNER_SHA256=hashlib.sha256(b"a"*64).hexdigest(),
            CORE_SESSION_LOG_DIR=str(root/"sessions"), CORE_CHAT_DIR=str(root/"chat"),
            CORE_CHAT_UPLOADS_DIR=str(root/"uploads"), CORE_SOUNDBOARD_DIR=str(root/"sounds"),
            ECHO_CORE_VIEWER_DIR=str(root/"viewer"), CORE_ENV_PATH=str(root/"test.env"),
        )
        (root/"viewer").mkdir()
        (root/"viewer"/"index.html").touch()
        (root/"test.env").touch()
        with subprocess.Popen([exe], cwd=root, env=env) as proc:
            try:
                time.sleep(1)
                assert proc.poll() is None
                asyncio.run(main())
            finally:
                proc.terminate()
                proc.wait()
                if sys.exc_info()[0]:
                    # The subscriber sees EOF and releases the temporary directory.
                    time.sleep(3)


if __name__ == "__main__":
    run_candidate(sys.argv[1], os.getcwd())
