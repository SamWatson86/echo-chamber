/* =========================================================
   CONNECT — Room connection, disconnect, switching, and lifecycle
   ========================================================= */

function hookPublication(publication, participant, expectedRoom) {
  if (!publication || !participant) return;
  var publicationRoom = expectedRoom || room;
  if (!isCurrentRoomParticipantGeneration(participant.identity, participant, publicationRoom)) {
    debugLog("[room-generation] ignored stale publication hook for " + participant.identity);
    return;
  }
  // $screen companions publish as Camera for SFU optimization — patch to ScreenShare
  patchScreenCompanionSource(publication, publication?.track, participant);
  updatePublisherMicrophoneState(publication, participant, true);
  if (!publication._echoHooked) {
    publication._echoHooked = true;
    if (publication.setSubscribed && !isUnwatchedScreenShare(publication, participant)) {
      publication.setSubscribed(true);
    }
    const LK = getLiveKitClient();
    const subscribedEvt = LK?.TrackEvent?.Subscribed || "subscribed";
    const unsubscribedEvt = LK?.TrackEvent?.Unsubscribed || "unsubscribed";
    if (publication.on) {
      publication.on(subscribedEvt, (track) => {
        if (!isCurrentRoomParticipantGeneration(participant.identity, participant, publicationRoom)) return;
        if (track) handleTrackSubscribed(track, publication, participant);
      });
      publication.on(unsubscribedEvt, (track) => {
        if (!isCurrentRoomParticipantGeneration(participant.identity, participant, publicationRoom)) return;
        if (track) handleTrackUnsubscribed(track, publication, participant);
      });
    }
  }
  // Always try to handle existing tracks, even if recently handled (for late joins)
  if (publication.track && publication.isSubscribed &&
      !isUnwatchedScreenShare(publication, participant)) {
    const trackSid = getTrackSid(publication, publication.track, `${participant.identity}-${publication.source || publication.kind}`);
    const LK = getLiveKitClient();
    const source = publication.source || publication.track?.source;
    // Check if track is actually being displayed
    let isDisplayed = false;
    if (source === LK?.Track?.Source?.ScreenShare) {
      isDisplayed = trackSid && screenTileBySid.has(trackSid);
    } else if (source === LK?.Track?.Source?.Camera) {
      isDisplayed = trackSid && cameraVideoBySid.has(trackSid);
    } else if (publication.track.kind === "audio") {
      isDisplayed = trackSid && audioElBySid.has(trackSid);
    }
    // Only handle if not already displayed
    if (!isDisplayed) {
      handleTrackSubscribed(publication.track, publication, participant);
    }
  }
  const src = publication.source || publication.track?.source || publication.kind;
  debugLog(`pub hook ${participant.identity} src=${src} subscribed=${publication.isSubscribed ?? "?"} hasTrack=${!!publication.track}`);
}

function markResubscribeIntent(trackSid) {
  if (!trackSid) return;
  const now = performance.now();
  screenResubscribeIntent.set(trackSid, now);
  setTimeout(() => {
    const ts = screenResubscribeIntent.get(trackSid);
    if (ts && performance.now() - ts > 5000) {
      screenResubscribeIntent.delete(trackSid);
    }
  }, 6000);
}

async function startRoomAudioWithRecovery(roomRef) {
  if (!roomRef || typeof roomRef.startAudio !== "function") return true;
  try {
    await roomRef.startAudio();
    if (phoneAudioPlaybackRecovery && isPhoneSessionStabilityEnabled()) {
      phoneAudioPlaybackRecovery.handlePlaybackStatus(
        roomRef,
        roomRef.canPlaybackAudio !== false
      );
    }
    return roomRef.canPlaybackAudio !== false;
  } catch (error) {
    if (phoneAudioPlaybackRecovery && isPhoneSessionStabilityEnabled()) {
      phoneAudioPlaybackRecovery.noteStartAudioFailure(roomRef, error);
    }
    debugLog("[audio-recovery] startAudio failed: " + (error?.message || error));
    return false;
  }
}

function unlockAudio() {
  if (audioUnlocked) return;
  audioUnlocked = true;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    gain.gain.value = 0;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.02);
    ctx.resume?.().catch(() => {});
    setTimeout(() => {
      ctx.close?.().catch(() => {});
    }, 800);
  } catch {}
}


document.addEventListener(
  "pointerdown",
  () => {
    unlockAudio();
  },
  { once: true }
);

let switchingRoom = false;
let connectSequence = 0;

var androidFirefoxRoomDisconnectRecovery = null;
var androidFirefoxRoomDisconnectRecoveryEnabled = typeof isAndroidFirefoxBrowser === "function" &&
  isAndroidFirefoxBrowser(navigator, window.__ECHO_NATIVE__ === true);
if (androidFirefoxRoomDisconnectRecoveryEnabled &&
    window.EchoRoomSwitchState?.createAndroidFirefoxRoomDisconnectRecovery) {
  androidFirefoxRoomDisconnectRecovery =
    window.EchoRoomSwitchState.createAndroidFirefoxRoomDisconnectRecovery({
      navigatorObject: navigator,
      isNativeShell: window.__ECHO_NATIVE__ === true,
      isTargetBrowser: isAndroidFirefoxBrowser,
      getCurrentRoom: function() { return room; },
      isSwitching: function() { return switchingRoom || _isRoomSwitch; },
      isHidden: function() { return document.hidden === true; },
      isOnline: function() { return navigator.onLine !== false; },
      schedule: setTimeout,
      cancelSchedule: clearTimeout,
      onAttempt: function(state) {
        debugLog("[android-firefox-room-recovery] reconnect attempt " +
          state.attempt + "/" + state.maxAttempts);
      },
      onAttemptFailed: function(state) {
        debugLog("[android-firefox-room-recovery] reconnect attempt " +
          state.attempt + " failed: " + (state.error?.message || state.error));
      },
      onExhausted: function(state) {
        debugLog("[android-firefox-room-recovery] exhausted after " + state.attempts + " attempts");
      },
      onStalledReconnect: function(state) {
        debugLog("[android-firefox-room-recovery] SDK reconnect still stalled after " +
          state.timeoutMs + "ms; starting fresh Room recovery");
        setStatus("Refreshing stalled Android Firefox session...", true);
      },
      onConnectedMediaStall: function(state) {
        debugLog("[android-firefox-room-recovery] connected media remained stalled; " +
          "forcing relay Room sid=" + (state.trackSid || "unknown"));
        if (typeof reportWatchDebug === "function") {
          reportWatchDebug("android-firefox connected-media-stall action=relay-room sid=" +
            (state.trackSid || "unknown"));
        }
        setStatus("Refreshing Android Firefox media over relay...", true);
      },
    });

  document.addEventListener("visibilitychange", function() {
    if (document.hidden !== true) androidFirefoxRoomDisconnectRecovery?.resume();
  });
  window.addEventListener("online", function() {
    androidFirefoxRoomDisconnectRecovery?.resume();
  });
}

function requestAndroidFirefoxConnectedMediaRelayRecovery(detail) {
  if (!androidFirefoxRoomDisconnectRecoveryEnabled || !room) return false;
  var recover = room._echoAndroidFirefoxConnectedMediaRelayRecovery;
  if (typeof recover !== "function") return false;
  return recover(detail || {}) === true;
}

function recordActiveRoomDiagnostic(candidateRoom, recorder) {
  if (!candidateRoom ||
      candidateRoom !== room ||
      candidateRoom._echoDiagnosticsCommitted !== true ||
      candidateRoom._echoExpectedDisconnect ||
      typeof recorder !== "function") {
    return false;
  }
  recorder();
  return true;
}

var _lastRoomSwitchTime = 0;
async function switchRoom(roomId) {
  if (!room) return;
  if (roomId === currentRoomName) return;

  var now = Date.now();
  var fromRoom = currentRoomName;

  if (roomSwitchState && roomSwitchState.requestSwitch) {
    var decision = roomSwitchState.requestSwitch(roomId, now);
    if (!decision.ok) {
      if (decision.reason === "in-flight") {
        debugLog(`Switch to ${roomId} ignored — already switching`);
      } else if (decision.reason === "cooldown") {
        debugLog(`Switch to ${roomId} ignored — cooldown`);
      }
      return;
    }
    fromRoom = decision.fromRoom || currentRoomName;
    currentRoomName = roomSwitchState.snapshot().activeRoomName;
  } else {
    if (switchingRoom) {
      debugLog(`Switch to ${roomId} ignored — already switching`);
      return;
    }
    // Cooldown: prevent rapid switching (500ms minimum — safe with pre-warmed connections)
    if (now - _lastRoomSwitchTime < 500) {
      debugLog(`Switch to ${roomId} ignored — cooldown`);
      return;
    }
    _lastRoomSwitchTime = now;
    currentRoomName = roomId;
  }

  if (androidFirefoxRoomDisconnectRecoveryEnabled) {
    androidFirefoxRoomDisconnectRecovery?.cancel(room);
    connectSequence += 1;
  }
  switchingRoom = true;
  _isRoomSwitch = true;
  // Freeze local publish intent until the new room is connected. This keeps a
  // click or keyboard shortcut during the async handoff from being silently
  // overwritten by the pre-switch microphone snapshot.
  setPublishButtonsEnabled(false);
  await waitForMicToggleSettled();
  // Remember mic state before switch so we can restore it
  var wasMicEnabled = desiredMicEnabledForRoomSwitch();
  debugLog(`Switching from ${fromRoom} to ${roomId} (mic was ${wasMicEnabled ? "on" : "off"})`);

  try {
    const controlUrl = controlUrlInput.value.trim();
    const sfuUrl = sfuUrlInput.value.trim();
    const name = nameInput.value.trim() || "Viewer";
    const identity = buildIdentity(name);
    if (identityInput) {
      identityInput.value = identity;
    }
    await connectToRoom({ controlUrl, sfuUrl, roomId, identity, name, reuseAdmin: true });
    if (roomSwitchState && roomSwitchState.markConnected) {
      roomSwitchState.markConnected(roomId);
      currentRoomName = roomSwitchState.snapshot().activeRoomName;
    }
  } catch (err) {
    if (roomSwitchState && roomSwitchState.markFailed) {
      roomSwitchState.markFailed();
      currentRoomName = roomSwitchState.snapshot().activeRoomName;
    }
    _isRoomSwitch = false;
    throw err;
  } finally {
    switchingRoom = false;
    setPublishButtonsEnabled(!!room);
  }
}

function setPublishButtonsEnabled(enabled) {
  micBtn.disabled = !enabled;
  camBtn.disabled = !enabled;
  screenBtn.disabled = !enabled;
  var dockOutput = document.getElementById("dock-output");
  var dockLeave = document.getElementById("dock-leave");
  if (dockOutput) {
    dockOutput.disabled = !enabled;
    if (!enabled) dockOutput.setAttribute("aria-expanded", "false");
  }
  if (dockLeave) dockLeave.disabled = !enabled;
  if (flipCamBtn) {
    flipCamBtn.disabled = !enabled;
    // Show flip button only on mobile devices
    flipCamBtn.classList.toggle("hidden", !_isMobileDevice);
  }
  participantCards.forEach((cardRef) => {
    if (!cardRef?.isLocal || !cardRef.controls) return;
    cardRef.controls.querySelectorAll("button").forEach((button) => {
      button.disabled = !enabled;
    });
  });
  // Device selects stay enabled so users can choose devices before connecting
}

function renderPublishButtons() {
  micBtn.textContent = micEnabled ? "Disable Mic" : "Enable Mic";
  camBtn.textContent = camEnabled ? "Disable Camera" : "Enable Camera";
  screenBtn.textContent = window._echoNativeShareNeedsRestart ? "Restart Share" : (screenEnabled ? "Stop Sharing" : "Share Screen");
  micBtn.title = micEnabled ? "Disable microphone" : "Enable microphone";
  camBtn.title = camEnabled ? "Disable camera" : "Enable camera";
  screenBtn.title = window._echoNativeShareNeedsRestart
    ? "Select the shared game again to restore its title and audio"
    : (screenEnabled ? "Stop sharing screen" : "Share screen");
  micBtn.setAttribute("aria-pressed", micEnabled ? "true" : "false");
  camBtn.setAttribute("aria-pressed", camEnabled ? "true" : "false");
  screenBtn.setAttribute("aria-pressed", screenEnabled ? "true" : "false");
  micBtn.classList.toggle("is-on", micEnabled);
  camBtn.classList.toggle("is-on", camEnabled);
  screenBtn.classList.toggle("is-on", screenEnabled);
}

function updatePublisherMicrophoneState(publication, participant, published) {
  if (!publication || !participant) return false;
  const LK = getLiveKitClient();
  const source = publication.source || publication.track?.source;
  const kind = publication.kind || publication.track?.kind;
  if (source !== LK?.Track?.Source?.Microphone || kind !== LK?.Track?.Kind?.Audio) return false;

  const state = participantState.get(participant.identity);
  if (!state) return true;
  state.micPublished = !!published;
  state.micPublisherMuted = !published || !!publication.isMuted;
  state.micMuted = !published || !!publication.isMuted;
  updateActiveSpeakerUi();
  return true;
}

function reconcileLocalPublishIndicators(reason) {
  if (room?.localParticipant) syncScreenAudioVolumeControl(room.localParticipant.identity);
  if (!publishStateReconcile || !room || !room.localParticipant) return;
  // Skip reconciliation while a toggle is in progress — the toggle sets
  // micEnabled/camEnabled from authoritative state when each toggle finishes.
  if (_camToggling || _micToggling) return;
  // Use the SDK's authoritative isCameraEnabled / isScreenShareEnabled
  // instead of checking !!pub.track. Publication objects retain muted/ended
  // tracks after setCameraEnabled(false), giving false positives.
  const cameraPublished = !!room.localParticipant.isCameraEnabled;
  const microphonePublished = _isMicrophoneActuallyEnabled();
  const LK = getLiveKitClient();
  const pubs = getParticipantPublications(room.localParticipant);
  const screenPublished = window._echoNativeCaptureActive || pubs.some((pub) =>
    pub &&
    pub.source === LK?.Track?.Source?.ScreenShare &&
    pub.kind === LK?.Track?.Kind?.Video &&
    !!pub.track &&
    pub.track.mediaStreamTrack?.readyState !== "ended"
  );

  const out = publishStateReconcile(
    { micEnabled, camEnabled, screenEnabled },
    { microphonePublished, cameraPublished, screenPublished }
  );

  if (out.anyDrift) {
    micEnabled = out.next.micEnabled;
    if (out.drift.microphone) syncDesiredMicToActual(micEnabled);
    camEnabled = out.next.camEnabled;
    screenEnabled = out.next.screenEnabled;
    if (!micEnabled) disableNoiseCancellation();
    renderPublishButtons();
    updateActiveSpeakerUi();
    debugLog(`[publish-reconcile] ${reason || "unknown"} mic=${micEnabled} camera=${camEnabled} screen=${screenEnabled}`);
  }
}

