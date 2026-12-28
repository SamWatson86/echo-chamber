/* =========================================================
   CHANGELOG — What's New after each update
   Loaded AFTER app.js. Shares global scope.

   Uses a content stamp (not client binary version) so updates
   show even for viewer-only changes with no new release.
   ========================================================= */

var ECHO_CHANGELOG = [
  {
    version: "2026-12-28",
    title: "Room transcription",
    notes: [
      "Sam can start a private, timestamped transcript. You’ll see a notice while your room is being transcribed, including when you join partway through.",
      "Echo processes microphone speech locally on the server and saves text with each speaker’s name. Screen audio and music playback are excluded. No audio recording is kept."
    ]
  },
  {
    version: "2026-12-26",
    title: "Spotify Controls Stay on the Source PC",
    notes: [
      "Connect Spotify and Refresh Spotify Access now appear only on the Spotify source PC.",
      "Friends see a short status instead, such as Host needs to connect Spotify, and can still use shared Jam features.",
      "On the source PC, Preview as Friend shows the friend view. Friend Preview · Exit returns the source PC controls."
    ]
  },
  {
    version: "2026-11-23",
    title: "Sign-On and Sign-Off Alerts",
    notes: [
      "Echo plays short, quiet sounds when people join or leave. The built-in sounds rise for arrivals and fall for departures.",
      "You can turn off activity sounds for other rooms in Settings. Custom sounds still apply in your current room.",
      "The Windows desktop update can show a silent system notification when someone signs on or off while Echo is minimized."
    ]
  },
  {
    version: "2026-11-23",
    title: "Longer Dashboard Activity History",
    notes: [
      "The admin dashboard can show room join counts by user for 30 days, 90 days, a year, or all available history.",
      "Browse older days in the Activity Heatmap and select a user to see their joins. The dashboard uses existing saved session history."
    ]
  },
  {
    version: "2026-11-07",
    title: "The File Room",
    notes: [
      "Share files in Echo's private file room. Friends sign in with a download password; the owner can upload and manage the library.",
      "Uploads use resumable chunks with progress and pause controls. Downloads stream straight to disk, with no application file size cap.",
      "Requires server setup and deployment. No Windows installer update is needed."
    ]
  },
  {
    version: "2026-11-06",
    title: "Screen Sharing Recovery",
    notes: [
      "Windows app 0.6.40 improves recovery when NVIDIA screen-share encoding fails to start, including validation and recovery of cached graphics contexts.",
      "A share that captures frames but produces no encoded video now reports a startup warning. Encoder startup errors are retained for troubleshooting.",
      "Install the Windows desktop update to receive these native capture fixes."
    ]
  },
  {
    version: "2026-10-18",
    title: "Jam Playback Startup Fix",
    notes: [
      "Fixed a helper-playlist settings check that could keep the first Jam song from starting even when Echo's playlist was intact.",
      "This server update requires no Windows app update or additional Spotify permissions."
    ]
  },
  {
    version: "2026-10-18",
    title: "Jam Playback Setup",
    notes: [
      "Jam prepares the first song in a dedicated one-song Spotify playlist when starting playback from idle, then confirms it is playing before sending the next queued song.",
      "The Spotify host needs to reconnect once and allow playlist access. Jam shows a Reconnect Spotify prompt when that permission is missing; music already playing and its queue controls remain available.",
      "This server and viewer update requires no Windows app update."
    ]
  },
  {
    version: "2026-10-06",
    title: "Screen Sharing Disconnect Protection",
    notes: [
      "Disconnecting now stops screen sharing before leaving the room. Unexpected disconnects also cancel capture and pending starts.",
      "The server now checks for screen publishers left behind after their owner disconnects and removes them.",
      "Install Windows app 0.6.39 for capture to stop when its publishing connection ends, and for app exit to cancel capture and prevent queued shares from starting."
    ]
  },
  {
    version: "2026-10-05",
    title: "Screen Sharing Privacy",
    notes: [
      "End Sharing now waits for capture shutdown, cancels delayed starts, and reports failures so you can retry. Viewers immediately clear a departed stream.",
      "The accompanying Windows app update fixes a capture shutdown race that could leave a replaced share running. Install the desktop update to receive the native fix."
    ]
  },
  {
    version: "2026-09-24",
    title: "Jam Playback Startup",
    notes: [
      "Jam now waits for Spotify to start the first song before sending the next queued song, including Song Radio and playlists. If Spotify selects the song but leaves it paused, Echo tries Resume once.",
      "Spotify startup failures now appear in Jam. If playback cannot be confirmed, Echo preserves the queue instead of sending more songs."
    ]
  },
  {
    version: "2026-09-24",
    title: "Clearer Song Radio Controls",
    notes: [
      "Song menus now have a solid background so their options stay readable at any panel transparency setting.",
      "Song Radio replaces the standalone Open in Spotify button on saved songs. Playlist cards keep Choose songs, and song-title menus still offer Song Radio and Open in Spotify."
    ]
  },
  {
    version: "2026-09-23",
    title: "Song Radio & Queue Cleanup",
    notes: [
      "Click a song title anywhere in Jam to open Song Radio or Open in Spotify. Browse Spotify's generated radio playlist and add up to its first 250 songs, or select individual songs.",
      "The Queue tab now has Clear All to remove all waiting songs at once. Songs already handed to Spotify stay visible with an explanation, and current playback continues."
    ]
  },
  {
    version: "2026-09-07",
    title: "Voice Volume After Rejoining",
    notes: [
      "Voice volume and mute controls keep working when someone leaves and rejoins. Echo now removes their old audio playback connections, including boosted audio, so a previous connection cannot keep playing outside the current controls."
    ]
  },
  {
    version: "2026-09-06",
    title: "Better Screen Sharing & Update Notices",
    notes: [
      "Screen shares fit the available space as you resize Echo, including ultrawide streams, focused views, and fullscreen.",
      "Move stream tiles around the Stage to put your preferred stream in the larger spot or group friends together.",
      "People & Tools now shows the selected game or app below each streamer's name.",
      "Game audio and titles recover after a viewer reload. Hover over the top-right speaker for a compact volume slider; your own silent preview shows whether audio is shared.",
      "Planned server restarts show a notice and announce the restart once. Update notes appear after viewer updates too, and stay unread until you dismiss them."
    ]
  },
  {
    version: "v0.6.37",
    title: "Screen Audio Isolation",
    notes: [
      "Browser and selected app-window sharing keep their established safety behavior; normal Windows app-window audio remains available.",
      "Monitor and Battlefield 6 audio publish only after the Windows app identifies Echo's exact WebView2 process tree and confirms the exclusion capture started.",
      "Ordered native audio ownership prevents delayed starts, stops, reloads, or publish failures from replacing a newer capture or leaving stale audio behind."
    ]
  },
  {
    version: "v0.6.36",
    title: "Safer Sharing & Phone Controls",
    notes: [
      "Long Echo sessions renew quietly, and only a confirmed viewer update can trigger the reconnect banner.",
      "Browser sharing and the unverified monitor/Battlefield 6 system-audio routes fail closed to video-only, while selected Windows app audio remains available.",
      "Phones get a dedicated People & Tools bottom sheet and bounded fullscreen recovery while the desktop and ultrawide stage stay on their established path."
    ]
  },
  {
    version: "v0.6.35",
    title: "Safer Mobile Screens & Jam Recovery",
    notes: [
      "Android Firefox can recover a stalled shared-screen presentation without changing the desktop stage or ultrawide layout.",
      "The Spotify source can repair a stale Connect registration for the already-running Store app without requiring a manual source re-registration.",
      "Jam recovery stays single-flight and refuses to interrupt active Spotify playback or run on upstream and authentication failures."
    ]
  },
  {
    version: "v0.6.34",
    title: "Shared Jam Library & History",
    notes: [
      "Search Spotify tracks and playlists, save them to shared Echo Favorites, and filter the library by who added each item.",
      "Adding a playlist now expands it into the normal ordered song queue while preserving which playlist each song came from.",
      "Play History shows the last 30 days with timestamps, contributors, playlist details, and Spotify links while collapsing uninterrupted loop repeats."
    ]
  },
  {
    version: "v0.6.33",
    title: "Truthful Media Presence",
    notes: [
      "Echo now shows the microphone as on only after a real, live microphone track is published; failed starts return the button to off with an actionable message.",
      "Participant cards now show a clear Mic off or Muted badge and a subtle red outline based on the publisher's actual microphone state.",
      "Your own camera now receives the same prominent 16:9 participant card as everyone else's camera."
    ]
  },
  {
    version: "v0.6.31",
    title: "Jam Source Controls",
    notes: [
      "The Spotify source PC can allow or deny Jam takeover, mute its own Jam monitoring, and set a local volume without changing what listeners hear.",
      "Stop Music now pauses Spotify while keeping the Jam and queue ready to resume; End Jam still closes the session completely.",
      "Echo restores Spotify's previous Windows output when the Jam ends or takeover is turned off."
    ]
  },
  {
    version: "v0.6.28",
    title: "Stable Game Streaming",
    notes: [
      "Game capture returns to the stable 1080p30 cadence after live testing showed forced 60fps could crash or green-screen some publishers.",
      "The crisp 20 Mbps max / 8 Mbps minimum H264 game budget stays in place."
    ]
  },
  {
    version: "v0.6.27",
    title: "Game Streaming Rollback",
    notes: [
      "Game capture returns to the known-compatible 1080p60 profile from v0.6.25.",
      "The forced H264 minimum is back to 8 Mbps after v0.6.26 caused stream-start failures in live testing."
    ]
  },
  {
    version: "v0.6.26",
    title: "Mic-Safe Game Streaming",
    notes: [
      "Game capture keeps the 1080p60 / 20 Mbps ceiling for high-motion streams.",
      "The forced H264 minimum is reduced from 8 Mbps to 2.5 Mbps so mic audio has room on constrained uplinks."
    ]
  },
  {
    version: "v0.6.25",
    title: "Game 60fps Restored",
    notes: [
      "Game capture defaults back to 1080p60 so strong game publishers are not capped by the v0.6.24 quality experiment.",
      "The 20 Mbps max / 8 Mbps minimum H264 game budget remains in place."
    ]
  },
  {
    version: "v0.6.24",
    title: "Game Quality Mode",
    notes: [
      "Game capture keeps the crisp 20 Mbps max / 8 Mbps minimum H264 budget from v0.6.23.",
      "The Game profile now targets 1080p30 instead of 1080p60 to reduce encoder pressure in heavy foreground games while preserving image quality."
    ]
  },
  {
    version: "v0.6.23",
    title: "Sharper Game Streaming",
    notes: [
      "WGC game shares now publish as screen-share tracks while keeping the motion-friendly native source mode.",
      "Game capture now advertises a 20 Mbps max / 8 Mbps minimum H264 budget for high-motion 1080p60 streams.",
      "Native capture startup diagnostics now show the publish track source and screencast mode."
    ]
  },
  {
    version: "v0.6.22",
    title: "WGC-Only Game Capture",
    notes: [
      "The Game picker no longer exposes Desktop Duplication as a normal capture mode.",
      "If a stale Game capture request still asks for Desktop Duplication on a WGC-supported Windows build, Echo forces it back through WGC before native capture starts."
    ]
  },
  {
    version: "v0.6.21",
    title: "WGC Fallback Guard",
    notes: [
      "Game and window Auto capture on WGC-supported Windows no longer silently swaps to Desktop Duplication if WGC fails to start.",
      "Desktop Duplication remains available from the explicit Desktop capture mode for diagnostics."
    ]
  },
  {
    version: "v0.6.20",
    title: "WGC Auto Capture Restored",
    notes: [
      "Game and window Auto capture now tries WGC first again on supported Windows builds.",
      "Desktop Duplication stays available as the explicit Desktop mode and as the Auto fallback if WGC cannot start."
    ]
  },
  {
    version: "v0.6.19",
    title: "Game Stream Bitrate Ramp Fix",
    notes: [
      "Game streams now advertise the real game publish bitrate floor to WebRTC's H264 allocator instead of the old low fallback hint.",
      "The desktop client startup log includes the installed binary version, and Desktop Duplication sender stats no longer repeat stale frame-count blocks when publisher pacing pauses."
    ]
  },
  {
    version: "v0.6.18",
    title: "Screen Share Framerate Fix",
    notes: [
      "Native screen shares now force WebRTC's framerate-preserving mode even when the track is labeled as a screen share.",
      "This targets the DXGI Desktop Duplication path where monitor/game streams could capture normally but WebRTC would throttle the sender down to single-digit FPS under CPU/backpressure adaptation."
    ]
  },
  {
    version: "v0.6.17",
    title: "Game Capture Diagnostics",
    notes: [
      "Game sharing now defaults to Desktop Duplication with the game publish profile after live logs showed WGC collapsing at the sender on Crimson Desert.",
      "WGC remains available from the game capture mode control for diagnostics and A/B testing.",
      "Admin capture health now reports sender FPS, target bitrate, available outgoing bitrate, quality limitation, and encoder so live bitrate/FPS failures are visible immediately."
    ]
  },
  {
    version: "2026-05-04",
    title: "Screen Share Reliability Fixes (v0.6.12)",
    notes: [
      "Windows desktop clients now force Echo/WebView2 and common browser capture paths onto the high-performance GPU at startup. This targets the mixed-iGPU/NVIDIA setup where streams looked awful even though the PC had plenty of GPU headroom.",
      "Native window shares now keep static browser/app windows alive with heartbeat frames instead of dropping toward 0fps when the source stops repainting.",
      "If Echo is covering the shared window, or the source is minimized/hidden, the publisher gets a warning instead of silently sending a frozen or disappearing stream.",
      "The display placement warning now ignores tiny invisible maximized-window borders crossing onto the next monitor, while still catching real cross-display placement."
    ]
  },
  {
    version: "2026-04-13l",
    title: "Win10 Entire Screen Fix",
    notes: [
      "Windows 10 native Entire Screen sharing now auto-falls back to software H264 when no explicit encoder override is set. This fixes the blank `0fps` viewer tile on older Win10 full-screen publishers while keeping the native `DXGI Desktop Duplication` path.",
      "The fallback is scoped to the Win10 native capture path. Newer Windows builds and working hardware-backed paths keep their existing encoder behavior, while Win10 trades peak frame rate for a stream that is actually visible."
    ]
  },
  {
    version: "2026-04-13k",
    title: "Auto-Watch New Screen Shares",
    notes: [
      "New remote screen shares now auto-watch on first publish instead of waiting behind Start Watching by default. Explicit Stop Watching opt-outs still stick, but first-time viewers no longer miss the startup keyframes from software H264 screen senders.",
      "This aligns already-connected viewers with the existing late-join behavior so remote screen shares start the same way whether you were already in the room or joined after the share began."
    ]
  },
  {
    version: "2026-04-13j",
    title: "SDK Screen Tile Attach",
    notes: [
      "Remote screen tiles now prefer the SDK-managed `track.attach()` video path instead of hand-building a `MediaStream` for first attach. This specifically targets the case where a publisher is sending real RTP but already-connected viewers still get a blank `0fps` tile with a `live/muted` screen track.",
      "The change is scoped to remote screen video elements. Camera and audio flows keep their existing behavior while the Win10 DXGI watch path is hardened."
    ]
  },
  {
    version: "2026-04-13i",
    title: "H26x Screen-Share Encoder Path",
    notes: [
      "Native H26x screen-share publishing now bypasses the simulcast adapter path again. This restores the sender path that previously turned the Win10 DXGI publisher from zero-byte dead air into a real outgoing stream.",
      "The rollback decision from earlier live testing was based on a canary that was later clarified to have used the wrong machine direction, so the effective native publish fix is back in while the known-good cross-machine canary is being rechecked explicitly."
    ]
  },
  {
    version: "2026-04-13h",
    title: "Software H264 Screen-Share Fallback",
    notes: [
      "Native H264 screen-share publishers that fall back to software encoding no longer get forced through the simulcast adapter path. This targets the Win10 DXGI sender case that connected to the room but never emitted RTP.",
      "NVENC-backed H264 publishing stays on the existing encoder path so known-good hardware screen-share flows keep their current behavior while the Win10 fallback case is isolated."
    ]
  },
  {
    version: "2026-04-13g",
    title: "Publishing Stability Rollback",
    notes: [
      "A risky encoder-path experiment was rolled back after it regressed a previously working full-screen share path during live canary testing.",
      "This build is back on the safer publish baseline while Win10-specific native screen-share failures continue to be isolated without widening the blast radius."
    ]
  },
  {
    version: "2026-04-13d",
    title: "Local Build Update Guardrails",
    notes: [
      "Local prerelease desktop builds now stop advertising the public updater banner and stop auto-updating themselves over the top of an active test session.",
      "This keeps private DXGI/Win10 test clients coherent while the live public updater manifest still points at the official v0.6.10 release."
    ]
  },
  {
    version: "2026-04-13c",
    title: "Win10 DXGI Screen Share Signal",
    notes: [
      "Native Win10 DXGI full-screen sharing now publishes with actual screen-share semantics instead of the motion/game camera profile. This targets the subscribed-but-zero-RTP stall on older Windows publishers.",
      "The working WGC capture paths stay on their existing behavior. This change is scoped to the DXGI Desktop Duplication monitor/full-screen path."
    ]
  },
  {
    version: "2026-04-13b",
    title: "Screen Watch Sync",
    notes: [
      "Already-connected viewers now use the same screen-subscribe path as late joiners when they click Start Watching. Remote screen shares no longer rely on a separate opt-in branch that could leave a blank 0fps tile behind.",
      "This specifically hardens the viewer-side watch flow for native Win10 full-screen publishers whose DXGI Desktop Duplication stream is already live in the room."
    ]
  },
  {
    version: "2026-04-13",
    title: "Win10 Native Full-Screen Path",
    notes: [
      "Windows 10 full-screen shares stay on the native desktop-capture path again. The installed client no longer bounces Entire Screen through the browser/WebView picker.",
      "Win10 window capture still stays blocked on unsupported WGC builds, but monitor capture remains the intended native DXGI Desktop Duplication path."
    ]
  },
  {
    version: "2026-04-12b",
    title: "Post-Reboot Connect Hotfix (v0.6.10)",
    notes: [
      "Fixed the nasty desktop crash that could hit right after a reboot when you clicked Connect. The failure was inside the Windows WebView2 callback path, not the room or screen-share logic, and the app now hardens that callback layer instead of aborting the whole process.",
      "This release keeps the high-motion native game-share headroom from v0.6.9, but ships it on a safer desktop runtime after the reboot/connect crash was root-caused and patched."
    ]
  },
  {
    version: "2026-04-12",
    title: "High-Motion Native Game Shares (v0.6.9)",
    notes: [
      "Native game and app-window shares now use a dedicated high-motion publish profile instead of the conservative desktop limits. Heavy games have more bitrate and frame-rate headroom than ordinary desktop sharing.",
      "Test desktop builds are now hardened so prerelease clients do not auto-update over the top of the live installed app."
    ]
  },
  {
    version: "2026-04-11",
    title: "Reliable Screen Share Restarts (v0.6.8)",
    notes: [
      "Native screen sharing now shuts the previous capture task down cleanly before a new $screen publisher connects. Rapid stop/start no longer creates duplicate identities or reconnect churn.",
      "Watching remote screen shares is much more reliable after reconnects and reloads. Existing live shares attach correctly, Start Watching resolves the real $screen companion, and native stop listeners no longer stack across repeated restarts.",
      "The app no longer shows a false New Version Available banner on prerelease-style local builds, and Win10 machines now block unsupported native Windows capture choices instead of failing silently.",
      "Static native window shares keep their stream alive with heartbeat frames, and native publish pacing is aligned to the intended 30fps wire target.",
      "Native game shares no longer inherit desktop-share limits. High-motion window/game capture now uses a dedicated 60fps profile with a higher bitrate ceiling, so heavy games have more headroom than ordinary desktop sharing."
    ]
  },
  {
    version: "2026-04-09b",
    title: "Stability + Smart Defaults (v0.6.7)",
    notes: [
      "AMD/Intel users: capture rate now capped at 20fps to prevent the CPU crash Jeff experienced during a 54-minute 4-publisher stress test. Software encoding at 60+ fps was pinning the CPU at ~90%. 20fps is smooth for screen content and sustainable indefinitely.",
      "Capture health false-alarm fixes: 10-second grace period after starting a share (no more Red flash on startup), and the banner requires 2 consecutive Red cycles before firing (no more flapping alarms).",
      "Correct encoder detection: AMD/Intel machines now show 'OpenH264' on the capture health chip instead of incorrectly claiming NVENC. The admin can see at a glance who has hardware vs software encoding.",
      "GPU flicker recovery script: if Sam's display driver gets wedged again, there's now a PowerShell script at tools/gpu-flicker-recovery.ps1 that tries non-reboot recovery before falling back to 'reboot required'.",
      "Screen share opt-in fixed: other people's screen shares no longer auto-appear in your grid before you click 'Start Watching'. Also fixes the grid layout stacking horizontally instead of 2x2."
    ]
  },
  {
    version: "2026-04-09",
    title: "Actually works on AMD/Intel GPUs (v0.6.6)",
    notes: [
      "v0.6.5 was supposed to fix the AMD/Intel brick but it didn't actually work — the delay-load linker flag was emitted from the wrong build script (a library crate) and cargo silently ignored it. The shipped binary had nvcuda.dll as a normal import resolved at process startup, exactly like v0.6.4, and Jeff's machine still wouldn't launch.",
      "v0.6.6 puts the linker flag in the right place (the binary crate's build.rs). Verified via dumpbin that nvcuda.dll is now in the DELAY IMPORTS section instead of the normal IMPORTS section. AMD/Intel machines launch cleanly and fall back to OpenH264. NVIDIA users keep hardware NVENC/NVDEC unchanged.",
      "Sorry about the v0.6.5 false alarm. The lesson: always verify the shipped binary's actual imports with dumpbin before claiming a fix works."
    ]
  },
  {
    version: "2026-04-08c",
    title: "Works on AMD/Intel GPUs again (v0.6.5)",
    notes: [
      "Critical fix: v0.6.3 and v0.6.4 had a hard dependency on nvcuda.dll which only exists on machines with NVIDIA drivers. Friends with AMD or Intel GPUs (like Jeff) couldn't even launch the app — it would error with 'The code execution cannot proceed because nvcuda.dll was not found' before any code ran. v0.6.5 makes the NVIDIA hardware encoder a delay-loaded optional dependency: NVIDIA users still get hardware encode + decode automatically, AMD/Intel users fall back to software encoding cleanly without crashing.",
      "Same pattern OBS, Discord, and most production video apps use for optional GPU codec libraries.",
      "If you were stuck on v0.6.2 because of the brick on v0.6.3+, you can update normally now. If you manually downgraded to v0.6.2 to escape the brick, the auto-updater will offer v0.6.5 next time you launch."
    ]
  },
  {
    version: "2026-04-08b",
    title: "Fewer False Alarms (v0.6.4)",
    notes: [
      "The capture-health chip no longer flashes red when you share a specific window of static content (like a web page that isn't changing). Window capture is 'event-driven' — it only fires when the window actually repaints — so a still browser naturally produces only 1-5 frames per second, and the classifier was incorrectly interpreting that as degraded capture. Now the fps threshold only applies to entire-screen captures (which poll at full rate) so WGC window sharing stays green when things are fine.",
      "Other real problems (reinits, encoder fallback, shader errors, consecutive capture timeouts) still trigger the red banner correctly on window capture — only the 'low fps' false positive is removed.",
      "Known limitation (will fix in v0.6.5): when you share a specific window that isn't changing, viewers will see your mouse and scrolling at a lower frame rate. Switching back to 'entire screen' share gives smoother playback for mostly-static content, at the cost of more CPU. Heartbeat frame duplication for static window captures is planned for the next release."
    ]
  },
  {
    version: "2026-04-08",
    title: "Hardware Encoding for Everyone (v0.6.3)",
    notes: [
      "Hardware NVENC encoding in the installer — the biggest one. Every friend who installs via auto-updater now gets real NVIDIA NVENC hardware encoding instead of OpenH264 software fallback. OpenH264 was capped at ~9 fps which is why screen shares have been miserable up to now. Fixed at the CI level so it just works going forward.",
      "Hardware NVDEC decoding too — as a bonus, the new CI build also includes NVDEC, so hardware H.264 decoding of everyone else's streams is enabled.",
      "Capture pipeline health monitor — Sam now has an admin panel inside the client showing each participant's capture health as a colored chip (Green / Yellow / Red) with live fps, reinit count, consecutive-timeout count, encoder type, and capture mode. Yellow→Red transitions pop a top banner + alert chime. Lets us catch capture degradation before it becomes a visible problem.",
      "Admin login from inside the viewer — new 🛡 Admin button on the connect screen so Sam can become admin without opening a separate browser tab. Token persists across reloads. Panel toggles from the badge so it doesn't cover your share controls.",
      "Per-receiver stats — every client now reports what each receiver actually sees from each publisher (fps, packet loss, NACK, PLI, jitter, ICE candidate type). Lets us diagnose 'why does David see it differently than Decker' mysteries with real numbers instead of guessing.",
      "Win+P no longer kills your screen share — DXGI_ERROR_INVALID_CALL on display mode change was silently breaking the capture loop. Now treated the same as access-lost: drop the interface, reinit, keep going.",
      "Fewer false alarms on the health chip — target fps is now the real wire rate (30), not the hardcoded 60 placeholder.",
      "Encoder fallback automatically flagged — if libwebrtc ever falls back to OpenH264 at runtime, the chip turns Red immediately so we know before the quality disaster happens."
    ]
  },
  {
    version: "2026-04-07b",
    title: "No More Stuck Sessions",
    notes: [
      "Forced auto-reload — when the server is updated or a session-disrupting change happens, you'll see a red countdown banner and the app will refresh itself in 5 seconds. No more sitting in a dead room wondering why nobody's there.",
      "Sam can also push a manual reload to all connected clients from the admin dashboard, useful when SFU/network state goes weird without a full server restart."
    ]
  },
  {
    version: "2026-04-07",
    title: "Stream Stability + Image Quality (v0.6.2)",
    notes: [
      "Colors fixed — HDR displays no longer produce washed-out, lifted-black screen shares. If you have an HDR monitor and your colors looked grey before, this is the big one.",
      "Text is readable again — NVENC tuning switched to LOW_LATENCY with spatial/temporal adaptive quantization and a 1-second rate control buffer. Text, cursor, and fine detail stay sharp instead of turning into 'blob smearing.'",
      "Colorspace correctly tagged — H.264 bitstream now declares BT.709 so receiving clients apply the right color matrix. No more subtle green/red shifts.",
      "Proxy stability — full-duplex SFU proxy rewrite eliminates the 10-15 second reconnect cycles that plagued external viewers under real internet conditions. Validated with a 21-minute continuous share over WAN.",
      "No more zero-FPS drops — 2.5 Mbps minimum bitrate floor prevents the rate controller from collapsing the stream under packet loss. Stream stays visible and recovers on its own.",
      "Capture self-recovery — screen share no longer dies if the desktop capture briefly stalls under heavy load. The capture loop automatically reinitializes instead of quitting.",
      "Aspect ratio preserved — ultrawide displays (3440×1440 etc.) no longer stretched when shared.",
      "Grid layout fix — 3 screen shares now land in a 2x2 grid instead of stacking horizontally.",
      "Fullscreen + volume button layout — no more overlap on screen tiles.",
      "Screen share chime fix — the shared-screen companion no longer plays the enter/exit chime of the person who started the share.",
      "Known limitation: cursor not visible in entire-screen shares (landing in v0.6.3).",
      "Known limitation: stream quality can dip briefly when a slow receiver joins mid-stream (landing in v0.6.3)."
    ]
  },
  {
    version: "2026-04-05b",
    title: "Smart Capture + Quality Alerts",
    notes: [
      "OS-aware capture — auto-detects Windows version, uses WGC on Win11 24H2+, falls back to DXGI DD on older Windows",
      "Stream quality warning — dismissable banner when your game is impacting stream FPS, with 'Don't show again' option",
      "WGC throughput optimization — larger frame buffer + skip-to-latest reduces frame drops during heavy gaming",
      "Friends on Win10 can now screen share (monitor capture via DXGI DD fallback)"
    ]
  },
  {
    version: "2026-04-05",
    title: "WGC Capture + SFU Bandwidth Fix (v0.6.0)",
    notes: [
      "Windows Graphics Capture (WGC) — captures games at 50-60fps even while focused, replaces DXGI DD for game capture",
      "GPU shader pipeline — 4K capture downscaled to 1080p on GPU in under 1ms, no CPU bottleneck",
      "SFU bandwidth fix — stream now delivers full bitrate to all viewers (was throttled to 720kbps)",
      "NVENC encodes every frame — zero skipped frames at up to 20Mbps",
      "No more yellow capture border around shared games",
      "Battlefield 6 at 4K: 53fps capture, viewers see 60fps"
    ]
  },
  {
    version: "2026-04-04",
    title: "DXGI Desktop Duplication Capture",
    notes: [
      "DXGI Desktop Duplication — captures DWM compositor output, works with every game regardless of DX11/DX12/Vulkan, DLSS Frame Generation, HDR, anti-cheat",
      "Works on ALL GPUs (not just NVIDIA) — standard Windows API used by OBS, Discord, etc.",
      "Zero game performance impact — capture reads the compositor's front buffer, no hook DLL injected",
      "Auto-detects availability — falls back to DX11 hook capture when not available",
      "WASAPI per-process audio auto-starts when game capture begins"
    ]
  },
  {
    version: "2026-04-03b",
    title: "DX12 Game Capture + Picker Upgrade",
    notes: [
      "DX12 game capture now works — HDR 10-bit (R10G10B10A2) and other formats auto-converted via GPU shader blit",
      "Capture picker: much better window thumbnails (GPU-rendered apps like Chrome, Discord, VSCode now show previews)",
      "Capture picker: larger thumbnails, clean fallback icon for apps that can't be previewed, double-click to share",
      "Fixed green flash when game capture starts — dark poster overlay until first real frame",
      "3-second startup delay removed — game capture streams start immediately"
    ]
  },
  {
    version: "2026-04-03",
    title: "Game Capture Hook",
    notes: [
      "Full-FPS game capture via Present() hook DLL (DX11)",
      "Custom capture source picker with thumbnails",
      "Monitor capture support (share your entire screen)",
      "Adaptive FPS throttle based on GPU/CPU/network conditions",
      "Automatic fallback to standard capture when game hook is unavailable"
    ]
  },
  {
    version: "2026-04-02",
    title: "v0.5.0 — Native Screen Capture (Game Mode!)",
    notes: [
      "HUGE: Screen sharing now runs natively through Windows capture — completely bypasses browser limitations",
      "Full FPS while gaming — no more 5fps drops when your game has focus",
      "Hardware H264 encoding via NVENC — near-zero CPU cost on NVIDIA GPUs",
      "Custom window picker — select exactly which window to share",
      "Faster freeze recovery — keyframe requests now fire every 200ms instead of 500ms",
      "Fixed: Admin kick/mute buttons were missing (config detection fix)",
      "Fixed: SFU was throttling localhost subscribers to 93kbps (TWCC feedback stripped)"
    ]
  },
  {
    version: "2026-03-15",
    title: "Bug Fixes + Device Switching",
    notes: [
      "Fixed mic/camera switching while connected — no longer requires disconnect/reconnect",
      "Fixed stale device fallback — if saved mic/camera is unplugged, falls back to default instead of failing",
      "Output device dropdown now shows native Windows device names (switching is still a known WebView2 limitation)",
      "Fixed PG-13 Mode not syncing to late joiners — new users now query for room state on connect",
      "Fixed screenshots in bug reports — now embedded directly in GitHub issues"
    ]
  },
  {
    version: "2026-03-14",
    title: "Stream Stability Fix",
    notes: [
      "Fixed stream freezing caused by layer switching oscillation — quality changes no longer trigger instant re-downgrades",
      "AIMD bitrate control ramps gradually instead of instant snap-back (was causing encoder stalls)",
      "Keyframe requests throttled to 1 per 8 seconds per track (was flooding encoder on packet loss)",
      "Stall detection now requires 2+ consecutive 0fps ticks instead of 1 (layer switches naturally cause brief 0fps)",
      "Watchdog recovery tamed — no more subscription cycling storms"
    ]
  },
  {
    version: "2026-03-06",
    title: "Security & Screen Share Fixes",
    notes: [
      "Login rate limiting: Blocks brute-force password guessing (5 attempts per 15 min)",
      "Screen share overflow fixed: No more scrollbars when window is maximized",
      "Screen share stop fix: Browser 'sharing your screen' banner now disappears properly",
      "Path traversal protection on room names and file uploads",
      "Chat security: Blocks malicious external file URLs"
    ]
  },
  {
    version: "2026-03-02",
    title: "PG-13 Mode & Quality of Life",
    notes: [
      "PG-13 Mode: Toggle a room-wide content warning with glowing border + speech announcement",
      "Admin kick/mute buttons restored for server host",
      "Debug button moved to top bar for a cleaner sidebar"
    ]
  },
  {
    version: "2026-02-28",
    title: "Feedback, Chat & Mobile Improvements",
    notes: [
      "Feedback: Title field added, character limit raised to 5000, screenshot upload fixed",
      "Feedback dialog scrolls properly on small screens",
      "Chat: Per-user color coding with unique border stripes",
      "Soundboard: Emoji + name pills with search filter",
      "Screen share: Volume slider on hover over screen tiles",
      "Login page: Clean layout with Advanced toggle for URLs and devices",
      "Mobile: Camera flip button, better disconnect cleanup, 16:9 aspect ratio"
    ]
  },
  {
    version: "v0.4.1",
    title: "Stability & macOS",
    notes: [
      "macOS Apple Silicon support (DMG + auto-updater)",
      "Fix 'Update available' banner version mismatch",
      "Fix jam queue draining when searching for songs",
      "Chat image fullscreen lightbox",
      "Clipboard paste in feedback dialog",
      "12 bug fixes from your reports"
    ]
  },
  {
    version: "v0.4.0",
    title: "Modular Viewer & macOS",
    notes: [
      "Viewer split into focused JS modules for faster updates",
      "macOS Apple Silicon DMG in releases",
      "Camera desync fix, LiveKit stability improvements"
    ]
  },
  {
    version: "v0.3.1",
    title: "Admin Dashboard & Performance",
    notes: [
      "Admin Dashboard with live stats and session history",
      "AIMD bitrate control for adaptive quality",
      "Volume boost and per-participant audio controls",
      "Security: Links open on YOUR computer, not the server",
      "Chat: Videos and audio play inline",
      "Soundboard: See who played each sound",
      "Auto-notification when updates are available",
      "33 issues resolved"
    ]
  },
  {
    version: "v0.3.0",
    title: "Jam Session & Bug Reports",
    notes: [
      "Jam Session: Listen to Spotify together in real-time",
      "Now Playing banner shows current track",
      "Search, queue, and skip songs",
      "Bug report system with screenshots and stats"
    ]
  }
];

