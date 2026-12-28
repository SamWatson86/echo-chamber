# Room transcription on Windows

In a connected room, the enrolled desktop has **More → Transcribe**. Tell
everyone before starting. Wait for the live status before speaking. Closing
the panel keeps capture running. Use **Stop transcription** or leave the room
to finish. Open the panel again to select a saved session or save a text copy.

A visible, subscribe-only LiveKit participant processes each microphone
independently. The English model runs locally on CPU. The displayed name
comes from the track owner. Hover over it for the participant identity.
Two people sharing one microphone share a label. Times are approximate
speech onset, displayed in the reader's local time. Live entries can arrive
out of order and are sorted by capture time. Names and words can be wrong.
No raw audio files are saved. JSONL text remains under
`CORE_SESSION_LOG_DIR\transcripts` until the operator deletes it. Restrict that
directory to SYSTEM, Administrators and Sam. Never serve it as static content.

## Enrollment and runtime

The control executable embeds worker.py. The runtime and model are external.
Use a dedicated, access-controlled directory outside the viewer and Git tree.
The tested Windows x64 layout under `CORE_TRANSCRIBE_HOME` is

- `python\speech\python.exe` from standalone CPython 3.12.13, with the
  packages in requirements.txt installed in that isolated interpreter.
- `model\` with config.json, model.bin, tokenizer.json and vocabulary.txt from
  Systran/faster-whisper-small.en. The tested model.bin SHA-256 is
  `62b2a45b05ee59acb4a5341b33ee35e041395d378d418a18acfe4c9e768ee37a`.
  Startup uses local files only. The LiveKit URL uses CORE_SFU_PROXY or
  defaults to ws://127.0.0.1:7880.

Set `CORE_TRANSCRIBE_OWNER_SHA256` in the restricted control environment to
the hex SHA-256 digest of the 64 ASCII characters of the enrolled desktop's
`echo-core-participant-auth-key` in its Echo settings. Never log, copy to
Git or use the key itself as the configuration value. A fresh installation
or reset key requires re-enrollment. Anyone using that same desktop profile
has the same rights. Missing configuration disables the feature. Preserve
the existing production network settings during deployment.

## Control API

All requests require a current participant bearer token, matching installation
binding, room and fresh heartbeat. The heartbeat returns `can_transcribe`
for menu visibility. Shared admin access and display names grant no rights.

- GET /api/transcripts returns session ids newest first and the active id or null.
- POST /api/transcripts takes no body and returns 202 with an id. The signed
  room is authoritative. Wait for the ready event before treating it as live.
- GET /api/transcripts/{id} returns active, stopping and events. Events are
  ready (room), line (at in Unix milliseconds, speaker, identity and text),
  done or error. A stopped session without done is incomplete.
- POST /api/transcripts/{id}/stop takes no body and returns 202. Poll until
  inactive to include final words. Capture also ends on owner departure,
  room change, stale presence, original token expiry or control shutdown.

Invalid credentials return 401, unauthorized or inactive participants 403,
invalid read ids 400, disabled or missing transcripts 404, conflicting starts
or stale stops 409 and unavailable storage or launch failures 503.

## Isolated smoke test

Run a separate loopback LiveKit instance on 17880 with dedicated media ports
and the test-only key and secret in smoke.py. Never use production credentials.
In a test runtime directory laid out as above, provide mono 16 kHz PCM16
first.wav saying “We should meet at the train station tomorrow morning” and
second.wav saying “Please bring the blue notebook and a bottle of water”.
Run the isolated interpreter with `-I <path-to-smoke.py> <absolute-control-exe>`.
The harness uses temporary data and port 19443. It checks authorization,
overlapping microphones, a late publication, screen audio exclusion, visible
recorder presence, timestamps, stop and automatic shutdown on departure.