async function connectToRoom({
  controlUrl,
  sfuUrl,
  roomId,
  identity,
  name,
  reuseAdmin,
  preserveMicIntent,
  androidFirefoxRecoverySourceRoom,
  androidFirefoxPreservedMicEnabled,
  androidFirefoxForceRelay,
}) {
  const controlledAndroidFirefoxReplacement = androidFirefoxRoomDisconnectRecoveryEnabled &&
    !!androidFirefoxRecoverySourceRoom &&
    androidFirefoxRecoverySourceRoom === room;
  const forceAndroidFirefoxRelay = controlledAndroidFirefoxReplacement &&
    androidFirefoxForceRelay === true;
  // A newly connected LiveKit participant has no publications yet. Preserve
  // the user's pre-switch intent separately so authoritative reconciliation
  // can report the new room truth without cancelling mic restoration.
  const micWasEnabledBeforeConnect = controlledAndroidFirefoxReplacement &&
    typeof androidFirefoxPreservedMicEnabled === "boolean"
    ? androidFirefoxPreservedMicEnabled
    : desiredMicEnabledForRoomSwitch() === true;
  const postConnectMicBehavior = window.EchoRoomSwitchState?.resolvePostConnectMicrophoneBehavior
    ? window.EchoRoomSwitchState.resolvePostConnectMicrophoneBehavior({
        reuseAdmin: reuseAdmin === true,
        preserveMicIntent: preserveMicIntent === true,
        micWasEnabled: micWasEnabledBeforeConnect,
      })
    : {
        restoreMic: reuseAdmin === true && micWasEnabledBeforeConnect,
        preserveMutedMic: reuseAdmin === true &&
          preserveMicIntent === true &&
          !micWasEnabledBeforeConnect,
      };
  const restoreMicAfterConnect = postConnectMicBehavior.restoreMic;
  const preserveDisabledMicAfterConnect = postConnectMicBehavior.preserveMutedMic;
  var controlledReplacementSequence = null;
  if (controlledAndroidFirefoxReplacement) {
    // Stop LiveKit's stale same-identity resume loop before opening a fresh
    // Room. The marker suppresses teardown events from mutating current UI or
    // cancelling the serialized recovery controller.
    controlledReplacementSequence = ++connectSequence;
    var disconnectRecoverySource = window.EchoRoomSwitchState?.disconnectAndroidFirefoxRecoverySource;
    if (typeof disconnectRecoverySource !== "function") {
      throw new Error("Android Firefox recovery teardown helper is unavailable");
    }
    await disconnectRecoverySource(androidFirefoxRecoverySourceRoom);
    if (androidFirefoxRecoverySourceRoom._echoRecoveryDisconnectTimedOut === true) {
      debugLog("[android-firefox-room-recovery] source Room teardown exceeded 1500ms; continuing fresh handoff");
    }
    if (controlledReplacementSequence !== connectSequence ||
        androidFirefoxRecoverySourceRoom !== room ||
        switchingRoom ||
        _isRoomSwitch) {
      return;
    }
  }
  if (!controlUrl || !sfuUrl) {
    setStatus("Enter control URL and SFU URL.", true);
    return;
  }
  if (!reuseAdmin) {
    const password = passwordInput.value;
    if (!password) {
      setStatus("Enter admin password.", true);
      return;
    }
    adminToken = await fetchAdminToken(controlUrl, password);
  }

  // Admin mode: only on the server machine (localhost)
  try {
    var cUrl = new URL(controlUrl);
    if (cUrl.hostname === "127.0.0.1" || cUrl.hostname === "localhost") {
      window.__ECHO_ADMIN__ = true;
    }
  } catch {}

  setStatus("Requesting token...");
  const seq = controlledReplacementSequence == null
    ? ++connectSequence
    : controlledReplacementSequence;
  if (!reuseAdmin) {
    // First connect: ensure room exists (not needed for subsequent switches of fixed rooms)
    await ensureRoomExists(controlUrl, adminToken, roomId);
  }
  // Fetch token (cached on room switch, live on first connect)
  const accessToken = reuseAdmin
    ? await getCachedOrFetchToken(controlUrl, adminToken, roomId, identity, name)
    : await fetchRoomToken(controlUrl, adminToken, roomId, identity, name);
  if (seq !== connectSequence) return;

  // Save reference to old room so we can disconnect AFTER new room connects
  const oldRoom = room;
  const hadOldRoom = !!oldRoom;

  setStatus("Connecting to SFU...");

  // ── SDP munging: Force high bandwidth to prevent BWE starvation ──
  // Chrome BWE starts at ~300kbps and probes up. If the SFU answer caps bandwidth
  // (b=AS or b=TIAS), Chrome never probes higher. We munge BOTH local and remote
  // descriptions to set 8Mbps bandwidth and add x-google bitrate hints.
  var _skipAndroidFirefoxRtcOverrides = typeof isAndroidFirefoxBrowser === "function" &&
    isAndroidFirefoxBrowser(navigator, window.__ECHO_NATIVE__ === true);
  if (!_skipAndroidFirefoxRtcOverrides && !window._sdpMungingInstalled) {
    window._sdpMungingInstalled = true;

    function _mungeSDPBandwidth(sdp) {
      const lines = sdp.split("\r\n");
      const result = [];
      let inVideo = false;
      let addedBW = false;
      for (const line of lines) {
        if (line.startsWith("m=video")) { inVideo = true; addedBW = false; }
        else if (line.startsWith("m=")) { inVideo = false; }
        // Remove existing bandwidth lines in video section
        if (inVideo && (line.startsWith("b=AS:") || line.startsWith("b=TIAS:"))) continue;
        result.push(line);
        // Add our bandwidth right after c= line in video section
        if (inVideo && line.startsWith("c=") && !addedBW) {
          result.push("b=AS:25000");
          result.push("b=TIAS:25000000");
          addedBW = true;
        }
      }
      return result.join("\r\n");
    }

    // Profile + level upgrade — only for local/offer SDPs (publisher side).
    // Changing profiles in remote (SFU answer) SDPs breaks negotiation.
    function _upgradeH264Profile(sdp) {
      // Constrained Baseline (42e0) routes to OpenH264 (software, ~25fps max for 1080p).
      // High profile (6400) routes to hardware encoder (NVENC/QSV/AMF, 60fps easy).
      // Level 5.1 (0x33) supports up to 4096x2304@60fps — needed for 4K simulcast HIGH layer.
      sdp = sdp.replace(/profile-level-id=([0-9a-fA-F]{4})([0-9a-fA-F]{2})/g, function(match, profile, level) {
        var newProfile = profile;
        var newLevel = level;
        // Upgrade Constrained Baseline (42e0/42c0) or Baseline (4200) to High (6400)
        var profileLower = profile.toLowerCase();
        if (profileLower === "42e0" || profileLower === "42c0" || profileLower === "4200" || profileLower === "4d00") {
          newProfile = "6400";
          debugLog("[SDP] H264 profile " + profile + " -> 6400 (High, for hardware encoder)");
        }
        // Upgrade level to 5.1 for 4K@60fps simulcast
        var lvl = parseInt(level, 16);
        if (lvl < 0x33) {
          newLevel = "33";
          debugLog("[SDP] H264 level " + level + " -> 33 (5.1 for 4K@60fps)");
        }
        return "profile-level-id=" + newProfile + newLevel;
      });
      return sdp;
    }

    // Level-only upgrade for remote SDPs — don't change profiles in SFU answers
    function _upgradeLevelOnly(sdp) {
      sdp = sdp.replace(/profile-level-id=([0-9a-fA-F]{4})([0-9a-fA-F]{2})/g, function(match, profile, level) {
        var lvl = parseInt(level, 16);
        if (lvl < 0x33) {
          debugLog("[SDP] H264 level " + level + " -> 33 (5.1 for 4K@60fps)");
          return "profile-level-id=" + profile + "33";
        }
        return match;
      });
      return sdp;
    }

    function _addCodecBitrateHints(sdp) {

      // ── H264 fmtp bitrate hints ──
      const h264Matches = sdp.matchAll(/a=rtpmap:(\d+) H264\/90000/g);
      for (const m of h264Matches) {
        const pt = m[1];
        const re = new RegExp(`(a=fmtp:${pt} [^\\r\\n]*)`, "g");
        if (re.test(sdp)) {
          sdp = sdp.replace(new RegExp(`(a=fmtp:${pt} [^\\r\\n]*)`, "g"),
            "$1;x-google-start-bitrate=10000;x-google-min-bitrate=5000;x-google-max-bitrate=25000;max-fr=60");
        }
      }

      // ── VP8/VP9 x-google bitrate hints ──
      // These help Chrome's BWE ramp up faster for VP8/VP9 screen share
      for (const codec of ["VP8", "VP9"]) {
        const vpMatches = sdp.matchAll(new RegExp("a=rtpmap:(\\d+) " + codec + "/90000", "g"));
        for (const vm of vpMatches) {
          const pt = vm[1];
          // Check if fmtp line exists for this payload type
          const fmtpRe = new RegExp("(a=fmtp:" + pt + " [^\\r\\n]*)", "g");
          if (fmtpRe.test(sdp)) {
            // Append x-google hints if not already present
            if (sdp.indexOf("a=fmtp:" + pt + " ") >= 0 && sdp.indexOf("x-google-start-bitrate") === -1) {
              sdp = sdp.replace(new RegExp("(a=fmtp:" + pt + " [^\\r\\n]*)", "g"),
                "$1;x-google-start-bitrate=10000;x-google-min-bitrate=5000;x-google-max-bitrate=25000");
            }
          }
        }
      }
      return sdp;
    }

    // Hook createOffer to catch SDP before LiveKit passes it anywhere
    const _origCreateOffer = RTCPeerConnection.prototype.createOffer;
    RTCPeerConnection.prototype.createOffer = async function(...args) {
      const offer = await _origCreateOffer.apply(this, args);
      if (offer && offer.sdp) {
        // Offers: upgrade profile + level + bitrate hints (publisher side)
        offer.sdp = _upgradeH264Profile(_addCodecBitrateHints(_mungeSDPBandwidth(offer.sdp)));
        debugLog("[SDP] OFFER munged: profile=High lvl=5.1 + b=AS:25000 + codec hints");
      }
      return offer;
    };

    const _origSLD = RTCPeerConnection.prototype.setLocalDescription;
    RTCPeerConnection.prototype.setLocalDescription = function(desc, ...args) {
      if (desc && desc.sdp) {
        // Local descriptions (our offers/answers): upgrade profile + level
        desc = { type: desc.type, sdp: _upgradeH264Profile(_addCodecBitrateHints(_mungeSDPBandwidth(desc.sdp))) };
        debugLog("[SDP] LOCAL munged (profile+level+bw)");
      } else if (!desc) {
        debugLog("[SDP] WARNING: implicit setLocalDescription (no SDP to munge)");
      }
      return _origSLD.apply(this, [desc, ...args]);
    };

    const _origSRD = RTCPeerConnection.prototype.setRemoteDescription;
    RTCPeerConnection.prototype.setRemoteDescription = function(desc, ...args) {
      if (desc && desc.sdp) {
        // Remote descriptions (SFU answers): level upgrade + bandwidth only.
        // Do NOT change profiles — SFU negotiated a specific profile, changing it breaks encoding.
        desc = { type: desc.type, sdp: _upgradeLevelOnly(_addCodecBitrateHints(_mungeSDPBandwidth(desc.sdp))) };
        debugLog("[SDP] REMOTE munged: level+bw (profile preserved)");
      }
      return _origSRD.apply(this, [desc, ...args]);
    };

    // Override addTransceiver to enforce per-layer encoding params — SCREEN SHARE ONLY.
    // LiveKit SDK defaults screen share to 15fps (h1080fps15 preset).
    // With simulcast, there are 3 encodings (rids: q=LOW, h=MEDIUM, f=HIGH).
    // We force 60fps on HIGH+MEDIUM, allow 30fps on LOW, and set per-layer bitrate floors.
    const _origAddTransceiver = RTCPeerConnection.prototype.addTransceiver;
    RTCPeerConnection.prototype.addTransceiver = function(trackOrKind, init, ...args) {
      // Detect if this is a screen share track
      var isScreenTrack = false;
      try {
        if (trackOrKind && typeof trackOrKind === "object" && trackOrKind.kind === "video") {
          var ssMst = _screenShareVideoTrack?.mediaStreamTrack;
          if (ssMst && trackOrKind === ssMst) isScreenTrack = true;
          if (!isScreenTrack && trackOrKind.contentHint === "motion" && _screenShareVideoTrack) isScreenTrack = true;
        }
      } catch (_) {}
      if (isScreenTrack && init && init.sendEncodings && !performanceMode) {
        for (const enc of init.sendEncodings) {
          var isLow = enc.rid === "q" || (enc.scaleResolutionDownBy && enc.scaleResolutionDownBy >= 2.5);
          if (isLow) {
            // LOW layer (720p@30): allow 30fps, floor at 1.5 Mbps
            if (typeof enc.maxFramerate === "number" && enc.maxFramerate < 30) {
              debugLog("[TRANSCEIVER] Screen LOW: maxFramerate " + enc.maxFramerate + " -> 30");
              enc.maxFramerate = 30;
            }
            if (typeof enc.maxBitrate === "number" && enc.maxBitrate < 1000000) {
              enc.maxBitrate = 1500000;
            }
          } else {
            // HIGH or MEDIUM layer: force 60fps
            if (typeof enc.maxFramerate === "number" && enc.maxFramerate < 60) {
              debugLog("[TRANSCEIVER] Screen " + (enc.rid || "?") + ": maxFramerate " + enc.maxFramerate + " -> 60");
              enc.maxFramerate = 60;
            }
            // Bitrate floor: 5 Mbps for MEDIUM, 15 Mbps for HIGH
            var isMedium = enc.rid === "h" || (enc.scaleResolutionDownBy && enc.scaleResolutionDownBy >= 1.5);
            var bitrateFloor = isMedium ? 5000000 : 15000000;
            if (typeof enc.maxBitrate === "number" && enc.maxBitrate < bitrateFloor) {
              enc.maxBitrate = bitrateFloor;
            }
          }
        }
      }
      return _origAddTransceiver.apply(this, [trackOrKind, init, ...args]);
    };

    // Override setParameters to prevent LiveKit SDK from capping screen share framerate.
    // After our publishTrack() + setParameters(60fps), the SDK may asynchronously
    // call setParameters again with its own encoding defaults (h1080fps15 = 15fps).
    // With simulcast: enforce 60fps on HIGH+MEDIUM layers, allow 30fps on LOW layer.
    // Camera senders are left alone (adaptive quality needs to throttle them).
    const _origSetParams = RTCRtpSender.prototype.setParameters;
    RTCRtpSender.prototype.setParameters = function(params, ...args) {
      var isScreenSender = false;
      try {
        var ssTrk = _screenShareVideoTrack?.sender;
        if (ssTrk && this === ssTrk) isScreenSender = true;
        if (!isScreenSender && this.track && _screenShareVideoTrack?.mediaStreamTrack) {
          if (this.track === _screenShareVideoTrack.mediaStreamTrack) isScreenSender = true;
        }
      } catch (_) {}
      if (isScreenSender && params && params.encodings && !performanceMode) {
        for (const enc of params.encodings) {
          var isLow = enc.rid === "q";
          var minFps = isLow ? 30 : 60;
          if (typeof enc.maxFramerate === "number" && enc.maxFramerate < minFps) {
            debugLog("[SENDER] Screen " + (enc.rid || "?") + ": maxFramerate " + enc.maxFramerate + " -> " + minFps);
            enc.maxFramerate = minFps;
          }
        }
      }
      return _origSetParams.apply(this, [params, ...args]);
    };

    debugLog("SDP + transceiver + setParameters overrides installed (H264 High 5.1, simulcast 3-layer, 20Mbps aggregate)");
  } else if (_skipAndroidFirefoxRtcOverrides) {
    debugLog("[SDP] custom WebRTC overrides skipped for Android Firefox");
  }

  const LK = getLiveKitClient();
  if (!LK || !LK.Room) {
    throw new Error("LiveKit client failed to load. Please refresh and try again.");
  }
  // ── Fast room switching: use pre-warmed room if available ──
  var prewarmed = reuseAdmin ? prewarmedRooms.get(roomId) : null;
  var newRoom;
  if (prewarmed && prewarmed.room) {
    newRoom = prewarmed.room;
    prewarmedRooms.delete(roomId);
    debugLog("[fast-switch] using pre-warmed Room for " + roomId);
  } else {
    if (prewarmed) prewarmedRooms.delete(roomId);
    // Performance Mode: single-layer publishing for weak GPUs (no simulcast)
    // Normal Mode: multi-layer simulcast for capable hardware
    var _pubDefaults;
    if (performanceMode) {
      _pubDefaults = {
        simulcast: false,
        videoCodec: "h264",
        videoEncoding: { maxBitrate: 1_500_000, maxFramerate: 30 },
        screenShareEncoding: { maxBitrate: 5_000_000, maxFramerate: 30 },
        dtx: true,
        degradationPreference: "balanced",
      };
    } else {
      _pubDefaults = {
        simulcast: true,
        videoCodec: "h264",
        videoEncoding: { maxBitrate: 2_500_000, maxFramerate: 30 },
        videoSimulcastLayers: [
          { width: 960, height: 540, encoding: { maxBitrate: 1_000_000, maxFramerate: 30 } },
        ],
        screenShareEncoding: { maxBitrate: 8_000_000, maxFramerate: 60 },
        dtx: true,
        degradationPreference: "maintain-resolution",
      };
    }
    debugLog("[connect] performanceMode=" + performanceMode + " simulcast=" + _pubDefaults.simulcast);
    newRoom = new LK.Room({
      adaptiveStream: false,
      dynacast: false,
      autoSubscribe: !isPhoneSessionStabilityEnabled(),
      videoCaptureDefaults: {
        resolution: performanceMode
          ? { width: 1280, height: 720, frameRate: 30 }
          : { width: 1920, height: 1080, frameRate: 60 },
      },
      publishDefaults: _pubDefaults,
    });
  }
  try {
    if (typeof newRoom.startAudio === "function") {
      startRoomAudioWithRecovery(newRoom).catch(() => {});
    }
  } catch {}
  var androidFirefoxRecoveryMicWasEnabled = null;
  function captureAndroidFirefoxRecoveryMicIntent() {
    if (typeof androidFirefoxRecoveryMicWasEnabled !== "boolean") {
      androidFirefoxRecoveryMicWasEnabled = desiredMicEnabledForRoomSwitch() === true;
    }
    return androidFirefoxRecoveryMicWasEnabled;
  }
  function resetAndroidFirefoxRecoveryMicIntent() {
    androidFirefoxRecoveryMicWasEnabled = null;
  }
  function reconnectAndroidFirefoxRoom(recoveryState) {
    var preservedMicEnabled = typeof recoveryState?.micWasEnabled === "boolean"
      ? recoveryState.micWasEnabled
      : captureAndroidFirefoxRecoveryMicIntent();
    return connectToRoom({
      controlUrl: controlUrl,
      sfuUrl: sfuUrl,
      roomId: roomId,
      identity: identity,
      name: name,
      reuseAdmin: true,
      preserveMicIntent: true,
      androidFirefoxRecoverySourceRoom: newRoom,
      androidFirefoxPreservedMicEnabled: preservedMicEnabled,
      androidFirefoxForceRelay: recoveryState?.forceRelay === true,
    });
  }
  if (androidFirefoxRoomDisconnectRecoveryEnabled) {
    newRoom._echoAndroidFirefoxRelayForced = forceAndroidFirefoxRelay;
    newRoom._echoAndroidFirefoxConnectedMediaRelayRecovery = function(detail) {
      if (newRoom !== room || String(newRoom.state || "").toLowerCase() !== "connected") {
        return false;
      }
      return androidFirefoxRoomDisconnectRecovery?.handleConnectedMediaStall({
        room: newRoom,
        trackSid: detail?.trackSid || null,
        alreadyUsingRelay: newRoom._echoAndroidFirefoxRelayForced === true,
        isStillStalled: detail?.isStillStalled,
        onValidated: detail?.onValidated,
        micWasEnabled: desiredMicEnabledForRoomSwitch() === true,
        reconnect: function(recoveryState) {
          return reconnectAndroidFirefoxRoom(Object.assign({}, recoveryState, { forceRelay: true }));
        },
      }) === true;
    };
  }
  function watchAndroidFirefoxRoomReconnect() {
    if (!androidFirefoxRoomDisconnectRecoveryEnabled) return;
    var accepted = androidFirefoxRoomDisconnectRecovery?.handleReconnecting({
      room: newRoom,
      reconnect: reconnectAndroidFirefoxRoom,
      micWasEnabled: captureAndroidFirefoxRecoveryMicIntent(),
    });
    if (accepted) {
      debugLog("[android-firefox-room-recovery] watching SDK reconnect for a stall");
    }
  }
  function scheduleReconnectFlagSafetyReset() {
    setTimeout(() => {
      if (newRoom !== room ||
          (androidFirefoxRoomDisconnectRecoveryEnabled && newRoom._echoRecoveryDisconnect === true)) {
        return;
      }
      if (_isReconnecting) {
        _isReconnecting = false;
        debugLog("[reconnect] safety timeout — resetting reconnecting flag");
      }
    }, 10000);
  }
  function ignoreStaleRoomEvent(eventName) {
    // Preserve the explicit Android Firefox stale-Room seam used by its
    // recovery contract, then apply the same generation boundary everywhere.
    if (androidFirefoxRoomDisconnectRecoveryEnabled && newRoom !== room) {
      debugLog("[android-firefox-room-recovery] ignored stale Room " + eventName);
      return true;
    }
    var controlledRecoveryRoom = androidFirefoxRoomDisconnectRecoveryEnabled &&
      newRoom._echoRecoveryDisconnect === true;
    if (!shouldIgnoreRoomMediaEvent(newRoom, room, controlledRecoveryRoom)) {
      return false;
    }
    debugLog("[room-generation] ignored stale/controlled Room " + eventName);
    return true;
  }
  if (LK.RoomEvent?.ConnectionStateChanged) {
    newRoom.on(LK.RoomEvent.ConnectionStateChanged, (state) => {
      if (!state) return;
      if (ignoreStaleRoomEvent("connection state " + state)) return;
      debugLog("[connection] state changed: " + state);
      if (state === "reconnecting") {
        _isReconnecting = true;
        if (androidFirefoxRoomDisconnectRecoveryEnabled) watchAndroidFirefoxRoomReconnect();
      } else if (androidFirefoxRoomDisconnectRecoveryEnabled && state === "signalReconnecting") {
        _isReconnecting = true;
        watchAndroidFirefoxRoomReconnect();
      } else if (state === "connected") {
        _isReconnecting = false;
        androidFirefoxRoomDisconnectRecovery?.handleConnected({ room: newRoom });
        resetAndroidFirefoxRecoveryMicIntent();
      }
      if (state === "disconnected") {
        _isReconnecting = false;
        setStatus(`Connection: ${state}`, true);
      } else {
        setStatus(`Connection: ${state}`);
      }
      if (!(state === "disconnected" && _isRoomSwitch)) {
        recordActiveRoomDiagnostic(newRoom, () => {
          window.EchoWebDiagnosticsRuntime?.recordConnectionState?.(state, null);
        });
      }
    });
  }
  if (LK.RoomEvent?.Disconnected) {
    newRoom.on(LK.RoomEvent.Disconnected, (reason) => {
      // Exact-room managers ignore stale clears. Release a terminal source Room
      // even when Android Firefox immediately replaces it, so failed recovery
      // cannot retain a wake lock or stale media policy indefinitely.
      phoneWakeLockManager?.clearRoom?.(newRoom);
      phoneAudioPlaybackRecovery?.clearRoom?.(newRoom);
      phoneScreenVideoBudget?.clearRoom?.(newRoom);
      if (androidFirefoxRoomDisconnectRecoveryEnabled &&
          newRoom._echoRecoveryDisconnect === true) {
        if (newRoom === room && typeof stopInboundScreenStatsMonitor === "function") {
          stopInboundScreenStatsMonitor();
        }
        debugLog("[android-firefox-room-recovery] ignored controlled source Room disconnect");
        return;
      }
      // Failed reconnect candidates also emit Disconnected. On Android Firefox,
      // ignore those stale Room instances before they overwrite the active
      // session status or stop its stats monitor. Other platforms retain the
      // existing handler behavior.
      if (ignoreStaleRoomEvent("disconnect")) return;
      const detail = describeDisconnectReason(reason, LK);
      setStatus(`Disconnected: ${detail}`, true);
      if (!_isRoomSwitch) {
        recordActiveRoomDiagnostic(newRoom, () => {
          logEvent("room-disconnect", detail);
        });
      }
      // Stop the inbound stats poller so its 3s interval doesn't keep firing
      // against a stale token after disconnect. The participants-grid teardown
      // also calls this, but only when the user actually navigates away —
      // a plain disconnect (network drop, server kick) needs an explicit stop.
      if (typeof stopInboundScreenStatsMonitor === "function") {
        stopInboundScreenStatsMonitor();
      }
      // Native video owns a separate SFU connection. A terminal parent Room
      // disconnect must revoke capture too, even if JavaScript lost its flags.
      // Expected transitions already stop sharing, or belong to room replacement.
      if (newRoom === room && newRoom._echoExpectedDisconnect !== true) {
        stopSharingBeforeRoomDisconnect(newRoom).catch(function(error) {
          debugLog("[disconnect] capture shutdown not confirmed: " + error.message);
        });
      }
      var recoveryAccepted = androidFirefoxRoomDisconnectRecovery?.handleDisconnected({
        room: newRoom,
        reason: reason,
        disconnectReasons: LK.DisconnectReason,
        reconnect: reconnectAndroidFirefoxRoom,
        micWasEnabled: captureAndroidFirefoxRecoveryMicIntent(),
      });
      if (recoveryAccepted) {
        setStatus("Reconnecting Android Firefox session...", true);
      }
    });
  }
  if (LK.RoomEvent?.AudioPlaybackStatusChanged) {
    newRoom.on(LK.RoomEvent.AudioPlaybackStatusChanged, (canPlaybackAudio) => {
      if (ignoreStaleRoomEvent("audio playback status")) return;
      phoneAudioPlaybackRecovery?.handlePlaybackStatus?.(newRoom, canPlaybackAudio === true);
    });
  }
  if (LK.RoomEvent?.SignalReconnecting) {
    newRoom.on(LK.RoomEvent.SignalReconnecting, () => {
      if (ignoreStaleRoomEvent("signal reconnecting")) return;
      _isReconnecting = true;
      watchAndroidFirefoxRoomReconnect();
      setStatus("Signal reconnecting...", true);
      recordActiveRoomDiagnostic(newRoom, () => logEvent("signal-reconnecting", ""));
      debugLog("[reconnect] signal reconnecting — suppressing chimes and delaying cleanup");
      // Safety: auto-reset after 10s if reconnection stalls
      scheduleReconnectFlagSafetyReset();
    });
  }
  if (LK.RoomEvent?.SignalReconnected) {
    newRoom.on(LK.RoomEvent.SignalReconnected, () => {
      if (ignoreStaleRoomEvent("signal reconnected")) return;
      _isReconnecting = false;
      androidFirefoxRoomDisconnectRecovery?.handleConnected({ room: newRoom });
      resetAndroidFirefoxRecoveryMicIntent();
      setStatus("Signal reconnected");
      recordActiveRoomDiagnostic(newRoom, () => logEvent("signal-reconnected", ""));
      debugLog("[reconnect] signal reconnected — cancelling pending disconnects");
      // Cancel any pending disconnect cleanups — the participant is back
      for (const [pendingKey, pendingTimer] of _pendingDisconnects) {
        clearTimeout(pendingTimer);
        debugLog("[reconnect] cancelled pending disconnect for " + pendingKey);
      }
      _pendingDisconnects.clear();
      reconcileLocalPublishIndicators("signal-reconnected");
      // Reset adaptive layer tracker to HIGH after reconnection
      for (const [dtKey, dtVal] of _inboundDropTracker) {
        if (dtVal.currentQuality !== "HIGH" && LK?.VideoQuality) {
          debugLog("[reconnect] resetting adaptive quality for " + dtKey + " to HIGH");
          dtVal.currentQuality = "HIGH";
          dtVal.fpsHistory = [];
          dtVal.stableTicks = 0;
          dtVal.lowFpsTicks = 0;
          dtVal.highDropTicks = 0;
          dtVal.lastLayerChangeTime = performance.now();
        }
      }
    });
  }
  // Room-level reconnecting/reconnected (covers media reconnection too)
  if (LK.RoomEvent?.Reconnecting) {
    newRoom.on(LK.RoomEvent.Reconnecting, () => {
      if (ignoreStaleRoomEvent("reconnecting")) return;
      _isReconnecting = true;
      watchAndroidFirefoxRoomReconnect();
      setStatus("Reconnecting...", true);
      recordActiveRoomDiagnostic(newRoom, () => logEvent("reconnecting", ""));
      debugLog("[reconnect] room reconnecting — suppressing chimes and delaying cleanup");
      scheduleReconnectFlagSafetyReset();
    });
  }
  if (LK.RoomEvent?.Reconnected) {
    newRoom.on(LK.RoomEvent.Reconnected, () => {
      if (ignoreStaleRoomEvent("reconnected")) return;
      _isReconnecting = false;
      androidFirefoxRoomDisconnectRecovery?.handleConnected({ room: newRoom });
      resetAndroidFirefoxRecoveryMicIntent();
      window.EchoTranscribe?.notice(newRoom.remoteParticipants?.has?.("echo$transcriber"));
      setStatus("Reconnected");
      recordActiveRoomDiagnostic(newRoom, () => logEvent("reconnected", ""));
      debugLog("[reconnect] room reconnected — cancelling pending disconnects");
      for (const [pendingKey, pendingTimer] of _pendingDisconnects) {
        clearTimeout(pendingTimer);
        debugLog("[reconnect] cancelled pending disconnect for " + pendingKey);
      }
      _pendingDisconnects.clear();
      reconcileLocalPublishIndicators("reconnected");
      requestStreamActivities();
      // Reset adaptive layer tracker to HIGH after reconnection so quality recovers immediately
      for (const [dtKey, dtVal] of _inboundDropTracker) {
        if (dtVal.currentQuality !== "HIGH" && LK?.VideoQuality) {
          debugLog("[reconnect] resetting adaptive quality for " + dtKey + " to HIGH");
          dtVal.currentQuality = "HIGH";
          dtVal.fpsHistory = [];
          dtVal.stableTicks = 0;
          dtVal.lowFpsTicks = 0;
          dtVal.highDropTicks = 0;
          dtVal.lastLayerChangeTime = performance.now();
        }
      }
    });
  }
  if (LK.RoomEvent?.ConnectionError) {
    newRoom.on(LK.RoomEvent.ConnectionError, (err) => {
      if (ignoreStaleRoomEvent("connection error")) return;
      const detail = err?.message || String(err || "unknown");
      recordActiveRoomDiagnostic(newRoom, () => {
        window.EchoWebDiagnosticsRuntime?.recordConnectionState?.("error", err?.name);
      });
      setStatus(`Connection error: ${detail}`, true);
    });
  }
  const localIdentity = identity;
  ensureParticipantCard({ identity: localIdentity, name }, true);
  newRoom.on(LK.RoomEvent.TrackSubscribed, (track, publication, participant) => {
    if (ignoreStaleRoomEvent("track subscribed")) return;
    if (!isCurrentRoomParticipantGeneration(participant?.identity, participant, newRoom)) {
      debugLog("[room-generation] ignored replaced participant track subscribed");
      return;
    }
    // DEBUG: log ALL track subscriptions
    console.log('[TRACK-SUB] ' + (participant?.identity || '?') + ' kind=' + track.kind + ' source=' + (publication?.source || track?.source));
    // $screen companions publish as Camera for SFU optimization — patch to ScreenShare
    patchScreenCompanionSource(publication, track, participant);
    if (isPhoneSessionStabilityEnabled() &&
        !shouldSubscribeParticipantPublication(publication, participant, newRoom)) {
      publication?.setSubscribed?.(false);
      reconcilePhoneScreenVideoSubscriptions(newRoom);
      debugLog("[phone-video-budget] ignored inactive screen video subscription");
      return;
    }
    if (participant && participant.identity.endsWith('$screen')) {
      debugLog('[screen-merge] $screen track received: ' + track.kind + ' ' + (publication?.source || ''));
    }
    // $screen identity merging: route tracks from companion identity under parent's name
    var _effectiveParticipant = participant;
    if (participant && isScreenIdentity(participant.identity)) {
      var _subSrc = getTrackSource(publication, track);
      if (_subSrc === LK.Track.Source.ScreenShare || _subSrc === LK.Track.Source.ScreenShareAudio) {
        var _parentId = getParentIdentity(participant.identity);
        // Create a proxy participant with the parent identity so tile logic
        // creates/updates the screen tile under the real user's name
        _effectiveParticipant = Object.create(participant);
        _effectiveParticipant.identity = _parentId;
        _effectiveParticipant.name = participant.name || _parentId;
        debugLog('[screen-merge] routing $screen track from ' + participant.identity + ' to parent ' + _parentId);
      }
    }

    // First-time remote screen shares should auto-watch so the viewer catches
    // the startup keyframes. Only keep a screen hidden here if the user
    // explicitly opted out earlier (identity already lives in hiddenScreens).
    var _subSource = getTrackSource(publication, track);
    var _subIsRemoteScreen = _effectiveParticipant && room && room.localParticipant &&
      _effectiveParticipant.identity !== room.localParticipant.identity &&
      (_subSource === LK.Track.Source.ScreenShare || _subSource === LK.Track.Source.ScreenShareAudio);
    if (_subIsRemoteScreen && !hiddenScreens.has(_effectiveParticipant.identity) && !watchedScreens.has(_effectiveParticipant.identity)) {
      watchedScreens.add(_effectiveParticipant.identity);
      debugLog("[opt-in] auto-watch on track subscribed " + _effectiveParticipant.identity);
    }
    // Keep the exact LiveKit participant object for media-generation fencing.
    // handleTrackSubscribed resolves $screen companions to their parent for UI
    // identity without losing the publisher object needed for disconnect cleanup.
    handleTrackSubscribed(track, publication, participant);
    scheduleReconcileWaves("track-subscribed");
    if (participant) hookPublication(publication, participant, newRoom);
    debugLog(`track subscribed ${participant?.identity || "unknown"} src=${publication?.source || track.source} kind=${track.kind}`);

    // Refresh Camera Lobby if open and it's a camera track (uses outer LK from line 447)
    if (track.kind === 'video' && publication?.source === LK?.Track?.Source?.Camera) {
      if (cameraLobbyPanel && !cameraLobbyPanel.classList.contains('hidden')) {
        setTimeout(() => refreshActiveCameraLobbyForRoom(newRoom), 100);
      }
    }
  });
  if (LK.RoomEvent?.TrackSubscriptionFailed) {
    newRoom.on(LK.RoomEvent.TrackSubscriptionFailed, (publication, participant, err) => {
      if (ignoreStaleRoomEvent("track subscription failed")) return;
      if (!isCurrentRoomParticipantGeneration(participant?.identity, participant, newRoom)) return;
      const detail = err?.message || String(err || "track subscription failed");
      setStatus(`Track subscription failed: ${detail}`, true);
      debugLog(`track subscription failed ${participant?.identity || "unknown"} ${detail}`);
      if (publication?.setSubscribed) {
        // Do not revive a desktop-hidden or phone-budgeted screen video.
        if (!shouldSubscribeParticipantPublication(publication, participant, newRoom)) {
          debugLog("[subscription] skipping retry for inactive screen " + (participant?.identity || "unknown"));
          return;
        }
        publication.setSubscribed(false);
        setTimeout(() => {
          if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom) ||
              !getParticipantPublications(participant).includes(publication) ||
              !shouldSubscribeParticipantPublication(publication, participant, newRoom)) return;
          publication.setSubscribed(true);
          if (publication?.track && participant) {
            handleTrackSubscribed(publication.track, publication, participant);
          }
          scheduleReconcileWaves("track-subscription-failed");
        }, 500);
      }
    });
  }
  if (LK.RoomEvent?.TrackPublished) {
    newRoom.on(LK.RoomEvent.TrackPublished, (publication, participant) => {
      if (ignoreStaleRoomEvent("track published")) return;
      if (!isCurrentRoomParticipantGeneration(participant?.identity, participant, newRoom)) {
        debugLog("[room-generation] ignored replaced participant track published");
        return;
      }
      // $screen companions publish as Camera for SFU optimization — patch to ScreenShare
      patchScreenCompanionSource(publication, publication?.track, participant);
      var pubSource = getTrackSource(publication, publication?.track);
      // $screen merging: resolve companion identity to parent for screen tracks
      var _pubIdentity = participant ? participant.identity : null;
      if (_pubIdentity && isScreenIdentity(_pubIdentity) &&
          (pubSource === LK.Track.Source.ScreenShare || pubSource === LK.Track.Source.ScreenShareAudio)) {
        _pubIdentity = getParentIdentity(_pubIdentity);
      }
      var isRemoteScreen = _pubIdentity && room && room.localParticipant &&
        _pubIdentity !== room.localParticipant.identity &&
        (pubSource === LK.Track.Source.ScreenShare || pubSource === LK.Track.Source.ScreenShareAudio);

      if (isRemoteScreen) {
        // Play screen share chime for video track only (not audio), and not during room switches
        if (!_isRoomSwitch && pubSource === LK.Track.Source.ScreenShare) {
          var ssState = participantState.get(_pubIdentity);
          var ssVol = (ssState && ssState.chimeVolume != null) ? ssState.chimeVolume : 0.5;
          playScreenShareChime(ssVol);
        }
        if (isPhoneSessionStabilityEnabled()) {
          setParticipantScreenWatchAvailable(_pubIdentity, true);
          if (publication?.setSubscribed) {
            publication.setSubscribed(
              shouldSubscribeParticipantPublication(publication, participant, newRoom)
            );
          }
          if (participant) hookPublication(publication, participant, newRoom);
          reconcilePhoneScreenVideoSubscriptions(newRoom);
          return;
        }
        if (hiddenScreens.has(_pubIdentity)) {
          setParticipantScreenWatchAvailable(_pubIdentity, true);
          debugLog(`[opt-in] track published (screen, user-hidden) ${_pubIdentity} src=${pubSource}`);
          // Still hook so we can subscribe later when user opts in
          if (participant) hookPublication(publication, participant, newRoom);
          return;
        }
        watchedScreens.add(_pubIdentity);
        debugLog(`[opt-in] track published (screen, auto-watch) ${_pubIdentity} src=${pubSource}`);
        startWatchingScreenIdentity(_pubIdentity, "track-published");
        if (participant) hookPublication(publication, participant, newRoom);
        return;
      }

      if (publication && publication.setSubscribed &&
          shouldSubscribeParticipantPublication(publication, participant, newRoom)) {
        publication.setSubscribed(true);
      }
      debugLog(`track published ${participant?.identity || "unknown"} src=${pubSource}`);
      if (publication?.kind === LK.Track.Kind.Video) {
        requestVideoKeyFrame(publication, publication.track);
        var _kfDelay = _isRoomSwitch ? 300 : 700;
        setTimeout(() => {
          if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom) ||
              !getParticipantPublications(participant).includes(publication)) return;
          requestVideoKeyFrame(publication, publication.track);
        }, _kfDelay);
      }
      if (participant) {
        hookPublication(publication, participant, newRoom);
      }
      if (participant) {
        var _resubDelay = _isRoomSwitch ? 200 : 900;
        setTimeout(() => {
          if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom)) return;
          resubscribeParticipantTracks(participant);
        }, _resubDelay);
      }
      if (_isRoomSwitch) {
        scheduleReconcileWavesFast("track-published");
      } else {
        scheduleReconcileWaves("track-published");
      }
    });
  }
  newRoom.on(LK.RoomEvent.TrackUnsubscribed, (track, publication, participant) => {
    if (ignoreStaleRoomEvent("track unsubscribed")) return;
    if (!isCurrentRoomParticipantGeneration(participant?.identity, participant, newRoom)) {
      debugLog("[room-generation] ignored replaced participant track unsubscribed");
      return;
    }
    handleTrackUnsubscribed(track, publication, participant);
  });
  // Remote TrackUnpublished — fires AFTER the publication is removed from the
  // participant's list.  handleTrackUnsubscribed may have suppressed cleanup
  // because the publication was still listed during TrackUnsubscribed.
  // This handler catches screen share tiles and camera cards that got stuck.
  if (LK.RoomEvent?.TrackUnpublished) {
    newRoom.on(LK.RoomEvent.TrackUnpublished, (publication, participant) => {
      if (ignoreStaleRoomEvent("track unpublished")) return;
      if (!publication || !participant) return;
      if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom)) {
        debugLog("[room-generation] ignored replaced participant track unpublished");
        return;
      }
      // $screen companions publish as Camera for SFU optimization — patch to ScreenShare
      patchScreenCompanionSource(publication, publication?.track, participant);
      const source = publication.source;
      // $screen merging: resolve companion to parent for cleanup
      // Identity suffix is the authoritative signal — no source check needed
      var publicationIdentity = participant.identity;
      var identity = publicationIdentity;
      if (isScreenIdentity(identity)) {
        identity = getParentIdentity(identity);
      }
      if (!identity) return;
      var phoneScreenVideoEnded = isPhoneSessionStabilityEnabled() &&
        source === LK.Track.Source.ScreenShare &&
        (!publication.kind || publication.kind === LK?.Track?.Kind?.Video || publication.kind === "video");
      if (phoneScreenVideoEnded) {
        phoneScreenVideoBudget?.forget?.(publication, participant, newRoom);
      }

      // Helper: get remaining publications for this participant
      var remoteP = null;
      if (room && room.remoteParticipants) {
        remoteP = room.remoteParticipants.get?.(publicationIdentity);
        if (!remoteP) room.remoteParticipants.forEach(function(p) { if (p.identity === publicationIdentity) remoteP = p; });
      }
      var pubs = remoteP ? getParticipantPublications(remoteP) : [];

      if (source === LK.Track.Source.Camera &&
          !isCurrentCameraParticipantGeneration(identity, participant, newRoom)) {
        debugLog("[camera-stage] ignored stale camera unpublish for " + identity);
        return;
      }

      // Publisher mute/off is independent from whether this viewer currently
      // has the remote audio track subscribed.  Preserve that truth even when
      // there is no track object to inspect.
      updatePublisherMicrophoneState(publication, participant, false);

      // ── Screen share cleanup ──
      if (source === LK.Track.Source.ScreenShare) {
        var isVideo = !publication.kind || publication.kind === LK?.Track?.Kind?.Video || publication.kind === "video";
        if (!isVideo) return;
        var trackSid = publication.trackSid || publication.track?.sid;
        debugLog("[unpublished] remote screen share unpublished: " + identity + " sid=" + trackSid);
        // Universal "stop share" chime — descending mirror of the start chime.
        // Suppressed during room switch (we'd hear it on every room change)
        // and during reconnect (transient unpublish doesn't deserve a chime).
        if (!_isRoomSwitch && !_isReconnecting) {
          var ssDownState = participantState.get(identity);
          var ssDownVol = (ssDownState && ssDownState.chimeVolume != null) ? ssDownState.chimeVolume : 0.5;
          if (typeof playStopShareChime === "function") {
            playStopShareChime(ssDownVol);
          }
        }
        var stillSharing = pubs.some(function(pub) { return pub && pub.source === LK.Track.Source.ScreenShare; });
        if (!stillSharing) {
          var tile = trackSid ? screenTileBySid.get(trackSid) : null;
          if (!tile) tile = screenTileByIdentity.get(identity);
          if (tile) {
            var tileSid = tile.dataset?.trackSid || trackSid;
            debugLog("[unpublished] cleaning up orphaned tile for " + identity + " sid=" + tileSid);
            removeScreenTile(tileSid);
            unregisterScreenTrack(tileSid);
            if (tileSid) screenResubscribeIntent.delete(tileSid);
          }
          screenTileByIdentity.delete(identity);
          hiddenScreens.delete(identity);
          watchedScreens.delete(identity);
          _pubBitrateControl.delete(identity);
          setParticipantScreenWatchAvailable(identity, false);
        }
      }

      // ── Camera cleanup ──
      if (source === LK.Track.Source.Camera) {
        debugLog("[unpublished] remote camera unpublished: " + identity);
        var replacementCamera = getRemainingCameraPublicationState(remoteP, publication);
        cancelCameraClearTimer(identity);
        if (replacementCamera.publication) {
          removeCameraVisualGeneration(identity, publication, {
            clearIntent: false,
          });
          if (replacementCamera.track) {
            setParticipantCameraStageAvailable(identity, true);
            // Reconcile both secondary attachments independently. This is
            // idempotent when TrackSubscribed already installed the replacement
            // and repairs whichever of the avatar or Stage tile is still stale.
            ensureCameraVideo(
              ensureParticipantCard(remoteP),
              replacementCamera.track,
              replacementCamera.publication
            );
            debugLog("[camera-stage] preserved live replacement camera for " + identity);
          } else {
            // TrackPublished can precede TrackSubscribed. Preserve the user's
            // Stage intent while the replacement publication acquires a track.
            setParticipantCameraStageAvailable(identity, false);
            debugLog("[camera-stage] waiting for replacement camera track for " + identity);
          }
        } else {
          removeCameraVisualGeneration(identity, publication, { clearIntent: true });
          setParticipantCameraStageAvailable(identity, false);
          debugLog("[unpublished] camera cleared for " + identity + " (no replacement publication)");
        }
      }
      if (phoneScreenVideoEnded) {
        reconcilePhoneScreenVideoSubscriptions(newRoom);
      }
    });
  }
  newRoom.on(LK.RoomEvent.ParticipantConnected, (participant) => {
    if (ignoreStaleRoomEvent("participant connected")) return;
    if (!isCurrentRoomParticipantGeneration(participant?.identity, participant, newRoom)) {
      debugLog("[room-generation] ignored replaced participant connected");
      return;
    }
    if (participant.identity === "echo$transcriber") {
      window.EchoTranscribe?.notice(true);
      return;
    }
    console.log('[PARTICIPANT] connected: ' + participant.identity);
    if (participant.identity.endsWith('$screen')) {
      debugLog('[screen-merge] $screen companion joined: ' + participant.identity);
      // Don't toast $screen companion joins — they're internal implementation detail
    } else if (isNativePresenterIdentity(participant.identity)) {
      debugLog('[native-presenter] companion joined: ' + participant.identity);
    }
    ensureParticipantCard(participant);
    debugLog(`participant connected ${participant.identity} (reconnecting=${_isReconnecting})`);
    var replacedScreenGeneration = clearScreenParticipantGeneration(participant, newRoom, "replaced");
    var replacedAudio = clearParticipantAudioGeneration(participant, newRoom, "replaced");
    if (replacedAudio.removed) {
      debugLog("[audio-generation] retired " + replacedAudio.removed + " replaced audio attachment(s) for " + participant.identity);
    }
    if (replacedScreenGeneration.removed || replacedAudio.screenRemoved) {
      // Preserve viewer-local hide/watch intent. Only the old participant's
      // media attachments are removed; a replacement publication stays usable.
      setParticipantScreenWatchAvailable(
        replacedScreenGeneration.mediaIdentity || replacedAudio.mediaIdentity,
        hasParticipantScreenPublication(participant)
      );
      debugLog("[screen-generation] cleared replaced participant media for " + participant.identity);
    }
    var currentCameraParticipant = newRoom === room
      ? getCameraStageParticipant(participant.identity, newRoom)
      : null;
    var isCurrentParticipantGeneration = currentCameraParticipant === participant;
    var existingCardRef = participantCards.get(participant.identity);
    var existingCameraTile = cameraStageTileByIdentity.get(participant.identity);
    var cameraParticipantReplaced = hasCameraStageGenerationMismatch(
      participant.identity,
      participant,
      newRoom,
      existingCardRef,
      existingCameraTile
    );
    // Cancel any pending disconnect cleanup — this participant just came back
    var wasPendingDisconnect = isCurrentParticipantGeneration &&
      _pendingDisconnects.has(participant.identity);
    if (wasPendingDisconnect) {
      clearTimeout(_pendingDisconnects.get(participant.identity));
      _pendingDisconnects.delete(participant.identity);
      debugLog(`[reconnect] participant ${participant.identity} reconnected — cancelled pending disconnect`);
    }
    // Cancel any stale camera-clear timer from a previous unsubscribe
    if (isCurrentParticipantGeneration && (wasPendingDisconnect || cameraParticipantReplaced)) {
      cancelCameraClearTimer(participant.identity);
      // Clear stale camera frame on a reused card. The replacement participant
      // may reconnect without publishing a camera at all.
      setParticipantCameraStageAvailable(participant.identity, false);
      if (existingCardRef) updateAvatarVideo(existingCardRef, null);
      removeCameraStageTile(participant.identity, { clearIntent: false });
      var reusedState = participantState.get(participant.identity);
      if (reusedState?.cameraTrackSid) cameraVideoBySid.delete(reusedState.cameraTrackSid);
      if (reusedState) reusedState.cameraTrackSid = null;
    }
    // Real-time enter chime — fires instantly via WebSocket, no polling delay
    // Suppress during reconnection (they never actually left) or brief disconnect/rejoin
    // ALSO suppress for $screen companion publishers — those are an internal
    // implementation detail (parent client created them to publish a screen
    // share), and the universal "share started" chime is fired separately
    // from the TrackPublished handler. Without this guard the parent client's
    // PERSONAL enter music plays every time anyone starts a screen share.
    // Bug reported by Sam during 2026-04-08 v0.6.4 friend testing.
    if (!_isRoomSwitch && !_isReconnecting && !wasPendingDisconnect &&
        !participant.identity.endsWith('$screen') &&
        !isNativePresenterIdentity(participant.identity)) {
      playChimeForParticipant(participant.identity, "enter");
    }
    // Attach tracks — immediate on room switch (tracks already published), delayed on first connect
    var _trackDelay = _isRoomSwitch ? 0 : 200;
    if (_trackDelay === 0) {
      attachParticipantTracks(participant);
      resubscribeParticipantTracks(participant);
      refreshActiveCameraLobbyForRoom(newRoom);
    } else {
      setTimeout(() => {
        if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom)) return;
        attachParticipantTracks(participant);
        resubscribeParticipantTracks(participant);
        refreshActiveCameraLobbyForRoom(newRoom);
      }, _trackDelay);
    }
    if (_isRoomSwitch) {
      scheduleReconcileWavesFast("participant-connected");
    } else {
      scheduleReconcileWaves("participant-connected");
    }
    // Re-broadcast own avatar so new participant receives it
    var _avatarDelay = _isRoomSwitch ? 200 : 1000;
    setTimeout(() => {
      if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom) ||
          !room?.localParticipant) return;
      const identityBase = getIdentityBase(room.localParticipant.identity);
      var savedAvatar = echoGet("echo-avatar-device") || echoGet("echo-avatar-" + identityBase);
      if (savedAvatar) {
        const relativePath = savedAvatar.startsWith("/") ? savedAvatar
          : savedAvatar.replace(/^https?:\/\/[^/]+/, "");
        broadcastAvatar(identityBase, relativePath);
      }
      broadcastDeviceId();
      broadcastStreamActivity(participant.identity);
      // Re-broadcast PG-13 state so late joiners pick it up (target only the new joiner)
      if (pg13ModeActive) {
        var enc = new TextEncoder();
        room.localParticipant.publishData(
          enc.encode(JSON.stringify({ type: "pg13-mode", enabled: true, sync: true })),
          { reliable: true, destinationIdentities: [participant.identity] }
        );
      }
    }, _avatarDelay);
  });
  if (LK.RoomEvent?.ParticipantNameChanged) {
    newRoom.on(LK.RoomEvent.ParticipantNameChanged, (participant) => {
      if (ignoreStaleRoomEvent("participant name changed")) return;
      if (!isCurrentCameraParticipantGeneration(participant?.identity, participant, newRoom)) {
        debugLog("[camera-stage] ignored stale participant name change");
        return;
      }
      const cardRef = participantCards.get(participant.identity);
      if (!cardRef) return;
      const label = participant.name || "Guest";
      if (cardRef.setParticipantDisplayName) cardRef.setParticipantDisplayName(label);
      updateCameraStageTileLabel(participant.identity, label);
      if (!cardRef.avatar.querySelector("video")) {
        cardRef.avatar.textContent = getInitials(label);
        updateAvatarDisplay(participant.identity);
      }
    });
  }
  newRoom.on(LK.RoomEvent.ParticipantDisconnected, (participant) => {
    if (ignoreStaleRoomEvent("participant disconnected")) return;
    const key = participant.identity;
    if (!isCurrentCameraDisconnectGeneration(key, participant, newRoom)) {
      debugLog(`[reconnect] ignored stale participant disconnect for ${key}`);
      return;
    }
    if (key === "echo$transcriber") {
      window.EchoTranscribe?.notice(false);
      return;
    }
    // LiveKit removes departed participants from its registry before emitting
    // track-unsubscribe events, so the live-generation guard may skip them.
    // Retire exact-generation media now. A stopped companion must not leave its
    // last screen frame visible throughout the participant-card grace period.
    var disconnectedAudio = clearParticipantAudioGeneration(participant, newRoom, "exact");
    if (disconnectedAudio.removed) {
      debugLog("[audio-generation] retired " + disconnectedAudio.removed + " disconnected audio attachment(s) for " + key);
    }
    var endedScreenGeneration = clearScreenParticipantGeneration(participant, newRoom, "exact");
    if (endedScreenGeneration.removed) {
      var endedScreenIdentity = endedScreenGeneration.mediaIdentity;
      if (!hasRegisteredScreenGenerationForIdentity(endedScreenIdentity)) {
        hiddenScreens.delete(endedScreenIdentity);
        watchedScreens.delete(endedScreenIdentity);
        _pubBitrateControl.delete(endedScreenIdentity);
        setParticipantScreenWatchAvailable(endedScreenIdentity, false);
      }
      debugLog(`[disconnect] retired screen media for ${key} before card cleanup`);
    }
    debugLog(`participant disconnected ${participant.identity} (reconnecting=${_isReconnecting})`);

    // Always use a grace period for participant disconnects.
    // Participants may briefly disconnect and rejoin (e.g. when stopping/starting
    // screen share triggers a full SDP renegotiation through the signaling proxy).
    // The ParticipantConnected handler cancels this timer if they come back.
    var graceMs = _isReconnecting ? 5000 : 8000;
    debugLog(`[reconnect] delaying disconnect cleanup for ${key} (${graceMs}ms grace period)`);
    if (_pendingDisconnects.has(key)) {
      clearTimeout(_pendingDisconnects.get(key));
    }
    const timer = setTimeout(() => {
      if (_pendingDisconnects.get(key) !== timer) return;
      if (!isCurrentCameraDisconnectGeneration(key, participant, newRoom)) {
        _pendingDisconnects.delete(key);
        debugLog(`[reconnect] ignored stale disconnect cleanup for ${key}`);
        return;
      }
      _pendingDisconnects.delete(key);
      if (isPhoneSessionStabilityEnabled()) {
        phoneScreenVideoBudget?.forgetParticipant?.(participant, newRoom);
      }
      // Cancel any pending camera-clear timer — card is being fully removed
      cancelCameraClearTimer(key);
      debugLog(`[reconnect] grace period expired for ${key} — cleaning up`);
      const cardRef = participantCards.get(key);
      var disconnectedMediaIdentity = normalizeScreenMediaIdentity(key);
      var disconnectedScreenGeneration = clearScreenParticipantGeneration(participant, newRoom, "exact");
      var disconnectedScreenAudio = clearScreenAudioParticipantGeneration(participant, newRoom, "exact");
      removeCameraStageTile(key, { clearIntent: true });
      if (cardRef) cardRef.card.remove();
      participantCards.delete(key);
      // New runtime tiles are generation-stamped. Keep a narrow legacy fallback
      // for ordinary participants; companion media is always keyed to its parent.
      if (!hasRegisteredScreenGenerationForIdentity(disconnectedMediaIdentity)) {
        var disconnectedTile = screenTileByIdentity.get(disconnectedMediaIdentity);
        if (disconnectedTile && !disconnectedTile._screenParticipant &&
            disconnectedMediaIdentity === key) {
          var tileSid = disconnectedTile.dataset?.trackSid;
          if (tileSid) {
            removeScreenTile(tileSid);
            unregisterScreenTrack(tileSid);
          } else {
            cleanupScreenVideoElement(disconnectedTile.querySelector("video"));
            disconnectedTile.remove();
          }
          if (screenTileByIdentity.get(disconnectedMediaIdentity) === disconnectedTile) {
            screenTileByIdentity.delete(disconnectedMediaIdentity);
          }
        }
        screenTrackMeta.forEach((meta, sid) => {
          if (!meta?.participant && meta?.identity === disconnectedMediaIdentity &&
              disconnectedMediaIdentity === key) {
            removeScreenTile(sid);
            unregisterScreenTrack(sid);
            screenRecoveryAttempts.delete(sid);
            screenResubscribeIntent.delete(sid);
          }
        });
        hiddenScreens.delete(disconnectedMediaIdentity);
        watchedScreens.delete(disconnectedMediaIdentity);
        _pubBitrateControl.delete(disconnectedMediaIdentity);
        setParticipantScreenWatchAvailable(disconnectedMediaIdentity, false);
      }
      participantState.delete(key);
      if (isPhoneSessionStabilityEnabled()) {
        reconcilePhoneScreenVideoSubscriptions(newRoom);
      }
      if (disconnectedScreenGeneration.removed || disconnectedScreenAudio.removed) {
        debugLog(`[disconnect] removed screen media for ${key} as ${disconnectedMediaIdentity}`);
      }
      // Companion disconnects and the local client's room transition are silent.
      if (!_isRoomSwitch && !_isReconnecting && !key.endsWith('$screen') && !isNativePresenterIdentity(key)) {
        (async function() {
          try {
            var statusList = await fetchRoomStatus(controlUrlInput.value.trim(), adminToken);
            if (room !== newRoom || _isRoomSwitch || _isReconnecting || newRoom.remoteParticipants?.has(key)) return;
            var inAnotherRoom = false;
            if (Array.isArray(statusList)) {
              for (var i = 0; i < statusList.length; i++) {
                var r = statusList[i];
                if (r.room_id === currentRoomName) continue;
                var parts = r.participants || [];
                for (var j = 0; j < parts.length; j++) {
                  if (parts[j].identity === key) { inAnotherRoom = true; break; }
                }
                if (inAnotherRoom) break;
              }
            }
            if (inAnotherRoom) {
              var swState = participantState.get(key);
              var swVol = (swState && swState.chimeVolume != null) ? swState.chimeVolume : 0.5;
              playSwitchChime(swVol);
            } else {
              playChimeForParticipant(key, "exit");
          }
        } catch (e) {
          // Fallback: play leave chime if status check fails
          if (room === newRoom && !_isRoomSwitch && !_isReconnecting && !newRoom.remoteParticipants?.has(key)) {
            playChimeForParticipant(key, "exit");
          }
        }
      })();
      }
    }, graceMs);
    _pendingDisconnects.set(key, timer);
  });
  if (LK.RoomEvent?.TrackMuted) {
    newRoom.on(LK.RoomEvent.TrackMuted, (publication, participant) => {
      if (ignoreStaleRoomEvent("track muted")) return;
      if (!participant) return;
      if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom)) return;
      const source = publication?.source;
      if (source === LK.Track.Source.ScreenShareAudio && participant === newRoom.localParticipant) {
        syncScreenAudioVolumeControl(participant.identity);
      }
      if (publication?.kind === LK.Track.Kind.Audio && source === LK.Track.Source.Microphone) {
        const state = participantState.get(participant.identity);
        if (state) {
          state.micPublished = true;
          state.micPublisherMuted = true;
          state.micMuted = true;
          applyParticipantAudioVolumes(state);
          updateActiveSpeakerUi();
        }
      } else if (publication?.kind === LK.Track.Kind.Video && source === LK.Track.Source.Camera) {
        const cardRef = participantCards.get(participant.identity);
        const cameraTile = cameraStageTileByIdentity.get(participant.identity);
        if (!publication.track || !isCurrentCameraTrackGeneration(
          participant.identity,
          participant,
          publication,
          publication.track,
          newRoom
        ) ||
          (cardRef?.cameraPublication && cardRef.cameraPublication !== publication) ||
          (cameraTile?._cameraStagePublication && cameraTile._cameraStagePublication !== publication)) {
          debugLog(`[camera-stage] ignored stale camera mute for ${participant.identity}`);
          return;
        }
        cancelCameraClearTimer(participant.identity);
        removeCameraStageTile(participant.identity, { clearIntent: false });
        setParticipantCameraStageAvailable(participant.identity, false);
        if (cardRef) {
          updateAvatarVideo(cardRef, null);
          debugLog(`camera muted for ${participant.identity}, avatar cleared`);
        }
      }
    });
  }
  if (LK.RoomEvent?.TrackUnmuted) {
    newRoom.on(LK.RoomEvent.TrackUnmuted, (publication, participant) => {
      if (ignoreStaleRoomEvent("track unmuted")) return;
      if (!participant) return;
      if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom)) return;
      const source = publication?.source;
      if (source === LK.Track.Source.ScreenShareAudio && participant === newRoom.localParticipant) {
        syncScreenAudioVolumeControl(participant.identity);
      }
      if (publication?.kind === LK.Track.Kind.Audio && source === LK.Track.Source.Microphone) {
        const state = participantState.get(participant.identity);
        if (state) {
          state.micPublished = true;
          state.micPublisherMuted = false;
          state.micMuted = false;
          applyParticipantAudioVolumes(state);
          updateActiveSpeakerUi();
        }
      } else if (publication?.kind === LK.Track.Kind.Video && source === LK.Track.Source.Camera) {
        const cardRef = participantCards.get(participant.identity);
        const cameraTile = cameraStageTileByIdentity.get(participant.identity);
        if (!publication.track || !isCurrentCameraTrackGeneration(
          participant.identity,
          participant,
          publication,
          publication.track,
          newRoom
        ) ||
          (cardRef?.cameraPublication && cardRef.cameraPublication !== publication) ||
          (cameraTile?._cameraStagePublication && cameraTile._cameraStagePublication !== publication)) {
          debugLog(`[camera-stage] ignored stale camera unmute for ${participant.identity}`);
          return;
        }
        if (cardRef) {
          ensureCameraVideo(cardRef, publication.track, publication);
          debugLog(`camera unmuted for ${participant.identity}, avatar restored`);
        }
      }
    });
  }
  if (LK.RoomEvent?.ActiveSpeakers) {
    newRoom.on(LK.RoomEvent.ActiveSpeakers, (speakers) => {
      if (ignoreStaleRoomEvent("active speakers")) return;
      activeSpeakerIds = new Set(speakers.map((p) => p.identity));
      lastActiveSpeakerEvent = performance.now();
      updateActiveSpeakerUi();
    });
  }
  if (LK.RoomEvent?.DataReceived) {
    newRoom.on(LK.RoomEvent.DataReceived, (payload, participant) => {
      if (ignoreStaleRoomEvent("data received")) return;
      if (participant && !isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom)) return;
      try {
        const text = new TextDecoder().decode(payload);
        const msg = JSON.parse(text);
        if (!msg || !msg.type) return;
        if (msg.type === "stream-activity") {
          receiveStreamActivity(msg, participant, newRoom);
        } else if (msg.type === "stream-activity-query" && msg.version === 1 && participant &&
                   !isScreenIdentity(participant.identity)) {
          broadcastStreamActivity(participant.identity);
        } else if (msg.type === "sound-play" && msg.soundId) {
          primeSoundboardAudio();
          playSoundboardSound(msg.soundId).catch(() => {});
          // Show toast with who triggered it and what sound
          if (msg.senderName && msg.soundName) {
            showToast(msg.senderName + " played " + msg.soundName, 2500);
          } else if (msg.senderName) {
            showToast(msg.senderName + " played a sound", 2500);
          }
        } else if (msg.type === "sound-added" && msg.sound) {
          upsertSoundboardSound(msg.sound);
        } else if (msg.type === "sound-updated" && msg.sound) {
          upsertSoundboardSound(msg.sound);
        } else if (msg.type === "request-reshare") {
          // Ignore remote re-share requests to avoid repeated user prompts.
          // We handle black frames locally via resubscribe + keyframe.
        } else if (msg.type === CHAT_MESSAGE_TYPE || msg.type === CHAT_FILE_TYPE) {
          handleIncomingChatData(payload, participant);
        } else if (msg.type === "chat-delete" && msg.id) {
          var delIdx = chatHistory.findIndex(function(m) { return m.id === msg.id; });
          if (delIdx !== -1) chatHistory.splice(delIdx, 1);
          var delEl = chatMessages?.querySelector('[data-msg-id="' + CSS.escape(msg.id) + '"]');
          if (delEl) delEl.remove();
        } else if (msg.type === "jam-started" && msg.host) {
          if (typeof showJamToast === "function") showJamToast(msg.host + " started a Jam Session!");
          if (typeof handleJamDataMessage === "function") handleJamDataMessage(msg);
        } else if (msg.type === "jam-stopped") {
          if (typeof showJamToast === "function") showJamToast("Jam Session ended");
          if (typeof handleJamDataMessage === "function") handleJamDataMessage(msg);
          if (typeof stopJamAudioStream === "function") stopJamAudioStream();
        } else if (msg.type === "device-id" && msg.identityBase && msg.deviceId) {
          // Map remote participant's identity to their device ID (for chime/profile lookups)
          deviceIdByIdentity.set(msg.identityBase, msg.deviceId);
          debugLog("[device-profile] mapped " + msg.identityBase + " -> " + msg.deviceId);
          participantCards.forEach((cardRef, ident) => {
            if (getIdentityBase(ident) === msg.identityBase) {
              updateAvatarDisplay(ident);
            }
          });
          // Pre-fetch their chime buffers now that we know their device ID
          fetchChimeBuffer(msg.deviceId, "enter").catch(function() {});
          fetchChimeBuffer(msg.deviceId, "exit").catch(function() {});
        } else if (msg.type === "avatar-update" && msg.identityBase && msg.avatarUrl) {
          // Resolve relative paths through our own server URL
          var resolved = msg.avatarUrl.startsWith("/") ? apiUrl(msg.avatarUrl) : msg.avatarUrl;
          avatarUrls.set(msg.identityBase, resolved);
          // Update all cards that match this identity base
          participantCards.forEach((cardRef, ident) => {
            if (getIdentityBase(ident) === msg.identityBase) {
              updateAvatarDisplay(ident);
            }
          });
        } else if (msg.type === "bitrate-cap" && msg.version === 1 && msg.targetBitrateHigh) {
          handleBitrateCapRequest(msg, participant);
        } else if (msg.type === "bitrate-cap-ack" && msg.version === 1) {
          debugLog("[bitrate-ctrl] " + (msg.identity || "?") + " ack'd cap: " +
            Math.round((msg.appliedBitrateHigh || 0) / 1000) + "kbps");
          // Mark ack received on the controller for this publisher
          var ackCtrl = _pubBitrateControl.get(msg.identity);
          if (ackCtrl) ackCtrl.ackReceived = true;
        } else if (msg.type === "pg13-mode") {
          var wasActive = pg13ModeActive;
          applyPg13Ui(!!msg.enabled);
          if (msg.sync) {
            // Sync message from existing participant — subtle toast, no speech, dedup
            if (!wasActive && msg.enabled) {
              showToast("PG-13 Mode is active in this room", 4000);
            }
          } else {
            // Manual toggle — full announcement
            announcePg13(!!msg.enabled);
            showToast((msg.senderName || "Someone") + (msg.enabled ? " enabled" : " disabled") + " PG-13 Mode", 4000);
          }
        } else if (msg.type === "pg13-query") {
          // New joiner is asking for PG-13 state — respond if active
          if (pg13ModeActive && participant) {
            var enc = new TextEncoder();
            room.localParticipant.publishData(
              enc.encode(JSON.stringify({ type: "pg13-mode", enabled: true, sync: true })),
              { reliable: true, destinationIdentities: [participant.identity] }
            );
          }
        }
      } catch {
        // ignore
      }
    });
  }
  if (LK.RoomEvent?.LocalTrackPublished) {
    newRoom.on(LK.RoomEvent.LocalTrackPublished, (publication) => {
      if (ignoreStaleRoomEvent("local track published")) return;
      const local = room.localParticipant;
      if (!local || !publication) return;
      updatePublisherMicrophoneState(publication, local, true);
      const source = publication.source;
      if (publication.track?.kind === "video" && source === LK.Track.Source.ScreenShare) {
        localScreenTrackSid = publication.trackSid || "";
        const element = publication.track.attach();
        element._lkTrack = publication.track;
        const label = `${name} (Screen)`;
        const tile = addScreenTile(label, element, publication.trackSid);
        const localIdentity = local.identity;
        tile.dataset.identity = localIdentity;
        stampScreenTileGeneration(tile, publication, localIdentity, local, publication.track, newRoom);
        screenTileByIdentity.set(localIdentity, tile);
        if (publication.trackSid) {
          registerScreenTrack(
            publication.trackSid,
            publication,
            tile,
            localIdentity,
            local,
            publication.track,
            newRoom
          );
        }
        setParticipantScreenWatchAvailable(localIdentity, true);
      } else if (publication.track?.kind === "video" && source === LK.Track.Source.Camera) {
        ensureCameraVideo(ensureParticipantCard(local, true), publication.track, publication);
      } else if (publication.track?.kind === "audio") {
        const state = participantState.get(local.identity);
        if (!state) return;
        if (source === LK.Track.Source.ScreenShareAudio) {
          if (LK?.createAudioAnalyser && !state.screenAnalyser) {
            state.screenAnalyser = LK.createAudioAnalyser(publication.track);
          }
        } else {
          if (LK?.createAudioAnalyser && !state.micAnalyser) {
            state.micAnalyser = LK.createAudioAnalyser(publication.track);
          }
        }
      }
      reconcileLocalPublishIndicators("local-track-published");
    });
  }
  if (LK.RoomEvent?.LocalTrackUnpublished) {
    newRoom.on(LK.RoomEvent.LocalTrackUnpublished, (publication) => {
      if (ignoreStaleRoomEvent("local track unpublished")) return;
      const localParticipant = room?.localParticipant;
      if (localParticipant) updatePublisherMicrophoneState(publication, localParticipant, false);
      const source = publication.source;
      if (publication.track?.kind === "video" && source === LK.Track.Source.ScreenShare) {
        removeScreenTile(publication.trackSid);
        unregisterScreenTrack(publication.trackSid);
        if (publication.trackSid === localScreenTrackSid) {
          localScreenTrackSid = "";
        }
        // Remove the local Stage-view action when the share itself ends.
        const localId = room?.localParticipant?.identity;
        if (localId) {
          hiddenScreens.delete(localId);
          screenTileByIdentity.delete(localId);
          setParticipantScreenWatchAvailable(localId, false);
        }
      } else if (source === LK.Track.Source.Camera) {
        const localIdentity = room?.localParticipant?.identity || "";
        if (!isCurrentCameraParticipantGeneration(localIdentity, localParticipant, newRoom)) {
          debugLog("[camera-stage] ignored stale local camera unpublish for " + localIdentity);
          return;
        }
        // LocalTrackUnpublished may arrive after a replacement publication was
        // announced but before its track is attached. Remove only the old
        // generation and preserve the viewer's Stage intent across that gap.
        var replacementLocalCamera = getRemainingCameraPublicationState(
          localParticipant,
          publication
        );
        cancelCameraClearTimer(localIdentity);
        if (replacementLocalCamera.publication) {
          removeCameraVisualGeneration(localIdentity, publication, { clearIntent: false });
          if (replacementLocalCamera.track) {
            setParticipantCameraStageAvailable(localIdentity, true);
            ensureCameraVideo(
              ensureParticipantCard(localParticipant, true),
              replacementLocalCamera.track,
              replacementLocalCamera.publication
            );
          } else {
            setParticipantCameraStageAvailable(localIdentity, false);
          }
          debugLog("[camera-stage] preserved replacement local camera for " + localIdentity);
          return;
        }
        removeCameraVisualGeneration(localIdentity, publication, { clearIntent: true });
        setParticipantCameraStageAvailable(localIdentity, false);
      } else if (publication.track?.kind === "audio") {
        const local = room?.localParticipant;
        if (!local) return;
        const state = participantState.get(local.identity);
        if (!state) return;
        if (source === LK.Track.Source.ScreenShareAudio) {
          if (state.screenAnalyser?.cleanup) state.screenAnalyser.cleanup();
          state.screenAnalyser = null;
        } else {
          if (state.micAnalyser?.cleanup) state.micAnalyser.cleanup();
          state.micAnalyser = null;
        }
      }
      reconcileLocalPublishIndicators("local-track-unpublished");
    });
  }

  // Fetch ICE server config (STUN + TURN credentials) from control plane
  var iceServers = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ];
  try {
    var iceResp = await fetch(controlUrl + "/v1/ice-servers", {
      headers: { Authorization: "Bearer " + adminToken },
    });
    if (iceResp.ok) {
      var iceData = await iceResp.json();
      if (iceData.iceServers) iceServers = iceData.iceServers;
      debugLog("[ice] fetched " + iceServers.length + " ICE servers from control plane");
    } else {
      debugLog("[ice] /v1/ice-servers returned " + iceResp.status + ", using STUN-only fallback");
    }
  } catch (e) {
    debugLog("[ice] failed to fetch ICE config, using STUN-only fallback");
  }

  var rtcConfig = { iceServers: iceServers };
  if (forceAndroidFirefoxRelay) {
    rtcConfig.iceTransportPolicy = "relay";
    debugLog("[android-firefox-room-recovery] forcing TURN relay for connected-media recovery");
  }
  await newRoom.connect(sfuUrl, accessToken, {
    autoSubscribe: !isPhoneSessionStabilityEnabled(),
    rtcConfig: rtcConfig,
  });
  if (seq !== connectSequence) {
    newRoom._echoExpectedDisconnect = true;
    newRoom.disconnect();
    return;
  }

  // New room is connected — NOW disconnect old room and swap
  // Transfer phone wake-lock ownership before the old Room emits its terminal
  // disconnect so a fast room switch does not briefly permit the screen to sleep.
  phoneWakeLockManager?.setRoom?.(newRoom);
  if (hadOldRoom && oldRoom) {
    oldRoom._echoExpectedDisconnect = true;
    if (oldRoom._echoRecoveryDisconnect !== true) oldRoom.disconnect();
    clearMedia();
    clearSoundboardState();
    hiddenScreens.clear();
    watchedScreens.clear();
  }
  room = newRoom;
  phoneScreenVideoBudget?.beginRoom?.(newRoom);
  phoneAudioPlaybackRecovery?.setRoom?.(newRoom);
  phoneWakeLockManager?.setRoom?.(newRoom);
  // Commit credentials only after the SFU connection and room swap succeed. A
  // failed or superseded switch must keep the old room's participant token so
  // heartbeat, Jam, chat, and native-presenter requests remain authenticated.
  window.EchoWebDiagnosticsRuntime?.credentialBoundary?.(hadOldRoom || !!currentAccessToken);
  newRoom._echoDiagnosticsCommitted = true;
  window.EchoWebDiagnosticsRuntime?.recordConnectionState?.("connected", null);
  currentAccessToken = window.EchoRoomSwitchState &&
    typeof window.EchoRoomSwitchState.commitConnectedAccessToken === "function"
    ? window.EchoRoomSwitchState.commitConnectedAccessToken(tokenCache, roomId, accessToken)
    : accessToken;
  if (!window.EchoRoomSwitchState ||
      typeof window.EchoRoomSwitchState.commitConnectedAccessToken !== "function") {
    tokenCache.delete(roomId);
  }
  commitConnectedParticipantToken({
    controlUrl: controlUrl,
    roomId: roomId,
    identity: identity,
    name: name,
    token: currentAccessToken,
  });
  _connectedRoomName = currentRoomName; // Heartbeat now safe to report this room
  // Recreate local participant card immediately so it's first in the list
  ensureParticipantCard({ identity: localIdentity, name }, true);
  startMediaReconciler();
  startRoomAudioWithRecovery(room).catch(() => {});

  // ── HIGH PRIORITY: Re-enable mic ASAP so users aren't muted after room switch ──
  // On first connect we need ensureDevicePermissions; on room switch we already have it.
  if (roomSwitchState && roomSwitchState.forceConnected) {
    roomSwitchState.forceConnected(roomId);
    currentRoomName = roomSwitchState.snapshot().activeRoomName;
  } else {
    currentRoomName = roomId;
  }
  setPublishButtonsEnabled(!switchingRoom);
  // Show dashboard button for all connected users
  var dashBtn = document.getElementById("open-admin-dash");
  if (dashBtn) dashBtn.classList.remove("hidden");
  reconcileLocalPublishIndicators("post-connect");
  recoverNativeScreenShare(newRoom).catch(function(error) {
    debugLog('[screen-share] recovery failed: ' + (error.message || error));
  });
  if (restoreMicAfterConnect) {
    // Room switch: mic was already on, re-enable immediately without permission dance
    micEnabled = false; // reset so toggleMicOn proceeds
    toggleMicOn(true).catch((err) => {
      debugLog("[mic] room-switch re-enable failed: " + (err.message || err));
    });
  } else if (preserveDisabledMicAfterConnect) {
    // Android Firefox transport recovery must not turn on a mic the user had
    // muted. Generic room switches and first-connect behavior stay unchanged.
    micEnabled = false;
    syncDesiredMicToActual(false);
    renderPublishButtons();
    debugLog("[android-firefox-room-recovery] preserved muted microphone");
  } else {
    // First connect: go through full permission flow
    ensureDevicePermissions().then(() => refreshDevices()).then(() => {
      toggleMicOn().catch((err) => {
        debugLog("[mic] auto-enable failed: " + (err.message || err));
        setStatus("Mic failed to start — check permissions in System Settings", true);
      });
    }).catch((err) => {
      debugLog("[devices] post-connect device setup failed: " + (err.message || err));
    });
  }

  // ── Attach existing remote participants ──
  const remoteList = room.remoteParticipants
    ? (typeof room.remoteParticipants.forEach === "function"
        ? Array.from(room.remoteParticipants.values ? room.remoteParticipants.values() : room.remoteParticipants)
        : Array.isArray(room.remoteParticipants) ? room.remoteParticipants : [])
    : [];
  remoteList.forEach((participant) => {
    if (participant.identity === "echo$transcriber") return;
    ensureParticipantCard(participant);
    attachParticipantTracks(participant);
    // Detect existing screen shares and expose the viewer-local Stage action.
    var pubs = getParticipantPublications(participant);
    pubs.forEach(function(pub) {
      patchScreenCompanionSource(pub, pub?.track, participant);
    });
    var hasScreen = pubs.some(function(pub) {
      return pub && pub.source === LK.Track.Source.ScreenShare;
    });
    if (hasScreen) {
      var effectiveIdentity = isScreenIdentity(participant.identity)
        ? getParentIdentity(participant.identity)
        : participant.identity;
      if (isPhoneSessionStabilityEnabled()) {
        setParticipantScreenWatchAvailable(effectiveIdentity, true);
      } else {
        // Auto-subscribe to existing screen shares — don't force opt-in for late joiners.
        // The Stage-view action remains available if they want to hide it later.
        startWatchingScreenIdentity(effectiveIdentity, "late-join");
      }
    }
  });
  if (isPhoneSessionStabilityEnabled()) {
    reconcilePhoneScreenVideoSubscriptions(newRoom);
  }
  // clearMedia() tears down old-Room lobby attachments. Refill only after the
  // destination Room is current and all of its existing participants attach.
  refreshActiveCameraLobbyForRoom(newRoom);
  // Retry existing participants — fast on room switch, full on first connect
  if (reuseAdmin) {
    // Room switch: single quick retry (ICE warm, tracks arrive fast)
    setTimeout(() => {
      remoteList.forEach((participant) => {
        if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom)) return;
        attachParticipantTracks(participant);
        resubscribeParticipantTracks(participant);
      });
    }, 300);
  } else {
    // First connect: full retry schedule for async track loading
    setTimeout(() => {
      remoteList.forEach((participant) => {
        if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom)) return;
        attachParticipantTracks(participant);
        resubscribeParticipantTracks(participant);
      });
    }, 500);
    setTimeout(() => {
      remoteList.forEach((participant) => {
        if (!isCurrentRoomParticipantGeneration(participant.identity, participant, newRoom)) return;
        attachParticipantTracks(participant);
        resubscribeParticipantTracks(participant);
      });
    }, 1500);
  }
  // ── Reconcile: use fast waves on room switch, full waves on first connect ──
  if (reuseAdmin) {
    scheduleReconcileWavesFast("room-switch");
  } else {
    scheduleReconcileWaves("post-connect");
  }
  startAudioMonitor();

  // Query existing participants for PG-13 state (data channel needs time to be ready)
  setTimeout(() => {
    if (!room || !room.localParticipant) return;
    var enc = new TextEncoder();
    room.localParticipant.publishData(
      enc.encode(JSON.stringify({ type: "pg13-query" })),
      { reliable: true }
    );
  }, 2000);

  // ── First-connect-only UI setup (skip on room switch) ──
  if (!reuseAdmin) {
    if (openSoundboardButton) openSoundboardButton.disabled = false;
    if (openCameraLobbyButton) openCameraLobbyButton.disabled = false;
    if (openChatButton) openChatButton.disabled = false;
    if (bugReportBtn) bugReportBtn.disabled = false;
    if (openJamButton) openJamButton.disabled = false;
    if (togglePg13Button) togglePg13Button.disabled = false;
    if (toggleRoomAudioButton) {
      toggleRoomAudioButton.disabled = false;
      setRoomAudioMutedState(false);
    }
    if (openSettingsButton) openSettingsButton.disabled = false;
    if (settingsDevicePanel && deviceActionsEl) {
      settingsDevicePanel.appendChild(deviceActionsEl);
      if (deviceStatusEl) settingsDevicePanel.appendChild(deviceStatusEl);
    }
    buildChimeSettingsUI();
    buildVersionSection();
    primeSoundboardAudio();
    initializeEmojiPicker();
    stopOnlineUsersPolling();
    connectBtn.disabled = true;
    disconnectBtn.disabled = false;
    disconnectTopBtn.disabled = false;
    roomListEl.classList.remove("hidden");
    connectPanel.classList.add("hidden");
    document.querySelector("header")?.classList.remove("portal-hidden");
    startUpdateCheckPolling();
  }

  // ── Every connect/switch: room-specific data ──
  loadSoundboardList().catch(() => {});
  loadChatHistory(roomId);
  startHeartbeat();
  window.EchoTranscribe?.notice(room.remoteParticipants?.has?.("echo$transcriber"));
  startRoomStatusPolling();
  refreshRoomList(controlUrl, adminToken, roomId).catch(() => {});
  setStatus(`Connected to ${roomId}`);
  logEvent("room-join", roomId + " as " + identity);
  if (typeof startBannerPolling === "function") startBannerPolling();
  // Start the inbound stats monitor unconditionally on room connect so the
  // capture-health POST loop fires for publishers alone in the room (not just
  // when a remote video tile triggers it from audio-routing.js). The monitor
  // is idempotent — startInboundScreenStatsMonitor() returns immediately if
  // already running, so this is safe even if audio-routing also starts it.
  if (typeof startInboundScreenStatsMonitor === "function") {
    startInboundScreenStatsMonitor();
  }

  // Load own avatar from device-keyed storage and broadcast to room
  {
    const identityBase = getIdentityBase(identity);
    // Try device-keyed storage first, then fall back to old name-keyed storage (migration)
    var savedAvatar = echoGet("echo-avatar-device");
    if (!savedAvatar) {
      // Migrate from old name-based key if it exists
      savedAvatar = echoGet("echo-avatar-" + identityBase);
      if (savedAvatar) {
        echoSet("echo-avatar-device", savedAvatar);
        debugLog("[device-profile] migrated avatar from echo-avatar-" + identityBase + " to echo-avatar-device");
      }
    }
    if (savedAvatar) {
      const relativePath = savedAvatar.startsWith("/") ? savedAvatar
        : savedAvatar.replace(/^https?:\/\/[^/]+/, "");
      const resolvedAvatar = apiUrl(relativePath);
      avatarUrls.set(identityBase, resolvedAvatar);
      updateAvatarDisplay(identity);
      // Faster broadcast on room switch (already primed), slower on first connect
      var avatarDelay = reuseAdmin ? 200 : 2000;
      setTimeout(() => broadcastAvatar(identityBase, relativePath), avatarDelay);
    }
    // One-time server-side avatar migration: copy from old identityBase key to deviceId key
    // Skip on mobile — binary fetches trigger Samsung download interceptor
    if (!reuseAdmin && !_isMobileDevice) {
      var _deviceId = getLocalDeviceId();
      (async function() {
        try {
          // Check if avatar exists on server under deviceId
          var checkRes = await fetch(apiUrl("/api/avatar/" + encodeURIComponent(_deviceId)), { method: "HEAD" });
          if (!checkRes.ok) {
            // No avatar under deviceId — check under old identityBase
            var oldRes = await fetch(apiUrl("/api/avatar/" + encodeURIComponent(identityBase)));
            if (oldRes.ok) {
              var blob = await oldRes.blob();
              // Re-upload under deviceId
              await fetch(apiUrl("/api/avatar/upload?identity=" + encodeURIComponent(_deviceId)), {
                method: "POST",
                headers: echoParticipantWriteHeaders({ "Content-Type": blob.type || "image/jpeg" }),
                body: blob
              });
              // Update local storage to point to new server path
              var newPath = "/api/avatar/" + encodeURIComponent(_deviceId) + "?t=" + Date.now();
              echoSet("echo-avatar-device", newPath);
              avatarUrls.set(identityBase, apiUrl(newPath));
              updateAvatarDisplay(identity);
              broadcastAvatar(identityBase, newPath);
              debugLog("[device-profile] migrated server avatar from " + identityBase + " to " + _deviceId);
            }
          }
          // Also migrate chimes: copy from old identityBase key to deviceId key
          var kinds = ["enter", "exit"];
          for (var ci = 0; ci < kinds.length; ci++) {
            var ck = kinds[ci];
            var chimeCheck = await fetch(apiUrl("/api/chime/" + encodeURIComponent(_deviceId) + "/" + ck), { method: "HEAD" });
            if (!chimeCheck.ok) {
              var oldChime = await fetch(apiUrl("/api/chime/" + encodeURIComponent(identityBase) + "/" + ck));
              if (oldChime.ok) {
                var chimeBlob = await oldChime.blob();
                await fetch(apiUrl("/api/chime/upload?identity=" + encodeURIComponent(_deviceId) + "&kind=" + ck), {
                  method: "POST",
                  headers: echoParticipantWriteHeaders({ "Content-Type": chimeBlob.type || "audio/mpeg" }),
                  body: chimeBlob
                });
                debugLog("[device-profile] migrated server chime " + ck + " from " + identityBase + " to " + _deviceId);
              }
            }
          }
        } catch (e) {
          debugLog("[device-profile] server profile migration error: " + (e.message || e));
        }
      })();
    }
    // Broadcast device ID so other participants can map identity -> device for chime lookups
    var deviceIdDelay = reuseAdmin ? 100 : 1500;
    setTimeout(() => {
      if (room !== newRoom) return;
      broadcastDeviceId();
      requestStreamActivities();
    }, deviceIdDelay);
  }

  // ── Fast room switching: prefetch tokens then pre-warm connections ──
  setTimeout(() => {
    prefetchRoomTokens().then(() => {
      setTimeout(() => prewarmRooms(), 500);
    });
  }, 1000);

  // Pre-fetch chime audio buffers for all current room participants so playback is instant
  setTimeout(() => prefetchChimeBuffersForRoom(), 500);

}