// Release notes have their own content identity, independent of the installer.
function getChangelogStamp(entry) {
  var content = JSON.stringify([entry.version, entry.title, entry.notes]);
  var hash = 2166136261;
  for (var i = 0; i < content.length; i++) {
    hash = Math.imul(hash ^ content.charCodeAt(i), 16777619);
  }
  return entry.version + ":" + (hash >>> 0).toString(16);
}
var CHANGELOG_LATEST = getChangelogStamp(ECHO_CHANGELOG[0]);

var _changelogSeenKey = "echo-changelog-seen";

(function initChangelog() {
  setTimeout(function() {
    var lastSeen = null;
    // Use echoGet if available (Tauri persistent storage), else localStorage
    if (typeof echoGet === "function") {
      lastSeen = echoGet(_changelogSeenKey);
    } else {
      lastSeen = localStorage.getItem(_changelogSeenKey);
    }

    if (lastSeen === CHANGELOG_LATEST) {
      return; // Already seen
    }

    // Show the latest entry as a popup
    var latest = ECHO_CHANGELOG[0];
    var displayedStamp = CHANGELOG_LATEST;
    showWhatsNew(latest.version, latest.title, latest.notes, function() {
      _markChangelogSeen(displayedStamp);
    });
  }, 2500);
})();

