"""Single room subscriber. stdin is a private control pipe, stdout is JSONL."""
import asyncio
from collections import deque
import json
import os
import sys
import threading
import time

import numpy as np
from faster_whisper import WhisperModel
from livekit import rtc

RATE = 16000


def emit(kind, **fields):
    print(json.dumps(dict(kind=kind, **fields)), flush=True)


def microphone(pub, person):
    return (pub.kind == rtc.TrackKind.KIND_AUDIO
            and pub.source == rtc.TrackSource.SOURCE_MICROPHONE
            and not person.identity.endswith(("$screen", "$native-presenter")))


class Utterance:
    """Keep 300 ms of lead-in. Flush on pauses, an Opus gap, or a long turn."""

    def __init__(self, submit):
        self.submit = submit
        self.lead = deque(maxlen=15)
        self.samples = []
        self.last_voice = 0

    def push(self, frame, now):
        audio = np.frombuffer(frame.data, dtype=np.int16).astype(np.float32) / 32768
        if self.samples and now - self.last_voice > 0.65:
            self.flush()
        voiced = np.mean(audio * audio) > 0.000009
        if voiced:
            if not self.samples:
                self.samples.extend(self.lead)
                self.start = now - (len(self.lead) + 1) * 0.02
                self.lead.clear()
            self.last_voice = now
        if self.samples or voiced:
            self.samples.append(audio)
            if len(self.samples) >= 600:
                self.flush()
        else:
            self.lead.append(audio)

    def flush(self):
        if self.samples:
            self.submit(self.start, np.concatenate(self.samples))
            self.samples.clear()
        self.lead.clear()


def recognize(model, audio):
    segments, _ = model.transcribe(
        audio, language="en", beam_size=3, condition_on_previous_text=False,
        vad_filter=True, vad_parameters=dict(min_speech_duration_ms=200),
    )
    return [(s.start, s.text.strip()) for s in segments if s.text.strip()]


async def run(config):
    loop = asyncio.get_running_loop()
    stopping = asyncio.Event()

    def watch_parent():
        os.read(sys.stdin.fileno(), 1)
        if not loop.is_closed():
            loop.call_soon_threadsafe(stopping.set)

    threading.Thread(target=watch_parent, daemon=True).start()
    model = await asyncio.to_thread(
        WhisperModel, config["model"], device="cpu", compute_type="int8",
        cpu_threads=5, local_files_only=True,
    )
    if stopping.is_set():
        emit("done")
        return

    room = rtc.Room()
    pending = asyncio.Queue(maxsize=32)
    readers = {}
    failed = False

    def fail(*_):
        nonlocal failed
        failed = True
        stopping.set()

    async def transcribe():
        while True:
            job = await pending.get()
            if job is None:
                return
            start, person, audio = job
            for offset, text in await asyncio.to_thread(recognize, model, audio):
                emit("line", at=round(1000 * (start + offset)), speaker=person.name or person.identity,
                     identity=person.identity, text=text)

    async def listen(track, person):
        stream = rtc.AudioStream(track, sample_rate=RATE, num_channels=1, frame_size_ms=20)
        utterance = Utterance(lambda start, audio: pending.put_nowait((start, person, audio)))
        # A muted microphone can stop supplying frames altogether.
        timer = None

        def idle():
            try:
                utterance.flush()
            except asyncio.QueueFull:
                fail()

        try:
            async for event in stream:
                if stopping.is_set():
                    break
                utterance.push(event.frame, time.time())
                if timer:
                    timer.cancel()
                timer = loop.call_later(0.75, idle)
        finally:
            if timer:
                timer.cancel()
            try:
                utterance.flush()
            finally:
                await stream.aclose()

    def check(task):
        if not task.cancelled() and task.exception():
            fail()

    def subscribe(pub, person):
        if microphone(pub, person) and not stopping.is_set():
            pub.set_subscribed(True)

    @room.on("track_subscribed")
    def subscribed(track, pub, person):
        if microphone(pub, person) and not stopping.is_set():
            task = asyncio.create_task(listen(track, person))
            readers[track] = task
            task.add_done_callback(check)
            task.add_done_callback(lambda _: readers.pop(track, None))

    @room.on("track_unsubscribed")
    def unsubscribed(track, *_):
        if track in readers:
            readers[track].cancel()

    @room.on("participant_disconnected")
    def departed(person):
        if person.identity == config["owner"]:
            stopping.set()

    room.on("disconnected", fail)
    room.on("reconnecting", fail)
    room.on("track_subscription_failed", fail)
    await room.connect(config["url"], config["token"], options=rtc.RoomOptions(auto_subscribe=False))
    # Let LiveKit distribute the visible recorder presence before subscribing.
    try:
        await asyncio.wait_for(stopping.wait(), timeout=2.5)
    except TimeoutError:
        pass
    if config["owner"] not in room.remote_participants or stopping.is_set():
        await room.disconnect()
        raise RuntimeError("Owner unavailable")

    consumer = asyncio.create_task(transcribe())
    consumer.add_done_callback(check)
    room.on("track_published", subscribe)
    emit("ready", room=config["room"])
    for person in room.remote_participants.values():
        for pub in person.track_publications.values():
            subscribe(pub, person)

    await stopping.wait()
    room.off("disconnected", fail)
    tasks = list(readers.values())
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    await room.disconnect()
    if not consumer.done():
        await pending.put(None)
    await consumer
    emit("error" if failed else "done")


if __name__ == "__main__":
    try:
        asyncio.run(run(json.loads(sys.stdin.buffer.readline())))
    except Exception:
        emit("error")
        raise