async function connect() {
  // CRITICAL: Prime and MAINTAIN autoplay permission by playing a continuous silent audio loop
  // This keeps the browser's autoplay permission active indefinitely
  // This MUST happen IMMEDIATELY while we still have the user gesture from the button click
  // Also prime soundboard AudioContext NOW (user gesture) so remote sound-play events work
  getSoundboardContext();
  if (typeof primeChimeAudio === "function") primeChimeAudio();
  try {
    // Create a silent audio loop to maintain autoplay permission
    const audioContext = new (window.AudioContext || window.webkitAudioContext)();
    const oscillator = audioContext.createOscillator();
    const gainNode = audioContext.createGain();

    oscillator.connect(gainNode);
    gainNode.connect(audioContext.destination);
    gainNode.gain.value = 0; // Silent
    oscillator.start();

    debugLog('Autoplay permission maintained with silent audio loop');

    // Also prime video autoplay with a canvas stream
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d');
    ctx.fillRect(0, 0, 1, 1);
    const stream = canvas.captureStream(1);

    const dummyVideo = document.createElement('video');
    dummyVideo.srcObject = stream;
    dummyVideo.muted = true;
    dummyVideo.playsInline = true;
    await dummyVideo.play();

    debugLog('Autoplay primed successfully within user gesture');

    // Keep the dummy video playing in the background to maintain permission
    dummyVideo.style.position = 'fixed';
    dummyVideo.style.width = '1px';
    dummyVideo.style.height = '1px';
    dummyVideo.style.opacity = '0';
    dummyVideo.style.pointerEvents = 'none';
    document.body.appendChild(dummyVideo);

    // CRITICAL: Store reference globally so videos can check if autoplay is primed
    window._autoplayPrimed = true;
    window._dummyVideo = dummyVideo;

    // CRITICAL: Add global interaction handler to enable videos on ANY page interaction
    // This captures clicks, touches, keyboard - any user gesture enables all videos
    window._pausedVideos = new Set();
    const enableAllMedia = async () => {
      if (isPhoneSessionStabilityEnabled() && phoneAudioPlaybackRecovery) {
        await phoneAudioPlaybackRecovery.recover(room);
        return;
      }
      if (!window._pausedVideos || window._pausedVideos.size === 0) {
        // Still try room.startAudio() on any interaction even without paused media
        try { room?.startAudio?.(); } catch {}
        return;
      }

      debugLog(`User interaction detected - enabling ${window._pausedVideos.size} paused media elements`);

      const elements = Array.from(window._pausedVideos);
      window._pausedVideos.clear();
      hideRefreshButton();

      // Resume LiveKit audio context first
      try { room?.startAudio?.(); } catch {}

      for (const el of elements) {
        if (el && el.paused && el.isConnected) {
          try {
            await el.play();
            const kind = el.tagName === "AUDIO" ? "audio" : "video";
            debugLog(`Enabled ${kind} ${el._lkTrack?.sid || 'unknown'} via user interaction`);
          } catch (e) {
            const kind = el.tagName === "AUDIO" ? "audio" : "video";
            debugLog(`Still failed to enable ${kind} ${el._lkTrack?.sid || 'unknown'}: ${e.message}`);
          }
        }
      }
    };

    // Remove old listeners before adding new ones (prevents accumulation on reconnect)
    if (window._enableAllMedia) {
      const oldHandler = window._enableAllMedia;
      ['click', 'touchstart', 'keydown', 'mousedown'].forEach(event => {
        document.removeEventListener(event, oldHandler, { capture: true });
      });
    }

    // Make enableAllMedia globally accessible for the refresh button
    window._enableAllMedia = enableAllMedia;

    // Listen for ANY interaction on the page (persistent - handles late-joining participants)
    const interactionEvents = ['click', 'touchstart', 'keydown', 'mousedown'];
    interactionEvents.forEach(event => {
      document.addEventListener(event, enableAllMedia, { capture: true });
    });
  } catch (e) {
    debugLog('WARNING: Failed to prime autoplay: ' + e.message);
    window._autoplayPrimed = false;
  }

  // CRITICAL: Wait a moment for autoplay permission to fully settle before connecting
  await new Promise(resolve => setTimeout(resolve, 100));

  normalizeUrls();
  unlockAudio();
  const controlUrl = controlUrlInput.value.trim();
  const sfuUrl = sfuUrlInput.value.trim();
  const name = nameInput.value.trim() || "Viewer";
  if (nameInput) echoSet(REMEMBER_NAME_KEY, name);
  if (passwordInput) echoSet(REMEMBER_PASS_KEY, passwordInput.value);
  const roomName = currentRoomName || "main";
  const identity = buildIdentity(name);
  if (identityInput) {
    identityInput.value = identity;
  }

  try {
    await connectToRoom({ controlUrl, sfuUrl, roomId: roomName, identity, name, reuseAdmin: false });
  } catch (err) {
    window.EchoWebDiagnosticsRuntime?.recordConnectionState?.("failed", err?.name);
    setStatus(err.message || "Connect failed", true);
    // Show password field so user can re-enter credentials
    var pwField = document.getElementById("password-field");
    if (pwField) pwField.classList.remove("hidden");
  }
}