function _markChangelogSeen(stamp) {
  var seenStamp = stamp || CHANGELOG_LATEST;
  if (typeof echoSet === "function") {
    echoSet(_changelogSeenKey, seenStamp);
  } else {
    localStorage.setItem(_changelogSeenKey, seenStamp);
  }
  var badge = document.getElementById("updates-badge");
  if (badge && seenStamp === CHANGELOG_LATEST) badge.classList.add("hidden");
}

function showWhatsNew(version, title, notes, onDismiss) {
  if (document.querySelector(".whats-new-overlay")) return;
  var overlay = document.createElement("div");
  overlay.className = "whats-new-overlay";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "Updates: " + title);
  var dismissed = false;
  function dismiss() {
    if (dismissed) return;
    dismissed = true;
    if (onDismiss) onDismiss();
    overlay.classList.add("whats-new-closing");
    setTimeout(function() { overlay.remove(); }, 300);
  }

  var panel = document.createElement("div");
  panel.className = "whats-new-panel";

  var header = document.createElement("div");
  header.className = "whats-new-header";
  header.innerHTML = '<span class="whats-new-badge">NEW</span>' +
    '<h2>' + _escHtml(title || ("What's New — " + version)) + '</h2>';

  var list = document.createElement("ul");
  list.className = "whats-new-list";
  notes.forEach(function(note) {
    var li = document.createElement("li");
    li.textContent = note;
    list.appendChild(li);
  });

  var footer = document.createElement("div");
  footer.className = "whats-new-footer";
  var btn = document.createElement("button");
  btn.className = "whats-new-close";
  btn.textContent = "Got it";
  btn.addEventListener("click", dismiss);
  footer.appendChild(btn);

  panel.appendChild(header);
  panel.appendChild(list);
  panel.appendChild(footer);
  overlay.appendChild(panel);

  overlay.addEventListener("click", function(e) {
    if (e.target === overlay) {
      dismiss();
    }
  });

  document.body.appendChild(overlay);
}

// ── Browsable Updates Panel ──

function showUpdatesPanel() {
  // Remove existing if open
  var existing = document.querySelector(".updates-overlay");
  if (existing) { existing.remove(); return; }

  var overlay = document.createElement("div");
  overlay.className = "whats-new-overlay updates-overlay";

  var panel = document.createElement("div");
  panel.className = "whats-new-panel updates-panel";

  var header = document.createElement("div");
  header.className = "whats-new-header";
  header.innerHTML = '<h2>Update History</h2>';

  var closeBtn = document.createElement("button");
  closeBtn.className = "updates-close-x";
  closeBtn.textContent = "\u00d7";
  closeBtn.addEventListener("click", function() {
    overlay.classList.add("whats-new-closing");
    setTimeout(function() { overlay.remove(); }, 300);
  });
  header.appendChild(closeBtn);

  panel.appendChild(header);

  ECHO_CHANGELOG.forEach(function(entry, i) {
    var section = document.createElement("div");
    section.className = "updates-entry";
    if (i === 0) section.classList.add("updates-latest");

    var entryHeader = document.createElement("div");
    entryHeader.className = "updates-entry-header";
    var titleEl = document.createElement("h3");
    titleEl.textContent = entry.title || entry.version;
    var versionEl = document.createElement("span");
    versionEl.className = "updates-entry-version";
    versionEl.textContent = entry.version;
    entryHeader.appendChild(titleEl);
    entryHeader.appendChild(versionEl);
    section.appendChild(entryHeader);

    var list = document.createElement("ul");
    list.className = "whats-new-list";
    entry.notes.forEach(function(note) {
      var li = document.createElement("li");
      li.textContent = note;
      list.appendChild(li);
    });
    section.appendChild(list);
    panel.appendChild(section);
  });

  overlay.appendChild(panel);

  overlay.addEventListener("click", function(e) {
    if (e.target === overlay) {
      overlay.classList.add("whats-new-closing");
      setTimeout(function() { overlay.remove(); }, 300);
    }
  });

  // Mark as seen
  _markChangelogSeen();
  // Clear badge
  var badge = document.getElementById("updates-badge");
  if (badge) badge.classList.add("hidden");

  document.body.appendChild(overlay);
}

function _escHtml(s) {
  var d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
}

// ── Button wiring ──
var openUpdatesBtn = document.getElementById("open-updates");
if (openUpdatesBtn) {
  openUpdatesBtn.addEventListener("click", showUpdatesPanel);

  // Show badge dot if there are unseen updates
  setTimeout(function() {
    var lastSeen = null;
    if (typeof echoGet === "function") {
      lastSeen = echoGet(_changelogSeenKey);
    } else {
      lastSeen = localStorage.getItem(_changelogSeenKey);
    }
    if (lastSeen !== CHANGELOG_LATEST) {
      // Add a small notification dot
      var badge = document.createElement("span");
      badge.id = "updates-badge";
      badge.className = "updates-badge";
      openUpdatesBtn.style.position = "relative";
      openUpdatesBtn.appendChild(badge);
    }
  }, 500);
}