async function stopSharingBeforeRoomDisconnect(ownerRoom) {
  if (!ownerRoom || room !== ownerRoom) return false;
  try {
    // This cancels pending starts and waits for both native capture backends,
    // native audio, browser sources, and publications to finish stopping.
    await stopScreenShareManual();
  } catch (error) {
    if (room === ownerRoom) {
      setStatus(error.message || "Screen sharing could not be fully stopped", true);
      showToast(error.message || "Screen sharing could not be fully stopped", 8000);
    }
    throw error;
  }
  return room === ownerRoom;
}

async function disconnect() {
  if (!room) return;
  const disconnectingRoom = room;
  androidFirefoxRoomDisconnectRecovery?.cancel(room);
  // Invalidate any in-flight connect/switch attempts (#67)
  connectSequence++;
  // Keep the session and retry controls until native capture actually stops.
  // A replacement Room that arrives during shutdown owns its own UI/state.
  if (!await stopSharingBeforeRoomDisconnect(disconnectingRoom)) return;
  sendLeaveNotification();
  stopHeartbeat();
  stopRoomStatusPolling();
  // Clear update-check polling timer (#37)
  if (_updateCheckTimer) { clearInterval(_updateCheckTimer); _updateCheckTimer = null; }
  // Clean up canvas pipeline before disconnecting
  if (window._canvasFrameWorker) {
    try { window._canvasFrameWorker.postMessage("stop"); window._canvasFrameWorker.terminate(); } catch {}
    window._canvasFrameWorker = null;
  }
  if (window._canvasRafId) { cancelAnimationFrame(window._canvasRafId); window._canvasRafId = null; }
  if (window._canvasOffVideo) { window._canvasOffVideo.pause(); window._canvasOffVideo.srcObject = null; window._canvasOffVideo = null; }
  if (window._canvasPipeEl) { window._canvasPipeEl.remove(); window._canvasPipeEl = null; }
  disableNoiseCancellation();
  phoneWakeLockManager?.clearRoom?.(disconnectingRoom);
  phoneAudioPlaybackRecovery?.clearRoom?.(disconnectingRoom);
  phoneScreenVideoBudget?.clearRoom?.(disconnectingRoom);
  disconnectingRoom._echoExpectedDisconnect = true;
  disconnectingRoom.disconnect();
  if (room === disconnectingRoom) room = null;
  cleanupPrewarmedRooms(); // Clean up pre-warmed connections and token cache
  clearMedia();
  clearSoundboardState();
  clearConnectedParticipantToken();
  currentAccessToken = "";
  if (openSoundboardButton) openSoundboardButton.disabled = true;
  if (openCameraLobbyButton) openCameraLobbyButton.disabled = true;
  if (openChatButton) openChatButton.disabled = true;
  if (bugReportBtn) bugReportBtn.disabled = true;
  if (openJamButton) openJamButton.disabled = true;
  if (togglePg13Button) togglePg13Button.disabled = true;
  applyPg13Ui(false);
  if (typeof cleanupJam === "function") cleanupJam();
  _latestScreenStats = null;
  if (toggleRoomAudioButton) toggleRoomAudioButton.disabled = true;
  if (openSettingsButton) openSettingsButton.disabled = true;
  if (deviceActionsEl && deviceActionsHome) {
    deviceActionsHome.appendChild(deviceActionsEl);
  }
  if (deviceStatusEl && deviceStatusHome) {
    deviceStatusHome.appendChild(deviceStatusEl);
  }
  if (typeof setSettingsPanelOpen === "function") setSettingsPanelOpen(false);
  else if (settingsPanel) settingsPanel.classList.add("hidden");
  connectBtn.disabled = false;
  disconnectBtn.disabled = true;
  disconnectTopBtn.disabled = true;
  roomListEl.classList.add("hidden");
  connectPanel.classList.remove("hidden");
  document.querySelector("header")?.classList.add("portal-hidden");
  startOnlineUsersPolling();
  setPublishButtonsEnabled(false);
  // Hide dashboard button and close panel on disconnect
  var dashBtn = document.getElementById("open-admin-dash");
  if (dashBtn) dashBtn.classList.add("hidden");
  if (_adminDashOpen) toggleAdminDash();
  micEnabled = false;
  syncDesiredMicToActual(false);
  camEnabled = false;
  screenEnabled = false;
  renderPublishButtons();
  setDeviceStatus("");
  setStatus("Disconnected");
}

// ── Connect/Disconnect button handlers ──
connectBtn.addEventListener("click", () => {
  connect().catch(() => {});
});

disconnectBtn.addEventListener("click", () => {
  disconnect().catch(() => {});
});

disconnectTopBtn.addEventListener("click", () => {
  disconnect().catch(() => {});
});

// ── Settings panel build (chime upload, noise cancellation) ──

function buildChimeSettingsUI() {
  debugLog("[settings] buildChimeSettingsUI called, panel exists: " + !!settingsDevicePanel);
  if (!settingsDevicePanel) { debugLog("[settings] NO settingsDevicePanel - aborting"); return; }

  var presenceToggle = document.getElementById("room-presence-chimes-toggle");
  if (presenceToggle) {
    presenceToggle.checked = echoGet("echo-room-presence-chimes") !== "0";
    presenceToggle.onchange = function() {
      echoSet("echo-room-presence-chimes", presenceToggle.checked ? "1" : "0");
      if (presenceToggle.checked) primeChimeAudio();
    };
  }

  // --- Noise Cancellation toggle ---
  var existingNc = document.getElementById("nc-settings-section");
  if (existingNc) existingNc.remove();

  var ncSection = document.createElement("div");
  ncSection.id = "nc-settings-section";
  ncSection.className = "chime-settings-section";

  var ncTitle = document.createElement("div");
  ncTitle.className = "chime-settings-title";
  ncTitle.textContent = "Noise Cancellation";
  ncSection.appendChild(ncTitle);

  var ncRow = document.createElement("div");
  ncRow.className = "nc-toggle-row";

  var ncLabel = document.createElement("span");
  ncLabel.className = "nc-toggle-label";
  ncLabel.textContent = "Enable Noise Cancellation";

  var ncBtn = document.createElement("button");
  ncBtn.type = "button";
  ncBtn.id = "nc-toggle-btn";
  var ncBlockedOnPlatform = typeof isNoiseCancellationBlockedForPlatform === "function"
    ? isNoiseCancellationBlockedForPlatform()
    : false;
  ncBtn.className = "nc-toggle-btn" + (!ncBlockedOnPlatform && noiseCancelEnabled ? " is-on" : "");
  ncBtn.textContent = !ncBlockedOnPlatform && noiseCancelEnabled ? "ON" : "OFF";
  ncBtn.disabled = ncBlockedOnPlatform;
  ncBtn.title = ncBlockedOnPlatform ? "Unavailable on macOS while microphone stability is being hardened" : "";

  ncBtn.addEventListener("click", async function() {
    if (ncBlockedOnPlatform) return;
    debugLog("[noise-cancel] Button clicked, was: " + noiseCancelEnabled + ", micEnabled: " + micEnabled + ", room: " + !!room);
    noiseCancelEnabled = !noiseCancelEnabled;
    debugLog("[noise-cancel] Now: " + noiseCancelEnabled);
    echoSet("echo-noise-cancel", noiseCancelEnabled ? "true" : "false");
    ncBtn.textContent = noiseCancelEnabled ? "ON" : "OFF";
    ncBtn.classList.toggle("is-on", noiseCancelEnabled);

    if (noiseCancelEnabled && micEnabled && room) {
      debugLog("[noise-cancel] Enabling RNNoise...");
      try {
        await enableNoiseCancellation();
        debugLog("[noise-cancel] RNNoise enable completed OK");
      } catch (err) {
        debugLog("[noise-cancel] RNNoise enable failed: " + (err.message || err));
        noiseCancelEnabled = false;
        echoSet("echo-noise-cancel", "false");
        ncBtn.textContent = "OFF";
        ncBtn.classList.remove("is-on");
        setStatus("Noise cancellation failed: " + (err.message || err), true);
      }
    } else if (!noiseCancelEnabled) {
      debugLog("[noise-cancel] Disabling RNNoise...");
      disableNoiseCancellation();
    } else {
      debugLog("[noise-cancel] Toggled ON but mic not active or no room - will activate when mic is enabled");
    }
  });

  ncRow.append(ncLabel, ncBtn);
  ncSection.appendChild(ncRow);

  var ncDesc = document.createElement("div");
  ncDesc.className = "nc-description";
  ncDesc.textContent = ncBlockedOnPlatform
    ? "Unavailable on macOS for now. Echo keeps the direct microphone path active for reliability."
    : "Reduces background noise like fans, AC, and keyboard sounds.";
  ncSection.appendChild(ncDesc);

  // Suppression strength selector
  var ncLevelRow = document.createElement("div");
  ncLevelRow.className = "nc-level-row";
  var ncLevelLabel = document.createElement("span");
  ncLevelLabel.className = "nc-toggle-label";
  ncLevelLabel.textContent = "Suppression strength";
  var ncLevelBtns = document.createElement("div");
  ncLevelBtns.className = "nc-level-btns";
  ["Light", "Medium", "Strong"].forEach(function(label, idx) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nc-level-btn" + (ncSuppressionLevel === idx ? " is-active" : "");
    btn.textContent = label;
    btn.disabled = ncBlockedOnPlatform;
    btn.addEventListener("click", function() {
      if (ncBlockedOnPlatform) return;
      updateNoiseGateLevel(idx);
      ncLevelBtns.querySelectorAll(".nc-level-btn").forEach(function(b, i) {
        b.classList.toggle("is-active", i === idx);
      });
    });
    ncLevelBtns.appendChild(btn);
  });
  ncLevelRow.append(ncLevelLabel, ncLevelBtns);
  ncSection.appendChild(ncLevelRow);

  var ncLevelDesc = document.createElement("div");
  ncLevelDesc.className = "nc-description";
  ncLevelDesc.textContent = ncBlockedOnPlatform
    ? "The browser's normal microphone processing remains available."
    : "Light = AI denoise only. Medium/Strong adds a noise gate that mutes silence.";
  ncSection.appendChild(ncLevelDesc);

  settingsDevicePanel.appendChild(ncSection);
  debugLog("[settings] NC section appended, button id: " + ncBtn.id + ", button in DOM: " + ncBtn.isConnected);

  // --- Custom Sounds section ---
  var existing = document.getElementById("chime-settings-section");
  if (existing) existing.remove();

  var section = document.createElement("div");
  section.id = "chime-settings-section";
  section.className = "chime-settings-section";

  var title = document.createElement("div");
  title.className = "chime-settings-title";
  title.textContent = "Custom Sounds";
  section.appendChild(title);

  ["enter", "exit"].forEach(function(kind) {
    var row = document.createElement("div");
    row.className = "chime-upload-row";

    var label = document.createElement("label");
    label.className = "chime-label";
    label.textContent = kind === "enter" ? "Enter Sound" : "Exit Sound";

    var controls = document.createElement("div");
    controls.className = "chime-controls";

    var fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = "audio/mpeg,audio/wav,audio/ogg,audio/webm,audio/mp4,audio/aac,audio/flac,.mp3,.wav,.ogg,.webm,.m4a,.aac,.flac,.opus";
    fileInput.className = "hidden";

    var uploadBtn = document.createElement("button");
    uploadBtn.type = "button";
    uploadBtn.className = "chime-btn";
    uploadBtn.textContent = "Upload";

    var previewBtn = document.createElement("button");
    previewBtn.type = "button";
    previewBtn.className = "chime-btn chime-preview hidden";
    previewBtn.textContent = "Play";

    var removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "chime-btn chime-remove hidden";
    removeBtn.textContent = "Remove";

    var statusEl = document.createElement("span");
    statusEl.className = "chime-status";

    controls.append(fileInput, uploadBtn, previewBtn, removeBtn, statusEl);
    row.append(label, controls);
    section.appendChild(row);

    uploadBtn.addEventListener("click", function() { fileInput.click(); });

    fileInput.addEventListener("change", async function() {
      var file = fileInput.files[0];
      if (!file) return;
      if (file.size > 2 * 1024 * 1024) {
        statusEl.textContent = "Too large (max 2MB)";
        return;
      }
      statusEl.textContent = "Uploading...";
      try {
        // Infer MIME from extension if browser doesn't provide one
        var mime = file.type;
        if (!mime || mime === "application/octet-stream") {
          var ext = (file.name || "").split(".").pop().toLowerCase();
          var mimeMap = { mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", webm: "audio/webm", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", opus: "audio/ogg" };
          mime = mimeMap[ext] || "audio/mpeg";
        }
        var chimeKeys = (typeof getLocalChimeKeys === "function") ? getLocalChimeKeys() : [getLocalDeviceId()];
        var uploadError = "";
        for (var ki = 0; ki < chimeKeys.length; ki++) {
          var chimeKey = chimeKeys[ki];
          var res = await fetch(apiUrl("/api/chime/upload?identity=" + encodeURIComponent(chimeKey) + "&kind=" + kind), {
            method: "POST",
            headers: echoParticipantWriteHeaders({ "Content-Type": mime }),
            body: file
          });
          var data = await res.json().catch(function() { return {}; });
          if (!res.ok || !data || !data.ok) {
            uploadError = (data && data.error) || "Upload failed";
            break;
          }
          chimeBufferCache.delete(chimeKey + "-" + kind);
        }
        if (uploadError) {
          statusEl.textContent = uploadError;
        } else {
          statusEl.textContent = file.name;
          previewBtn.classList.remove("hidden");
          removeBtn.classList.remove("hidden");
        }
      } catch (e) {
        statusEl.textContent = "Upload error";
      }
      fileInput.value = "";
    });

    previewBtn.addEventListener("click", async function() {
      if (typeof primeChimeAudio === "function") primeChimeAudio();
      var chimeKeys = (typeof getLocalChimeKeys === "function") ? getLocalChimeKeys() : [getLocalDeviceId()];
      chimeKeys.forEach(function(chimeKey) {
        chimeBufferCache.delete(chimeKey + "-" + kind);
      });
      var buf = (typeof fetchFirstChimeBuffer === "function")
        ? await fetchFirstChimeBuffer(chimeKeys, kind)
        : await fetchChimeBuffer(chimeKeys[0], kind);
      if (buf) playCustomChime(buf);
    });

    removeBtn.addEventListener("click", async function() {
      var chimeKeys = (typeof getLocalChimeKeys === "function") ? getLocalChimeKeys() : [getLocalDeviceId()];
      try {
        for (var di = 0; di < chimeKeys.length; di++) {
          var chimeKey = chimeKeys[di];
          await fetch(apiUrl("/api/chime/delete"), {
            method: "POST",
            headers: echoParticipantWriteHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({ identity: chimeKey, kind: kind })
          });
          chimeBufferCache.delete(chimeKey + "-" + kind);
        }
        previewBtn.classList.add("hidden");
        removeBtn.classList.add("hidden");
        statusEl.textContent = "";
      } catch (e) {}
    });

    // Check if chime already exists
    (async function() {
      if (!room || !room.localParticipant) return;
      var chimeKeys = (typeof getLocalChimeKeys === "function") ? getLocalChimeKeys() : [getLocalDeviceId()];
      try {
        for (var hi = 0; hi < chimeKeys.length; hi++) {
          var chimeKey = chimeKeys[hi];
          var res = await fetch(apiUrl("/api/chime/" + encodeURIComponent(chimeKey) + "/" + kind), { method: "HEAD" });
          if (res.ok) {
            previewBtn.classList.remove("hidden");
            removeBtn.classList.remove("hidden");
            statusEl.textContent = "Custom sound set";
            break;
          }
        }
      } catch (e) {}
    })();
  });

  settingsDevicePanel.appendChild(section);
}
