/* =========================================================
   JAM SESSION — Communal Spotify listening for Echo Chamber
   Loaded AFTER app.js. Shares global scope with app.js.
   ========================================================= */

// === Globals ===
var _jamState = null;
var _jamPollTimer = null;
var _jamVolume = 50;
var _spotifyAuthState = null;
var _spotifyVerifier = null;
var _spotifyPollTimer = null;
var _jamInited = false;       // lazy init -- don't poll until panel opened once
var _bannerPollTimer = null;  // lightweight poll for now-playing banner (runs even if panel not open)

// WebSocket audio streaming
var _jamAudioWs = null;        // WebSocket connection
var _jamAudioCtx = null;       // AudioContext for playback
var _jamGainNode = null;       // GainNode for volume control
var _jamAudioAnalysisGraph = null; // Muted pre-gain branch for Echo Pulse
var _jamAudioStreamReady = false;
var _jamAudioVisualizerController = null;
var _jamAudioVisualizerDisabled = false;
var _jamNextPlayTime = 0;      // next scheduled buffer start time
var _jamReconnectTimer = null;
var _jamRejoinPromise = null;
var JAM_PROTOCOL_VERSION = 3;
var _jamContract = null;
var _jamListeningGeneration = null;
var _jamIsSourceHost = null;
var _jamSourceLocalControl = null;
var _jamSourceLocalControlPromise = null;
var _jamSourceLocalControlPending = false;
var _jamStartPending = false;
var _jamSourceLocalControlLegacy = false;
var _jamSourceLocalControlsBound = false;
var _friendPreviewEnabled = false;
var _friendPreviewControlsBound = false;
var _jamSourceLocalPollTimer = null;
var _jamRelayMuteNoticeShown = false;
var _jamStateRequestGate = (window.EchoJamSessionState && window.EchoJamSessionState.createLatestRequestGate)
  ? window.EchoJamSessionState.createLatestRequestGate()
  : (function() {
      var latestRequest = 0;
      return {
        begin: function() { latestRequest += 1; return latestRequest; },
        isCurrent: function(request) { return request === latestRequest; }
      };
    })();
var _jamSessionState = (window.EchoJamSessionState && window.EchoJamSessionState.createJamSessionState)
  ? window.EchoJamSessionState.createJamSessionState({ reconnectBaseMs: 500, reconnectMaxMs: 8000 })
  : null;

function ensureJamAudioVisualizer() {
  if (_jamAudioVisualizerDisabled) return null;
  if (_jamAudioVisualizerController) return _jamAudioVisualizerController;
  if (!window.EchoJamVisualizer || typeof window.EchoJamVisualizer.createJamVisualizerController !== "function") {
    return null;
  }
  try {
    _jamAudioVisualizerController = window.EchoJamVisualizer.createJamVisualizerController();
  } catch (error) {
    disableJamAudioVisualizer(error);
  }
  return _jamAudioVisualizerController;
}

function disableJamAudioVisualizer(error) {
  _jamAudioVisualizerDisabled = true;
  if (_jamAudioVisualizerController && typeof _jamAudioVisualizerController.destroy === "function") {
    try { _jamAudioVisualizerController.destroy(); } catch (_destroyError) {}
  }
  _jamAudioVisualizerController = null;
  var surface = document.getElementById("jam-audio-visualizer");
  if (surface) surface.hidden = true;
  if (typeof debugLog === "function") {
    debugLog("[jam] Echo Pulse disabled: " + ((error && error.message) || "visualizer failure"));
  }
}

function syncJamAudioVisualizer(nowPlaying) {
  if (_jamAudioVisualizerDisabled) return;
  if (!_jamInited && !_jamAudioVisualizerController) return;
  try {
    var controller = ensureJamAudioVisualizer();
    if (!controller) return;
    var current = nowPlaying === undefined
      ? (_jamState && _jamState.now_playing)
      : nowPlaying;
    controller.update({
      playing: !!(current && current.name && current.is_playing),
      streamReady: _jamAudioStreamReady,
      streamConnecting: !!_jamAudioWs || !!_jamReconnectTimer || !!_jamRejoinPromise,
      analyser: _jamAudioAnalysisGraph && _jamAudioAnalysisGraph.available
        ? _jamAudioAnalysisGraph.analyser
        : null,
      audioContext: _jamAudioCtx,
    });
  } catch (error) {
    disableJamAudioVisualizer(error);
  }
}

function pauseJamAudioVisualizer() {
  if (_jamAudioVisualizerController && typeof _jamAudioVisualizerController.pause === "function") {
    try { _jamAudioVisualizerController.pause(); } catch (error) { disableJamAudioVisualizer(error); }
  }
}

function destroyJamAudioVisualizer() {
  if (_jamAudioVisualizerController && typeof _jamAudioVisualizerController.destroy === "function") {
    try { _jamAudioVisualizerController.destroy(); } catch (_error) {}
  }
  _jamAudioVisualizerController = null;
}

function destroyJamAudioAnalysisGraph() {
  if (_jamAudioAnalysisGraph && typeof _jamAudioAnalysisGraph.destroy === "function") {
    try { _jamAudioAnalysisGraph.destroy(); } catch (_error) {}
  }
  _jamAudioAnalysisGraph = null;
}

function jamActorHeaders(participantToken) {
  return {
    "Authorization": "Bearer " + adminToken,
    "X-Echo-Participant-Token": participantToken === undefined ? currentAccessToken : participantToken,
    "Content-Type": "application/json"
  };
}

function normalizeJamSourceLocalControl(value) {
  var input = value && typeof value === "object" ? value : {};
  return {
    is_source_host: input.is_source_host === true,
    takeover_enabled: input.takeover_enabled === true,
    monitor_enabled: input.monitor_enabled === true,
    takeover_active: input.takeover_active === true,
    agent_running: input.agent_running === true,
    target_device_name: typeof input.target_device_name === "string" ? input.target_device_name.trim() : "",
    last_error: typeof input.last_error === "string" ? input.last_error.trim() : ""
  };
}

function jamSourceLocalErrorMessage(error) {
  if (error && typeof error.message === "string" && error.message.trim()) return error.message.trim();
  var message = String(error || "Unknown native control error").trim();
  return message || "Unknown native control error";
}


function isRealJamSourceHost() {
  return !!_jamSourceLocalControl && _jamSourceLocalControl.is_source_host === true;
}

function isEffectiveJamSourceHost() {
  if (!isRealJamSourceHost()) {
    _friendPreviewEnabled = false;
    return false;
  }
  return !_friendPreviewEnabled;
}

function setFriendPreviewEnabled(enabled) {
  if (!isRealJamSourceHost()) {
    _friendPreviewEnabled = false;
  } else {
    _friendPreviewEnabled = enabled === true;
  }
  renderJamSourceLocalControl();
  renderJamSpotifySetup();
  renderJamLibrarySetup();
  if (_jamState) renderJamPanel();
  else applyFriendSpotifyStatusText();
}

function applyFriendSpotifyStatusText() {
  var statusEl = document.getElementById("jam-spotify-status");
  if (!statusEl || isEffectiveJamSourceHost()) return;
  var connected = !!_jamState && _jamState.spotify_connected === true;
  if (!connected) statusEl.textContent = "Host needs to connect Spotify";
}

function bindFriendPreviewControls() {
  if (_friendPreviewControlsBound) return;
  _friendPreviewControlsBound = true;
  document.querySelectorAll("[data-friend-preview-toggle]").forEach(function(button) {
    button.addEventListener("click", function() {
      if (!isRealJamSourceHost()) return;
      setFriendPreviewEnabled(true);
    });
  });
  document.querySelectorAll("[data-friend-preview-banner]").forEach(function(button) {
    button.addEventListener("click", function() {
      if (!isRealJamSourceHost()) return;
      setFriendPreviewEnabled(false);
    });
  });
}

function renderJamSourceLocalControl() {
  var state = _jamSourceLocalControl;
  var isSourceHost = !!state && state.is_source_host === true;
  var status = "Checking this PC…";
  var tone = "";

  if (isSourceHost) {
    var device = state.target_device_name || "Spotify on this PC";
    if (_jamSourceLocalControlPending) {
      status = "Saving this PC's Jam settings…";
    } else if (_jamSourceLocalControlLegacy) {
      status = "Echo update required for local Spotify controls";
      tone = "warning";
    } else if (state.last_error) {
      status = state.last_error;
      tone = "warning";
    } else if (state.takeover_active && !state.takeover_enabled) {
      status = "Stopping the Jam and returning Spotify to this PC...";
      tone = "warning";
    } else if (!state.takeover_enabled) {
      status = "Spotify control is off";
      tone = "warning";
    } else if (state.takeover_active) {
      status = "Echo is using " + device + (state.monitor_enabled ? " · local Jam monitor is enabled" : " · local Jam monitor is off");
      tone = "ready";
    } else if (!state.agent_running) {
      status = "Spotify control is starting…";
    } else {
      status = "Ready to use " + device + " when the Jam starts";
      tone = "ready";
    }
  }

  if (!isRealJamSourceHost()) _friendPreviewEnabled = false;
  var showSourceControls = isEffectiveJamSourceHost();

  document.querySelectorAll("[data-jam-source-local-card]").forEach(function(card) {
    card.hidden = !showSourceControls;
    card.classList.toggle("hidden", !showSourceControls);
  });
  document.querySelectorAll("[data-friend-preview-toggle]").forEach(function(button) {
    button.hidden = !showSourceControls;
  });
  document.querySelectorAll("[data-friend-preview-banner]").forEach(function(banner) {
    var showBanner = isRealJamSourceHost() && _friendPreviewEnabled;
    banner.hidden = !showBanner;
    banner.classList.toggle("hidden", !showBanner);
  });
  document.querySelectorAll("[data-jam-source-local-status]").forEach(function(el) {
    el.textContent = status;
    el.className = "jam-source-local-status" + (tone ? " " + tone : "");
  });
  document.querySelectorAll("[data-jam-source-takeover-toggle]").forEach(function(input) {
    input.checked = isSourceHost && state.takeover_enabled === true;
    input.disabled = !isSourceHost || _jamSourceLocalControlPending || _jamSourceLocalControlLegacy;
  });
  document.querySelectorAll("[data-jam-source-monitor-toggle]").forEach(function(input) {
    input.checked = isSourceHost && state.monitor_enabled === true;
    input.disabled = !isSourceHost || _jamSourceLocalControlPending || _jamSourceLocalControlLegacy;
  });
  document.querySelectorAll("[data-jam-source-local-error]").forEach(function(el) {
    var error = isSourceHost && state.last_error ? state.last_error : "";
    el.textContent = error;
    el.classList.toggle("hidden", !error);
  });
}

function currentJamRelayGain() {
  var roomMuted = typeof roomAudioMuted !== "undefined" && roomAudioMuted;
  var localControl = _jamSourceLocalControl || {
    is_source_host: _jamIsSourceHost === true,
    takeover_active: false,
    monitor_enabled: false
  };
  if (window.EchoJamSessionState &&
      typeof window.EchoJamSessionState.effectiveJamRelayGain === "function") {
    return window.EchoJamSessionState.effectiveJamRelayGain(_jamVolume, roomMuted, localControl);
  }
  if (localControl.is_source_host === true &&
      !(localControl.takeover_active === true && localControl.monitor_enabled === true)) {
    return 0;
  }
  return roomMuted ? 0 : (_jamVolume / 100);
}

function applyJamRelayGain() {
  if (_jamGainNode) _jamGainNode.gain.value = currentJamRelayGain();
}

function installJamRelayAudioRoutingHook() {
  if (typeof setRoomAudioMutedState !== "function" || setRoomAudioMutedState._jamSourceRelayAware) return;
  var originalSetRoomAudioMutedState = setRoomAudioMutedState;
  setRoomAudioMutedState = function(next) {
    var result = originalSetRoomAudioMutedState(next);
    // audio-routing.js owns the room-wide mute toggle. Re-apply the local
    // source monitor policy synchronously after it updates the shared gain.
    applyJamRelayGain();
    return result;
  };
  setRoomAudioMutedState._jamSourceRelayAware = true;
}

async function refreshJamSourceLocalControl(allowDuringMutation) {
  if (_jamSourceLocalControlPending && allowDuringMutation !== true) return _jamSourceLocalControl;
  if (_jamSourceLocalControlPromise) return _jamSourceLocalControlPromise;
  if (typeof tauriInvoke !== "function" || typeof hasTauriIPC !== "function" || !hasTauriIPC()) {
    _jamSourceLocalControl = normalizeJamSourceLocalControl(null);
    _jamIsSourceHost = false;
    _jamSourceLocalControlLegacy = false;
    renderJamSourceLocalControl();
    applyJamRelayGain();
    return _jamSourceLocalControl;
  }

  _jamSourceLocalControlPromise = tauriInvoke("get_jam_source_local_control")
    .then(function(value) {
      _jamSourceLocalControl = normalizeJamSourceLocalControl(value);
      _jamIsSourceHost = _jamSourceLocalControl.is_source_host;
      _jamSourceLocalControlLegacy = false;
      return _jamSourceLocalControl;
    })
    .catch(async function(error) {
      // A mixed desktop/viewer rollout must retain the old doubled-audio
      // protection even though the new switches cannot be used yet.
      var isSourceHost = false;
      try {
        isSourceHost = await tauriInvoke("is_jam_source_host") === true;
      } catch (_) {}
      _jamSourceLocalControl = normalizeJamSourceLocalControl({
        is_source_host: isSourceHost,
        last_error: isSourceHost ? "Update Echo to enable the source-PC Spotify controls." : ""
      });
      _jamIsSourceHost = isSourceHost;
      _jamSourceLocalControlLegacy = true;
      debugLog("[jam] could not read native source-PC controls: " + jamSourceLocalErrorMessage(error));
      return _jamSourceLocalControl;
    })
    .finally(function() {
      _jamSourceLocalControlPromise = null;
      renderJamSourceLocalControl();
      applyJamRelayGain();
    });
  return _jamSourceLocalControlPromise;
}

async function setJamSourceLocalControl(setting, enabled) {
  if (!_jamSourceLocalControl || !_jamSourceLocalControl.is_source_host || _jamSourceLocalControlPending) return;
  if (_jamSourceLocalControlPromise) await _jamSourceLocalControlPromise;
  var command = setting === "takeover"
    ? "set_jam_source_takeover_enabled"
    : "set_jam_source_monitor_enabled";
  var field = setting === "takeover" ? "takeover_enabled" : "monitor_enabled";
  var previous = _jamSourceLocalControl[field] === true;
  _jamSourceLocalControlPending = true;
  _jamSourceLocalControl[field] = enabled === true;
  _jamSourceLocalControl.last_error = "";
  renderJamSourceLocalControl();
  applyJamRelayGain();

  try {
    await tauriInvoke(command, { enabled: enabled === true });
    await refreshJamSourceLocalControl(true);
  } catch (error) {
    _jamSourceLocalControl[field] = previous;
    _jamSourceLocalControl.last_error = jamSourceLocalErrorMessage(error);
    debugLog("[jam] source-PC setting failed: " + _jamSourceLocalControl.last_error);
  } finally {
    _jamSourceLocalControlPending = false;
    renderJamSourceLocalControl();
    applyJamRelayGain();
  }
}

function bindJamSourceLocalControls() {
  if (_jamSourceLocalControlsBound) return;
  _jamSourceLocalControlsBound = true;
  bindFriendPreviewControls();
  document.querySelectorAll("[data-jam-source-takeover-toggle]").forEach(function(input) {
    input.addEventListener("change", function() {
      setJamSourceLocalControl("takeover", input.checked);
    });
  });
  document.querySelectorAll("[data-jam-source-monitor-toggle]").forEach(function(input) {
    input.addEventListener("change", function() {
      setJamSourceLocalControl("monitor", input.checked);
    });
  });
}

function initJamSourceLocalControlUi() {
  installJamRelayAudioRoutingHook();
  bindJamSourceLocalControls();
  var initialControl = refreshJamSourceLocalControl();
  // This PC can be taken over while the viewer is sitting at the login portal.
  // Keep the local-only status truthful without depending on Echo room polling.
  Promise.resolve(initialControl).then(function(state) {
    if (state && state.is_source_host && !_jamSourceLocalPollTimer) {
      _jamSourceLocalPollTimer = setInterval(refreshJamSourceLocalControl, 2000);
    }
  });
}

async function detectJamSourceHost() {
  var state = await refreshJamSourceLocalControl();
  return !!state && state.is_source_host === true;
}

function muteSourceHostRelayIfNeeded(listenerJoined) {
  var shouldMute = window.EchoJamSessionState &&
    typeof window.EchoJamSessionState.shouldMuteLocalRelay === "function"
    ? window.EchoJamSessionState.shouldMuteLocalRelay(
        _jamIsSourceHost,
        listenerJoined,
        !!_jamSourceLocalControl && _jamSourceLocalControl.takeover_active,
        !!_jamSourceLocalControl && _jamSourceLocalControl.monitor_enabled
      )
    : _jamIsSourceHost === true && listenerJoined !== false;
  applyJamRelayGain();
  if (!shouldMute) {
    _jamRelayMuteNoticeShown = false;
    return;
  }
  if (_jamRelayMuteNoticeShown) return;
  _jamRelayMuteNoticeShown = true;
  showJamToast(_jamSourceLocalControl && _jamSourceLocalControl.takeover_active
    ? "Local Jam audio is off — enable Hear Jam on this PC to listen here"
    : "Local Jam relay muted — Spotify is already playing on this PC");
}

function evaluateJamServerContract(state) {
  if (window.EchoJamSessionState && typeof window.EchoJamSessionState.evaluateJamContract === "function") {
    return window.EchoJamSessionState.evaluateJamContract(state);
  }

  // Fail closed when the state helper is missing or stale. A mixed viewer bundle
  // must never attempt a Jam against an API contract it cannot validate.
  return {
    expectedProtocol: JAM_PROTOCOL_VERSION,
    actualProtocol: null,
    compatible: false,
    compatibilityMessage: "Jam viewer assets are incomplete — reopen Echo after the server update",
    active: false,
    spotifyConnected: false,
    spotifyIsPlaying: false,
    playbackStopSupported: false,
    playlistSelectionSupported: false,
    skipReconciliationPending: false,
    sourceEnabled: false,
    sourceAvailabilityKnown: false,
    sourceStatus: "unknown",
    sourceReady: false,
    sourceControlReady: false,
    sourceTone: "error",
    sourceMessage: "Host source status is unavailable",
    sourceError: "",
    sourceLastFrameMs: null,
    sourcePeak: null,
    canStart: false,
    canJoin: false,
    canControl: false,
    canStopPlayback: false,
    canConfigure: false,
  };
}

function unavailableJamContract(message) {
  var contract = evaluateJamServerContract(null);
  if (window.EchoJamSessionState && typeof window.EchoJamSessionState.evaluateJamContract === "function") {
    contract.compatibilityMessage = message;
  }
  return contract;
}

function ensureJamSourceStatusElement() {
  var el = document.getElementById("jam-source-status");
  if (el) return el;
  var row = document.querySelector(".jam-spotify-row");
  if (!row || !row.parentNode) return null;
  el = document.createElement("div");
  el.id = "jam-source-status";
  el.className = "jam-source-status waiting";
  el.setAttribute("role", "status");
  el.style.cssText = "margin:6px 0 10px;font-size:12px;color:var(--muted,#94a3b8);";
  row.parentNode.insertBefore(el, row.nextSibling);
  return el;
}

function renderJamContractStatus() {
  var contract = _jamContract || evaluateJamServerContract(null);
  var reconciliationWarning = document.getElementById("jam-skip-reconciliation-warning");
  if (reconciliationWarning) {
    var reconciliationPending = contract.skipReconciliationPending === true;
    reconciliationWarning.hidden = !reconciliationPending;
    reconciliationWarning.textContent = reconciliationPending
      ? "Echo is confirming the last Skip with Spotify. Skip and queue changes are paused until that check finishes."
      : "";
  }

  var el = ensureJamSourceStatusElement();
  if (!el) return;

  var message = contract.compatible ? contract.sourceMessage : contract.compatibilityMessage;
  var tone = contract.compatible ? contract.sourceTone : "error";
  el.textContent = message;
  el.className = "jam-source-status " + tone;
  el.style.color = tone === "error"
    ? "var(--danger,#f87171)"
    : tone === "ready"
      ? "var(--success,#4ade80)"
      : tone === "warning"
        ? "var(--warning,#fbbf24)"
        : "var(--muted,#94a3b8)";

  var details = [];
  if (contract.sourceLastFrameMs !== null) details.push("last frame ms=" + contract.sourceLastFrameMs);
  if (contract.sourcePeak !== null) details.push("peak=" + contract.sourcePeak.toFixed(6));
  el.title = details.join(" · ");
}

function jamActionAllowed(action) {
  var contract = _jamContract || evaluateJamServerContract(null);
  if (!contract.compatible) {
    showJamError(contract.compatibilityMessage);
    return false;
  }
  if (action === "configure") return contract.canConfigure !== false;
  if (action === "start") {
    if (_jamStartPending) return false;
    if (!contract.canStart) {
      showJamError(contract.spotifyConnected ? contract.sourceMessage : "Connect Spotify before starting a Jam");
      return false;
    }
    return true;
  }
  if (action === "join") {
    if (!contract.canJoin) {
      showJamError(contract.active ? contract.sourceMessage : "No active Jam is available to join");
      return false;
    }
    return true;
  }
  if (action === "stopPlayback") {
    if (!contract.canStopPlayback) {
      var message = !contract.playbackStopSupported
        ? "Stop Music is unavailable — reopen Echo after the server update"
        : !contract.active
          ? "No active Jam is running"
          : !contract.spotifyConnected
            ? "Spotify is not connected"
            : "Stop Music is unavailable";
      showJamError(message);
      return false;
    }
    return true;
  }
  if (action === "end") {
    if (!contract.active) {
      showJamError("No active Jam is running");
      return false;
    }
    return true;
  }
  return contract.canControl;
}

function applyJamContractToControls() {
  var contract = _jamContract || evaluateJamServerContract(null);
  var connectBtn = document.getElementById("jam-connect-spotify");
  var libraryRefreshBtn = document.getElementById("jam-library-refresh-spotify");
  var startBtn = document.getElementById("jam-start-btn");
  var stopBtn = document.getElementById("jam-stop-music-btn");
  var endBtn = document.getElementById("jam-end-btn");
  var skipBtn = document.getElementById("jam-skip-btn");
  var searchInput = document.getElementById("jam-search-input");
  var importBtn = document.getElementById("jam-import-spotify");
  var playlistAddBtn = document.getElementById("jam-playlist-add-all");
  var playlistAddSelectedBtn = document.getElementById("jam-playlist-add-selected");

  var libraryAccess = jamSpotifyLibraryAccessState();
  if (connectBtn) connectBtn.disabled = !contract.compatible;
  if (libraryRefreshBtn) libraryRefreshBtn.disabled = _jamImportPending || !contract.compatible;
  if (startBtn) {
    startBtn.disabled = _jamStartPending || !contract.canStart;
    startBtn.title = contract.canStart
      ? "Start Jam"
      : !contract.compatible
        ? contract.compatibilityMessage
        : !contract.spotifyConnected
          ? "Connect Spotify first"
          : contract.sourceMessage;
  }
  if (stopBtn) {
    stopBtn.disabled = !contract.canStopPlayback;
    stopBtn.title = contract.canStopPlayback
      ? "Stops Spotify playback for everyone; the Jam stays open"
      : !contract.playbackStopSupported
        ? "Stop Music is unavailable until the server update is complete"
        : !contract.active
          ? "No active Jam is running"
          : !contract.spotifyConnected
            ? "Spotify is not connected"
            : "Stop Music is unavailable";
  }
  if (endBtn) {
    endBtn.disabled = !contract.compatible || !contract.active;
    endBtn.title = contract.compatible
      ? "Ends the Jam for everyone and clears its queue"
      : contract.compatibilityMessage;
  }
  if (skipBtn) skipBtn.disabled = !contract.canControl || !contract.active;
  if (searchInput) searchInput.disabled = !contract.compatible || !contract.spotifyConnected;
  if (importBtn) {
    importBtn.disabled = _jamImportPending || !contract.compatible ||
      !contract.spotifyConnected || libraryAccess === "required";
    importBtn.title = libraryAccess === "required"
      ? "Grant Spotify Library access before copying your saves"
      : _jamLibraryKnownEmpty === true
        ? "Copy your Spotify Liked Songs and saved playlists into Echo Favorites"
        : "Check Spotify for newly liked songs and saved playlists";
  }
  if (playlistAddBtn) playlistAddBtn.disabled = jamPlaylistQueuePending() || _jamPlaylistLoading ||
    !_jamPlaylist || !!_jamPlaylistAccessError || !contract.canControl ||
    (_jamPlaylistRadioSeed && !jamPlaylistSelectionAvailable());
  if (playlistAddSelectedBtn) playlistAddSelectedBtn.disabled = true;
  document.querySelectorAll(".jam-result-add, .jam-library-queue-btn, .jam-history-queue-btn").forEach(function(button) {
    button.disabled = jamTrackQueuePending() || !contract.canControl;
  });
  document.querySelectorAll(".jam-history-queue-btn").forEach(function(button) {
    var description = jamHistoryQueueActionTitle(contract);
    button.title = description;
    button.setAttribute("aria-description", description);
  });

  renderJamSpotifySetup();
  renderJamLibrarySetup();
  renderJamPlaylistSelectionControls();
  renderJamQueueRemovalControls((_jamState && _jamState.queue) || []);
  syncJamQueueInteractiveState();

  syncJamButtonsFromState();
}

function jamSpotifyLibraryAccessState() {
  if (!_jamState || _jamState.spotify_connected !== true) return "disconnected";
  if (_jamState.spotify_library_authorized === true) return "authorized";
  if (_jamState.spotify_library_authorized === false) return "required";
  return "unknown";
}

function renderJamSpotifySetup() {
  var contract = _jamContract || evaluateJamServerContract(_jamState);
  var reconnectRequired = contract.spotifyStartAuthorizationRequired === true;
  var guidance = document.getElementById("jam-spotify-start-guidance");
  if (guidance) {
    guidance.hidden = !reconnectRequired;
    var message = reconnectRequired
      ? "The Spotify host needs to reconnect once before Echo can start a song from idle. Choose Reconnect Spotify and use the same Premium account as the source PC. Allow playlist access so Echo can prepare the first song. Music already playing can keep going."
      : "";
    if (guidance.textContent !== message) guidance.textContent = message;
  }
  var connectBtn = document.getElementById("jam-connect-spotify");
  var showSpotifyAuth = isEffectiveJamSourceHost();
  if (guidance && reconnectRequired && !showSpotifyAuth) {
    var friendGuidance = "The Spotify host needs to reconnect once before Echo can start a song from idle. Music already playing can keep going.";
    if (guidance.textContent !== friendGuidance) guidance.textContent = friendGuidance;
  }
  if (connectBtn) {
    connectBtn.hidden = !showSpotifyAuth;
    connectBtn.style.display = showSpotifyAuth ? "" : "none";
    connectBtn.textContent = reconnectRequired
      ? "Reconnect Spotify"
      : contract.spotifyConnected ? "Refresh Spotify Access" : "Connect Spotify";
    connectBtn.title = reconnectRequired
      ? "The Spotify host must reconnect once to allow Jam to start playback from idle"
      : contract.spotifyConnected
        ? "Reauthorize the host Spotify account to refresh playback, playlist, and library permissions"
        : "Connect Spotify";
    connectBtn.disabled = !contract.compatible;
    if (reconnectRequired) connectBtn.setAttribute("aria-describedby", "jam-spotify-start-guidance");
    else connectBtn.removeAttribute("aria-describedby");
  }
}

function renderJamLibrarySetup() {
  var card = document.getElementById("jam-library-import-card");
  var refresh = document.getElementById("jam-library-refresh-spotify");
  var importButton = document.getElementById("jam-import-spotify");
  var copy = card && card.querySelector(".jam-library-import-copy");
  var title = copy && copy.querySelector("strong");
  var description = copy && copy.querySelector("p");
  var access = jamSpotifyLibraryAccessState();
  if (!card || !refresh || !importButton || !title || !description) return;

  var firstUse = access === "authorized" && _jamLibraryKnownEmpty === true;
  var compact = access === "authorized" && !firstUse;

  card.classList.toggle("needs-access", access === "required");
  card.classList.toggle("first-use", firstUse);
  card.classList.toggle("compact", compact);
  var showSpotifyAuth = isEffectiveJamSourceHost();
  refresh.hidden = access === "authorized" || !showSpotifyAuth;
  refresh.style.display = refresh.hidden ? "none" : "";
  importButton.hidden = access !== "authorized";
  importButton.classList.toggle("jam-primary-btn", firstUse);
  importButton.classList.toggle("jam-secondary-btn", !firstUse);
  refresh.textContent = access === "disconnected"
    ? "Connect Spotify"
    : access === "required"
      ? "Grant Spotify Library Access"
      : "Refresh Spotify Access";

  if (!showSpotifyAuth && access !== "authorized") {
    if (access === "disconnected") {
      title.textContent = "Spotify Library";
      description.textContent = "The host needs to connect Spotify before library sync is available.";
    } else {
      title.textContent = "Spotify Library access";
      description.textContent = "The host needs to refresh Spotify access before library sync is available.";
    }
  } else if (access === "required") {
    title.textContent = "Spotify Library access required";
    description.textContent = "Grant read access to copy your Liked Songs and saved playlists into shared Echo Favorites.";
  } else if (access === "disconnected") {
    title.textContent = "Connect your Spotify Library";
    description.textContent = "Connect Spotify to copy your Liked Songs and saved playlists into shared Echo Favorites.";
  } else if (firstUse) {
    title.textContent = "Bring in your Spotify saves";
    description.textContent = "Copy your Liked Songs and saved playlists into shared Echo Favorites.";
    importButton.textContent = "Copy Spotify saves";
  } else if (access === "authorized") {
    title.textContent = "Spotify saves";
    description.textContent = "Already saved more music in Spotify? Copy the new items into Echo Favorites.";
    importButton.textContent = "Check for new Spotify saves";
  } else {
    title.textContent = "Refresh Spotify Library access";
    description.textContent = "Refresh Spotify access before copying your Liked Songs and saved playlists into shared Echo Favorites.";
  }
}

function stopJamForCompatibilityFailure() {
  if (!_jamContract || _jamContract.compatible) return;
  resetLocalJamListening();
}

function resetLocalJamListening() {
  clearJamReconnectTimer();
  if (_jamSessionState && _jamSessionState.leaveSucceeded) {
    _jamSessionState.leaveSucceeded();
  }
  _jamListeningGeneration = null;
  stopJamAudioStream();
}

function reconcileJamListeningWithServer(nextState) {
  if (!_jamSessionState || !_jamSessionState.snapshot) return;
  var listener = _jamSessionState.snapshot();
  var hasListeningState = listener.desiredListening || listener.serverJoined ||
    listener.streamConnected || listener.streamConnecting || listener.pendingLeave;
  if (!hasListeningState) return;

  var shouldReset = window.EchoJamSessionState &&
    typeof window.EchoJamSessionState.shouldResetListeningForServerState === "function"
    ? window.EchoJamSessionState.shouldResetListeningForServerState(nextState, _jamListeningGeneration)
    : !nextState || nextState.active !== true ||
      (_jamListeningGeneration !== null && Number(nextState.generation) !== _jamListeningGeneration);
  if (shouldReset) {
    resetLocalJamListening();
  }
}

function syncJamButtonsFromState() {
  if (!_jamSessionState || !_jamSessionState.ui) return;
  var ui = _jamSessionState.ui();
  var contract = _jamContract || evaluateJamServerContract(null);
  var joinBtn = document.getElementById("jam-join-btn");
  var leaveBtn = document.getElementById("jam-leave-btn");
  if (joinBtn) {
    joinBtn.style.display = contract.active && ui.joinVisible ? "" : "none";
    joinBtn.disabled = !contract.canJoin;
    joinBtn.title = contract.compatible ? contract.sourceMessage : contract.compatibilityMessage;
  }
  if (leaveBtn) {
    leaveBtn.style.display = contract.active && ui.leaveVisible ? "" : "none";
    leaveBtn.disabled = !contract.compatible;
  }
}

function clearJamReconnectTimer() {
  if (_jamReconnectTimer) {
    clearTimeout(_jamReconnectTimer);
    _jamReconnectTimer = null;
  }
}

function scheduleJamReconnect(delayMs) {
  clearJamReconnectTimer();
  _jamReconnectTimer = setTimeout(async function() {
    _jamReconnectTimer = null;
    if (!_jamSessionState || !_jamSessionState.reconnectAttemptStarted || _jamRejoinPromise) return;
    var step = _jamSessionState.reconnectAttemptStarted();
    if (!step.shouldConnect) {
      syncJamButtonsFromState();
      return;
    }
    syncJamButtonsFromState();

    var rejoinPromise = restoreJamMembershipForReconnect();
    _jamRejoinPromise = rejoinPromise;
    try {
      if (await rejoinPromise) {
        if (_jamContract && _jamContract.canJoin) {
          startJamAudioStream();
        } else if (_jamSessionState && _jamSessionState.streamClosedTransient) {
          var notReady = _jamSessionState.streamClosedTransient("jam-contract-not-ready");
          syncJamButtonsFromState();
          if (notReady.shouldReconnect && (!_jamContract || _jamContract.compatible)) {
            scheduleJamReconnect(notReady.delayMs);
          }
        }
      } else if (_jamSessionState && _jamSessionState.streamClosedTransient) {
        var superseded = _jamSessionState.streamClosedTransient("membership-refresh-superseded");
        syncJamButtonsFromState();
        if (superseded.shouldReconnect && (!_jamContract || _jamContract.compatible)) {
          scheduleJamReconnect(superseded.delayMs);
        }
      }
    } catch (e) {
      debugLog("[jam] listener membership refresh failed: " + (e && e.message ? e.message : "request failed"));
      if (_jamSessionState && _jamSessionState.streamClosedTransient) {
        var failure = _jamSessionState.streamClosedTransient("membership-refresh-failed");
        syncJamButtonsFromState();
        if (failure.shouldReconnect && (!_jamContract || _jamContract.compatible)) {
          scheduleJamReconnect(failure.delayMs);
        }
      }
    } finally {
      if (_jamRejoinPromise === rejoinPromise) _jamRejoinPromise = null;
    }
  }, Math.max(0, delayMs || 0));
}

async function restoreJamMembershipForReconnect() {
  var generation = _jamListeningGeneration;
  var participantToken = currentAccessToken;
  var identity = room && room.localParticipant ? room.localParticipant.identity : "";
  var before = _jamSessionState && _jamSessionState.snapshot ? _jamSessionState.snapshot() : null;
  if (!before || !before.desiredListening || !before.serverJoined || before.pendingLeave) return false;

  var resp = await fetch(apiUrl("/api/jam/join"), {
    method: "POST",
    headers: jamActorHeaders(participantToken),
    body: JSON.stringify({ identity: identity, generation: generation })
  });
  if (!resp.ok) throw new Error("join-status-" + resp.status);

  var after = _jamSessionState && _jamSessionState.snapshot ? _jamSessionState.snapshot() : null;
  var shouldOpen = window.EchoJamSessionState &&
    typeof window.EchoJamSessionState.shouldOpenAudioAfterRejoin === "function"
    ? window.EchoJamSessionState.shouldOpenAudioAfterRejoin(
        after,
        generation,
        _jamListeningGeneration,
        participantToken === currentAccessToken
      )
    : !!after && after.desiredListening && after.serverJoined && !after.pendingLeave &&
      Number(generation) === Number(_jamListeningGeneration) && participantToken === currentAccessToken;
  if (shouldOpen && _jamSessionState.joinAccepted) {
    _jamSessionState.joinAccepted();
    syncJamButtonsFromState();
  }
  return shouldOpen;
}

function startPendingJamAudioIfNeeded() {
  if (_jamAudioWs || _jamReconnectTimer || _jamRejoinPromise || !_jamContract || !_jamContract.canJoin) return;
  if (!_jamSessionState || !_jamSessionState.snapshot) return;
  var listener = _jamSessionState.snapshot();
  // Only the first accepted join may open directly. Every transport reconnect
  // must refresh server membership immediately before opening its socket.
  if (listener.reconnectAttempt > 0) return;
  if (!listener.desiredListening || !listener.serverJoined || !listener.streamConnecting || listener.pendingLeave) return;
  startJamAudioStream();
}

// === HTML Escape ===
function escapeHtml(str) {
  if (!str) return "";
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// ──────────────────────────────────────────
// Panel Open / Close
// ──────────────────────────────────────────

function openJamPanel(opener) {
  var panel = document.getElementById("jam-panel");
  if (panel) {
    var handledByClubhouse = window.EchoClubhouseUtility &&
      window.EchoClubhouseUtility.open("jam", opener || document.activeElement);
    if (!handledByClubhouse) panel.classList.remove("hidden");
    initJam();
    syncJamAudioVisualizer();
  }
}

function closeJamPanel(options) {
  closeJamSongMenu(false);
  var panel = document.getElementById("jam-panel");
  if (!panel) return;
  var handledByClubhouse = window.EchoClubhouseUtility &&
    window.EchoClubhouseUtility.close("jam", options);
  if (!handledByClubhouse) panel.classList.add("hidden");
  pauseJamAudioVisualizer();
}

// ──────────────────────────────────────────
// Spotify OAuth PKCE
// ──────────────────────────────────────────

function generateRandomString(length) {
  var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  var arr = new Uint8Array(length);
  crypto.getRandomValues(arr);
  return Array.from(arr, function(b) { return chars[b % chars.length]; }).join("");
}

async function generateCodeChallenge(verifier) {
  var encoder = new TextEncoder();
  var data = encoder.encode(verifier);
  var digest = await crypto.subtle.digest("SHA-256", data);
  return btoa(String.fromCharCode.apply(null, new Uint8Array(digest)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function connectSpotify() {
  try {
    if (!jamActionAllowed("configure")) return;
    showJamStatus("Connecting to Spotify...");

    // Generate PKCE state + verifier
    _spotifyAuthState = generateRandomString(32);
    _spotifyVerifier = generateRandomString(128);
    var challenge = await generateCodeChallenge(_spotifyVerifier);

    // Tell server to prepare for this auth flow
    var initResp = await fetch(apiUrl("/api/jam/spotify-init"), {
      method: "POST",
      headers: { "Authorization": "Bearer " + adminToken, "Content-Type": "application/json" },
      body: JSON.stringify({ state: _spotifyAuthState, verifier: _spotifyVerifier, challenge: challenge })
    });

    if (!initResp.ok) {
      var errText = await initResp.text();
      showJamError("Spotify init failed: " + errText);
      return;
    }

    var initData = await initResp.json();
    var authUrl = initData.auth_url;

    if (!authUrl) {
      showJamError("No auth URL returned from server");
      return;
    }

    // Open Spotify auth in external browser
    if (typeof tauriInvoke === "function" && hasTauriIPC()) {
      try {
        await tauriInvoke("open_external_url", { url: authUrl });
      } catch (e) {
        window.open(authUrl, "_blank");
      }
    } else {
      window.open(authUrl, "_blank");
    }

    showJamStatus("Waiting for Spotify login...");

    // Poll for the auth code callback
    if (_spotifyPollTimer) clearInterval(_spotifyPollTimer);
    var pollCount = 0;
    var maxPolls = 90; // 3 minutes at 2s intervals
    _spotifyPollTimer = setInterval(async function() {
      pollCount++;
      if (pollCount > maxPolls) {
        clearInterval(_spotifyPollTimer);
        _spotifyPollTimer = null;
        showJamError("Spotify login timed out");
        return;
      }
      try {
        var codeResp = await fetch(apiUrl("/api/jam/spotify-code?state=" + encodeURIComponent(_spotifyAuthState)), {
          headers: { "Authorization": "Bearer " + adminToken }
        });
        if (!codeResp.ok) return; // not ready yet

        var codeData = await codeResp.json();
        if (!codeData.code) return;

        // Got the code! Exchange for token
        clearInterval(_spotifyPollTimer);
        _spotifyPollTimer = null;

        var tokenResp = await fetch(apiUrl("/api/jam/spotify-token"), {
          method: "POST",
          headers: { "Authorization": "Bearer " + adminToken, "Content-Type": "application/json" },
          body: JSON.stringify({ code: codeData.code, verifier: _spotifyVerifier })
        });

        if (tokenResp.ok) {
          showJamStatus("Spotify connected!");
          setTimeout(function() { showJamStatus(""); }, 3000);
          fetchJamState();
        } else {
          showJamError(await jamApiErrorMessage(tokenResp, "connect Spotify"));
        }
      } catch (e) {
        debugLog("[jam] spotify poll error: " + e);
      }
    }, 2000);

  } catch (e) {
    showJamError("Spotify connect error: " + e.message);
    debugLog("[jam] connectSpotify error: " + e);
  }
}

// ──────────────────────────────────────────
// Jam Controls
// ──────────────────────────────────────────

async function startJam() {
  if (_jamStartPending) return;
  try {
    if (!jamActionAllowed("start")) return;
    _jamStartPending = true;
    applyJamContractToControls();
    await detectJamSourceHost();
    var identity = room && room.localParticipant ? room.localParticipant.identity : "";
    debugLog("[jam] startJam requested");
    var resp = await fetch(apiUrl("/api/jam/start"), {
      method: "POST",
      headers: jamActorHeaders(),
      body: JSON.stringify({ identity: identity })
    });

    if (!resp.ok) {
      var errText = await resp.text();
      showJamError("Start failed: " + errText);
      return;
    }

    var startData = await resp.json().catch(function() { return {}; });
    muteSourceHostRelayIfNeeded(startData.listener_joined);

    // The server auto-joins the starter unless it explicitly says otherwise.
    // Mirror that transition before opening audio so host reconnect/backoff works.
    if (startData.listener_joined !== false && _jamSessionState) {
      var startGeneration = Number(startData.generation);
      _jamListeningGeneration = Number.isFinite(startGeneration) ? startGeneration : null;
      if (_jamSessionState.requestJoin) _jamSessionState.requestJoin();
      if (_jamSessionState.joinAccepted) _jamSessionState.joinAccepted();
      syncJamButtonsFromState();
    }

    // Broadcast jam-started via LiveKit data channel
    try {
      var hostName = room && room.localParticipant ? (room.localParticipant.name || room.localParticipant.identity) : "Host";
      var msg = JSON.stringify({ type: "jam-started", host: hostName });
      room.localParticipant.publishData(new TextEncoder().encode(msg), { reliable: true });
    } catch (e) {
      debugLog("[jam] data broadcast error: " + e);
    }

    // Host is auto-joined as listener — start audio stream
    // The start endpoint does not return the full v3 state contract. Refresh it
    // before opening audio so the connection never uses stale inactive state.
    // If this refresh fails, a later successful poll resumes the pending stream.
    await fetchJamState();
    startPendingJamAudioIfNeeded();
  } catch (e) {
    showJamError("Start jam error: " + e.message);
    debugLog("[jam] startJam error: " + e);
  } finally {
    _jamStartPending = false;
    applyJamContractToControls();
  }
}

async function stopJamPlayback() {
  var stopBtn = document.getElementById("jam-stop-music-btn");
  try {
    if (!jamActionAllowed("stopPlayback")) return;
    if (stopBtn) {
      stopBtn.disabled = true;
      stopBtn.textContent = "Stopping...";
    }
    var stopResp = await fetch(apiUrl("/api/jam/playback/stop"), {
      method: "POST",
      headers: jamActorHeaders(),
      body: JSON.stringify({ generation: _jamState && _jamState.generation })
    });
    if (!stopResp.ok) {
      var stopError = (await stopResp.text()).trim();
      showJamError("Stop Music failed" + (stopError
        ? ": " + stopError
        : " (status " + stopResp.status + ")"));
      return;
    }

    if (_jamState) {
      _jamState.spotify_is_playing = false;
      if (_jamState.now_playing) _jamState.now_playing.is_playing = false;
      _jamContract = evaluateJamServerContract(_jamState);
      renderJamPanel();
      updateNowPlayingBanner(_jamState);
    }
    showJamToast("Music stopped. The Jam is still open.");

    // Prompt other viewers to refresh immediately without resetting their
    // listener intent or closing the generation-scoped audio socket.
    try {
      var msg = JSON.stringify({ type: "jam-playback-stopped" });
      room.localParticipant.publishData(new TextEncoder().encode(msg), { reliable: true });
    } catch (e) {
      debugLog("[jam] data broadcast error: " + e);
    }

    await fetchJamState();
  } catch (e) {
    showJamError("Stop Music failed: " + e.message);
    debugLog("[jam] stopJamPlayback error: " + e);
  } finally {
    if (stopBtn) stopBtn.textContent = "Stop Music";
    applyJamContractToControls();
  }
}

async function endJam() {
  try {
    if (!jamActionAllowed("end")) return;
    var identity = room && room.localParticipant ? room.localParticipant.identity : "";
    var response = await fetch(apiUrl("/api/jam/stop"), {
      method: "POST",
      headers: jamActorHeaders(),
      body: JSON.stringify({
        identity: identity,
        generation: _jamState && _jamState.generation
      })
    });
    if (!response.ok) {
      if (response.status === 403) {
        showJamError("Only the participant who started this Jam can end it");
      } else {
        var detail = (await response.text()).trim();
        showJamError("End Jam failed" + (detail
          ? ": " + detail
          : " (status " + response.status + ")"));
      }
      return;
    }

    if (_jamSessionState && _jamSessionState.leaveSucceeded) {
      _jamSessionState.leaveSucceeded();
      syncJamButtonsFromState();
    }
    _jamListeningGeneration = null;
    stopJamAudioStream();
    try {
      var message = JSON.stringify({ type: "jam-stopped" });
      room.localParticipant.publishData(new TextEncoder().encode(message), { reliable: true });
    } catch (error) {
      debugLog("[jam] data broadcast error: " + error);
    }
    showJamToast("Jam ended.");
    await fetchJamState();
  } catch (error) {
    showJamError("End Jam failed: " + error.message);
    debugLog("[jam] endJam error: " + error);
  }
}

async function skipTrack() {
  try {
    if (!jamActionAllowed("control")) return;
    var resp = await fetch(apiUrl("/api/jam/skip"), {
      method: "POST",
      headers: jamActorHeaders(),
      body: JSON.stringify({ generation: _jamState && _jamState.generation })
    });
    if (!resp.ok) {
      showJamError("Skip failed (status " + resp.status + ")");
      return;
    }
    fetchJamState();
  } catch (e) {
    showJamError("Skip failed: " + e.message);
    debugLog("[jam] skipTrack error: " + e);
  }
}

// ──────────────────────────────────────────
// Search
// ──────────────────────────────────────────

var JAM_CATALOG_PAGE_SIZE = 10;
var JAM_LIBRARY_PAGE_SIZE = 20;
var JAM_PLAYLIST_PAGE_SIZE = 50;
var JAM_PLAYLIST_MAX_QUEUE_TRACKS = 1000;
var JAM_SONG_RADIO_MAX_TRACKS = 250;
var JAM_HISTORY_PAGE_SIZE = 20;
var JAM_PLAYLIST_AMBIGUOUS_STORAGE_KEY = "echo-jam-playlist-ambiguous-v1";
var JAM_TRACK_AMBIGUOUS_STORAGE_KEY = "echo-jam-track-ambiguous-v1";
var _searchTimer = null;
var _jamActiveView = "search";
var _jamSearchKind = "track";
var _jamSearchQuery = "";
var _jamSearchOffset = 0;
var _jamSearchTotal = 0;
var _jamSearchNextOffset = null;
var _jamSearchItems = [];
var _jamSearchController = null;
var _jamSearchRequestSeq = 0;
var _jamLibraryOffset = 0;
var _jamLibraryTotal = 0;
var _jamLibraryNextOffset = null;
var _jamLibraryItems = [];
var _jamLibraryLoaded = false;
var _jamLibraryKnownEmpty = null;
var _jamLibraryController = null;
var _jamLibraryRequestSeq = 0;
var _jamHistoryOffset = 0;
var _jamHistoryTotal = 0;
var _jamHistoryNextOffset = null;
var _jamHistoryLoaded = false;
var _jamHistoryLoadedRevision = null;
var _jamHistoryController = null;
var _jamHistoryRequestSeq = 0;
var _jamPlaylist = null;
var _jamPlaylistItems = [];
var _jamPlaylistNextOffset = null;
var _jamPlaylistTotal = 0;
var _jamPlaylistController = null;
var _jamPlaylistRequestSeq = 0;
var _jamPlaylistLoading = false;
var _jamPlaylistQueueEpoch = 0;
var _jamPlaylistQueueOperation = null;
var _jamPlaylistAccessError = null;
var _jamPlaylistFailedOffset = 0;
var _jamPlaylistCacheTruncated = false;
var _jamPlaylistCachePositionLimit = JAM_PLAYLIST_MAX_QUEUE_TRACKS;
var _jamPlaylistSelectedPositions = new Set();
var _jamPlaylistResumeRequired = false;
var _jamPlaylistAmbiguousRequests = null;
var _jamPlaylistReturnView = "search";
var _jamPlaylistOpener = null;
var _jamPlaylistRadioSeed = null;
var _jamSongRadioController = null;
var _jamSongRadioRequestSeq = 0;
var _jamSongMenu = null;
var _jamFavoritePending = Object.create(null);
var _jamImportPending = false;
var _jamTrackQueueEpoch = 0;
var _jamTrackQueueOperation = null;
var _jamTrackAmbiguousRequests = null;
var _jamQueueSelectedEntryIds = new Set();
var _jamQueueRemovalPending = false;
var _jamQueueRemovalEpoch = 0;
var _jamQueueRemovalKind = null;
var _jamQueueRenderKey = null;

function jamSafeString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function jamSafeInteger(value, fallback) {
  var parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : (fallback || 0);
}

function jamSafeOptionalInteger(value) {
  if (value === null || value === undefined || value === "") return null;
  var parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
}

function jamSafeArtworkUrl(value) {
  var candidate = jamSafeString(value);
  if (!candidate) return "";
  try {
    var parsed = new URL(candidate, window.location.href);
    return parsed.protocol === "https:" ? parsed.href : "";
  } catch (_) {
    return "";
  }
}

function jamNormalizeContributor(value) {
  if (typeof value === "string") {
    var text = value.trim();
    return text ? { actor_id: text, display_name: text } : null;
  }
  if (!value || typeof value !== "object") return null;
  var actorId = jamSafeString(value.actor_id || value.id || value.identity || value.display_name || value.name);
  var displayName = jamSafeString(value.display_name || value.name || value.identity || value.actor_id || value.id);
  if (!actorId && !displayName) return null;
  return {
    actor_id: actorId || displayName,
    display_name: displayName || actorId,
    added_at_ms: jamSafeInteger(value.added_at_ms, 0),
    source: jamSafeString(value.source),
    count: jamSafeInteger(value.count, 0)
  };
}

function jamNormalizeContributors(value) {
  var source = Array.isArray(value) ? value : [];
  var seen = Object.create(null);
  var result = [];
  source.forEach(function(entry) {
    var contributor = jamNormalizeContributor(entry);
    if (!contributor) return;
    var key = contributor.actor_id.toLowerCase();
    if (seen[key]) return;
    seen[key] = true;
    result.push(contributor);
  });
  return result;
}

function jamSpotifyIdentity(raw, expectedKind) {
  var input = raw && typeof raw === "object" ? raw : {};
  var kind = jamSafeString(input.kind || expectedKind).toLowerCase();
  if (kind !== "track" && kind !== "playlist") return null;
  if (expectedKind && kind !== expectedKind) return null;

  var id = jamSafeString(input.spotify_id || input.id || input.spotify_track_id || input.spotify_playlist_id);
  var candidates = [input.spotify_uri, input.uri];
  for (var i = 0; !id && i < candidates.length; i++) {
    var uri = jamSafeString(candidates[i]);
    var uriMatch = /^spotify:(track|playlist):([A-Za-z0-9]{22})$/.exec(uri);
    if (uriMatch && uriMatch[1] === kind) id = uriMatch[2];
  }
  if (!id) {
    var url = jamSafeString(input.spotify_url || input.url || input.external_url);
    try {
      var parsed = new URL(url);
      var parts = parsed.pathname.split("/").filter(Boolean);
      if (parsed.protocol === "https:" && parsed.hostname === "open.spotify.com" &&
          parts.length === 2 && parts[0] === kind) {
        id = parts[1];
      }
    } catch (_) {
      id = "";
    }
  }
  if (!/^[A-Za-z0-9]{22}$/.test(id)) return null;
  return {
    kind: kind,
    spotify_id: id,
    uri: "spotify:" + kind + ":" + id,
    url: "https://open.spotify.com/" + kind + "/" + id
  };
}

function normalizeSpotifyCatalogItem(raw, expectedKind) {
  if (!raw || typeof raw !== "object") return null;
  var identity = jamSpotifyIdentity(raw, expectedKind);
  if (!identity) return null;
  var attributions = jamNormalizeContributors(raw.attributions || raw.favorited_by || raw.contributors);
  var contributorCount = jamSafeInteger(
    raw.favorite_contributor_count !== undefined ? raw.favorite_contributor_count : raw.contributor_count,
    attributions.length
  );
  if (contributorCount < attributions.length) contributorCount = attributions.length;
  var artwork = raw.artwork_url || raw.album_art_url;
  if (!artwork && Array.isArray(raw.images) && raw.images[0]) artwork = raw.images[0].url;
  var owner = raw.owner;
  if (owner && typeof owner === "object") owner = owner.display_name || owner.name || owner.id;
  var item = {
    kind: identity.kind,
    spotify_id: identity.spotify_id,
    uri: identity.uri,
    url: identity.url,
    spotify_uri: identity.uri,
    name: jamSafeString(raw.name) || (identity.kind === "playlist" ? "Untitled playlist" : "Unknown track"),
    artist: jamSafeString(raw.artist || raw.artist_name),
    owner: jamSafeString(owner),
    description: jamSafeString(raw.description),
    artwork_url: jamSafeArtworkUrl(artwork),
    album_art_url: jamSafeArtworkUrl(artwork),
    duration_ms: jamSafeInteger(raw.duration_ms, 0),
    item_count: jamSafeOptionalInteger(raw.item_count !== undefined ? raw.item_count : (raw.track_count !== undefined ? raw.track_count : raw.total_tracks)),
    playlist_position: jamSafeOptionalInteger(raw.playlist_position),
    snapshot_id: jamSafeString(raw.snapshot_id),
    attributions: attributions,
    contributor_count: contributorCount,
    favorite_contributor_count: contributorCount,
    favorited_by_me: raw.favorited_by_me === true
  };
  return item;
}

function jamNormalizeCatalogItems(items, expectedKind) {
  var result = [];
  (Array.isArray(items) ? items : []).forEach(function(raw) {
    var item = normalizeSpotifyCatalogItem(raw, expectedKind);
    if (item) result.push(item);
  });
  return result;
}

function jamItemKey(item) {
  return item.kind + ":" + item.spotify_id;
}

function jamDuration(durationMs) {
  var seconds = Math.floor(jamSafeInteger(durationMs, 0) / 1000);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

function jamSetViewStatus(id, message, tone) {
  var element = document.getElementById(id);
  if (!element) return;
  element.textContent = message || "";
  element.className = "jam-view-status" + (tone ? " " + tone : "");
}

async function jamApiErrorMessage(response, action) {
  var payload = {};
  try { payload = await response.clone().json(); } catch (_) { payload = {}; }
  var serverMessage = jamSafeString(payload.message || (payload.error && payload.error.message)).slice(0, 240);
  if (response.status === 401) return "Your Echo session expired. Sign in again.";
  if (response.status === 403) {
    if (payload.error === "spotify_library_scope_required") {
      return serverMessage || "Spotify access needs refreshing. Grant Spotify Library access, then copy your saves again.";
    }
    if (payload.error === "playlist_items_forbidden" && serverMessage) return serverMessage;
    return serverMessage || "You don't have permission to " + action + ".";
  }
  if (response.status === 429) {
    var retryAfter = jamSafeString(
      (response.headers && response.headers.get("Retry-After")) || payload.retry_after || payload.retry_after_seconds
    );
    return (serverMessage ? serverMessage + " " : "Spotify is rate limiting requests. ") + "Try again" + (retryAfter ? " in " + retryAfter + " seconds" : " shortly") + ".";
  }
  if (serverMessage) return serverMessage;
  return "Could not " + action + " (status " + response.status + ").";
}

function jamSetBusy(containerId, busy) {
  var element = document.getElementById(containerId);
  if (element) element.setAttribute("aria-busy", busy ? "true" : "false");
}

function jamSetPager(prefix, offset, limit, total, nextOffset, noun, busy) {
  var previous = document.getElementById(prefix + "-prev");
  var next = document.getElementById(prefix + "-next");
  var summary = document.getElementById(prefix + "-page");
  var page = total ? Math.floor(offset / limit) + 1 : 0;
  var pages = total ? Math.max(1, Math.ceil(total / limit)) : 0;
  if (previous) previous.disabled = !!busy || offset <= 0;
  if (next) next.disabled = !!busy || nextOffset === null || nextOffset === undefined;
  if (summary) summary.textContent = total + " " + noun + (total === 1 ? "" : "s") + (total ? " \u00b7 " + page + " of " + pages : "");
}

function jamCreateArtworkPlaceholder(className) {
  var placeholder = document.createElement("span");
  placeholder.className = (className || "jam-result-art") + " jam-art-placeholder";
  placeholder.setAttribute("aria-hidden", "true");
  return placeholder;
}

function jamCreateArtwork(item, className) {
  if (!item.artwork_url) return jamCreateArtworkPlaceholder(className);
  var image = document.createElement("img");
  image.className = className || "jam-result-art";
  image.src = item.artwork_url;
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.referrerPolicy = "no-referrer";
  image.addEventListener("error", function() {
    if (image.parentNode) {
      image.parentNode.replaceChild(jamCreateArtworkPlaceholder(className), image);
    }
  }, { once: true });
  return image;
}

function jamCreateSpotifyLink(item, label, className, directOpen) {
  var link = document.createElement("a");
  link.className = className || "jam-spotify-link";
  link.href = item.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = label;
  var songActions = item.kind === "track" && !directOpen;
  link.title = songActions ? "Song actions for " + item.name : "Open in Spotify";
  if (songActions) {
    link.setAttribute("role", "button");
    link.setAttribute("aria-label", "Song actions for " + item.name);
    link.setAttribute("aria-haspopup", "menu");
    link.setAttribute("aria-expanded", "false");
    link.onclick = function(event) {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
      openJamSongMenu(item, link);
    };
    link.oncontextmenu = function(event) {
      event.preventDefault();
      event.stopPropagation();
      openJamSongMenu(item, link);
    };
    link.onkeydown = function(event) {
      if (event.key !== " " && event.key !== "ArrowDown") return;
      event.preventDefault();
      event.stopPropagation();
      openJamSongMenu(item, link);
    };
  } else {
    link.onclick = function(event) { openSpotifyItem(item, event); };
  }
  return link;
}

function closeJamSongMenu(restoreFocus) {
  if (!_jamSongMenu) return;
  var menu = _jamSongMenu;
  _jamSongMenu = null;
  menu.opener.setAttribute("aria-expanded", "false");
  menu.element.remove();
  document.removeEventListener("pointerdown", menu.dismiss, true);
  document.removeEventListener("keydown", menu.escape, true);
  document.removeEventListener("scroll", menu.scroll, true);
  window.removeEventListener("resize", menu.scroll);
  if (restoreFocus && document.contains(menu.opener)) menu.opener.focus();
}

function openJamSongMenu(item, opener) {
  if (_jamSongMenu && _jamSongMenu.opener === opener) {
    closeJamSongMenu(true);
    return;
  }
  closeJamSongMenu(false);
  var menu = document.createElement("div");
  menu.className = "jam-song-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Song actions for " + item.name);
  var radio = document.createElement("button");
  radio.type = "button";
  radio.className = "jam-song-menu-item";
  radio.setAttribute("role", "menuitem");
  radio.textContent = "Song Radio";
  radio.title = "Browse up to the first 250 songs from Spotify's Song Radio";
  radio.disabled = jamPlaylistQueuePending();
  radio.onclick = function(event) {
    event.stopPropagation();
    closeJamSongMenu(false);
    openJamSongRadio(item, opener);
  };
  menu.appendChild(radio);
  var spotify = jamCreateSpotifyLink(item, "Open in Spotify", "jam-song-menu-item", true);
  spotify.setAttribute("role", "menuitem");
  spotify.onclick = function(event) {
    closeJamSongMenu(true);
    openSpotifyItem(item, event);
  };
  menu.appendChild(spotify);
  var actions = [radio, spotify].filter(function(action) { return !action.disabled; });
  menu.onkeydown = function(event) {
    if (["ArrowDown", "ArrowUp", "Home", "End", "Tab"].indexOf(event.key) === -1) return;
    if (event.key === "Tab") { closeJamSongMenu(false); return; }
    event.preventDefault();
    var index = actions.indexOf(document.activeElement);
    if (event.key === "Home") index = 0;
    else if (event.key === "End") index = actions.length - 1;
    else index = (index + (event.key === "ArrowDown" ? 1 : -1) + actions.length) % actions.length;
    actions[index].focus();
  };
  var dismiss = function(event) {
    if (!menu.contains(event.target) && !opener.contains(event.target)) closeJamSongMenu(false);
  };
  var escape = function(event) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeJamSongMenu(true);
  };
  var scroll = function(event) {
    if (event && menu.contains(event.target)) return;
    if (!document.contains(opener)) { closeJamSongMenu(false); return; }
    position();
  };
  function position() {
    var anchor = opener.getBoundingClientRect();
    var bounds = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(anchor.left, window.innerWidth - bounds.width - 8)) + "px";
    var top = anchor.bottom + bounds.height + 8 <= window.innerHeight
      ? anchor.bottom + 4 : anchor.top - bounds.height - 4;
    menu.style.top = Math.max(8, Math.min(top, window.innerHeight - bounds.height - 8)) + "px";
  }
  _jamSongMenu = { element: menu, opener: opener, dismiss: dismiss, escape: escape, scroll: scroll };
  document.body.appendChild(menu);
  position();
  opener.setAttribute("aria-expanded", "true");
  document.addEventListener("pointerdown", dismiss, true);
  document.addEventListener("keydown", escape, true);
  document.addEventListener("scroll", scroll, true);
  window.addEventListener("resize", scroll);
  actions[0].focus();
}

function jamCreateSongRadioAction(item) {
  var button = document.createElement("button");
  button.type = "button";
  button.className = "jam-secondary-btn jam-radio-action";
  button.textContent = "Song Radio";
  button.setAttribute("aria-label", "Song Radio for " + item.name);
  button.title = "Browse up to the first 250 songs from Spotify's Song Radio";
  button.onclick = function(event) {
    event.stopPropagation();
    openJamSongRadio(item, event.currentTarget);
  };
  return button;
}

async function openSpotifyItem(raw, event) {
  if (event) {
    event.preventDefault();
    event.stopPropagation();
  }
  var item = normalizeSpotifyCatalogItem(raw, raw && raw.kind);
  if (!item) {
    showJamError("That Spotify link is invalid.");
    return false;
  }
  var nativeAvailable = typeof tauriInvoke === "function" &&
    typeof hasTauriIPC === "function" && hasTauriIPC();
  if (nativeAvailable) {
    try {
      await tauriInvoke("open_spotify_uri", { uri: item.uri, url: item.url });
      return true;
    } catch (_) {
      try {
        await tauriInvoke("open_external_url", { url: item.url });
        return true;
      } catch (fallbackError) {
        debugLog("[jam] native Spotify open failed: " + fallbackError);
      }
    }
  }
  var opened = window.open(item.url, "_blank", "noopener,noreferrer");
  if (opened) opened.opener = null;
  return !!opened;
}

function jamTabKeydown(event, selector, activate) {
  if (["ArrowLeft", "ArrowRight", "Home", "End"].indexOf(event.key) === -1) return;
  var tabs = Array.prototype.slice.call(document.querySelectorAll(selector));
  var index = tabs.indexOf(event.currentTarget);
  if (index < 0 || !tabs.length) return;
  event.preventDefault();
  if (event.key === "Home") index = 0;
  else if (event.key === "End") index = tabs.length - 1;
  else index = (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  tabs[index].focus();
  activate(tabs[index]);
}

function setJamView(view, focusTab, options) {
  if (["library", "search", "queue", "history"].indexOf(view) === -1) return;
  options = options || {};
  var detail = document.getElementById("jam-playlist-detail");
  if (jamPlaylistQueuePending() && detail && !detail.hidden) {
    jamSetViewStatus("jam-playlist-status", "Wait for the playlist queue operation to finish before leaving this playlist.", "warning");
    return;
  }
  closeJamSongMenu(false);
  invalidateJamSongRadioRequest();
  _jamActiveView = view;
  if (detail) detail.hidden = true;
  document.querySelectorAll(".jam-browser-tab").forEach(function(tab) {
    var active = tab.getAttribute("data-jam-view") === view;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
    tab.tabIndex = active ? 0 : -1;
    if (active && focusTab) tab.focus();
  });
  ["library", "search", "queue", "history"].forEach(function(name) {
    var panel = document.getElementById("jam-" + name + "-section");
    if (panel) panel.hidden = name !== view;
  });
  if (view === "library" && !(options.preserveContent && _jamLibraryLoaded)) loadJamLibrary(0);
  if (view === "queue") renderQueue((_jamState && _jamState.queue) || []);
  if (view === "history") loadJamHistory(0);
}

function setJamSearchKind(kind, focusTab) {
  if (kind !== "track" && kind !== "playlist") return;
  clearTimeout(_searchTimer);
  _searchTimer = null;
  _jamSearchKind = kind;
  document.querySelectorAll(".jam-search-kind-tab").forEach(function(tab) {
    var active = tab.getAttribute("data-jam-search-kind") === kind;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", active ? "true" : "false");
    tab.tabIndex = active ? 0 : -1;
    if (active && focusTab) tab.focus();
  });
  var input = document.getElementById("jam-search-input");
  if (input) input.placeholder = kind === "track" ? "Search for a song..." : "Search for a playlist...";
  if (_jamSearchController) _jamSearchController.abort();
  _jamSearchRequestSeq += 1;
  _jamSearchOffset = 0;
  _jamSearchTotal = 0;
  _jamSearchNextOffset = null;
  renderSearchResults([]);
  if (input && input.value.trim().length >= 2) searchSpotify(input.value, 0);
}

function onSearchInput(e) {
  clearTimeout(_searchTimer);
  if (_jamSearchController) _jamSearchController.abort();
  _jamSearchRequestSeq += 1;
  var value = e.target.value;
  if (value.trim().length < 2) {
    _jamSearchQuery = value.trim();
    _jamSearchOffset = 0;
    _jamSearchTotal = 0;
    _jamSearchNextOffset = null;
    renderSearchResults([]);
    jamSetViewStatus("jam-search-status", value.trim() ? "Type at least 2 characters." : "");
    return;
  }
  jamSetViewStatus("jam-search-status", "Waiting for you to finish typing...");
  _searchTimer = setTimeout(function() { searchSpotify(value, 0); }, 300);
}

async function searchSpotify(query, offset) {
  var normalizedQuery = jamSafeString(query);
  if (normalizedQuery.length < 2) {
    renderSearchResults([]);
    return;
  }
  if (_jamSearchController) _jamSearchController.abort();
  var controller = typeof AbortController === "function" ? new AbortController() : null;
  _jamSearchController = controller;
  var requestId = ++_jamSearchRequestSeq;
  var requestedOffset = jamSafeInteger(offset, 0);
  _jamSearchQuery = normalizedQuery;
  jamSetBusy("jam-results", true);
  jamSetViewStatus("jam-search-status", "Searching Spotify...");
  jamSetPager("jam-search", requestedOffset, JAM_CATALOG_PAGE_SIZE, _jamSearchTotal, null, "result", true);
  try {
    var options = {
      method: "POST",
      headers: jamActorHeaders(),
      body: JSON.stringify({
        kind: _jamSearchKind,
        query: normalizedQuery,
        offset: requestedOffset,
        limit: JAM_CATALOG_PAGE_SIZE
      })
    };
    if (controller) options.signal = controller.signal;
    var resp = await fetch(apiUrl("/api/jam/catalog/search"), options);
    if (requestId !== _jamSearchRequestSeq) return;
    if (!resp.ok) {
      _jamSearchItems = [];
      _jamSearchOffset = requestedOffset;
      _jamSearchTotal = 0;
      _jamSearchNextOffset = null;
      renderSearchResults([]);
      jamSetViewStatus("jam-search-status", await jamApiErrorMessage(resp, "search Spotify"), "error");
      return;
    }
    var data = await resp.json();
    if (requestId !== _jamSearchRequestSeq) return;
    var rawItems = Array.isArray(data) ? data : (Array.isArray(data.items) ? data.items : (data.tracks || data.playlists || []));
    _jamSearchItems = jamNormalizeCatalogItems(rawItems, _jamSearchKind);
    _jamSearchOffset = jamSafeInteger(data.offset, requestedOffset);
    _jamSearchTotal = jamSafeInteger(data.total, _jamSearchItems.length);
    var suppliedNext = data && data.next_offset;
    _jamSearchNextOffset = suppliedNext === null || suppliedNext === undefined
      ? (_jamSearchOffset + _jamSearchItems.length < _jamSearchTotal ? _jamSearchOffset + JAM_CATALOG_PAGE_SIZE : null)
      : jamSafeInteger(suppliedNext, 0);
    renderSearchResults(_jamSearchItems);
    jamSetViewStatus(
      "jam-search-status",
      _jamSearchItems.length ? "Spotify " + (_jamSearchKind === "track" ? "songs" : "playlists") + " found." : "No Spotify " + (_jamSearchKind === "track" ? "songs" : "playlists") + " matched that search."
    );
  } catch (error) {
    if (requestId !== _jamSearchRequestSeq || (error && error.name === "AbortError")) return;
    _jamSearchItems = [];
    _jamSearchOffset = requestedOffset;
    _jamSearchTotal = 0;
    _jamSearchNextOffset = null;
    renderSearchResults([]);
    jamSetViewStatus("jam-search-status", "Spotify search is unavailable right now.", "error");
    debugLog("[jam] catalog search error: " + error);
  } finally {
    if (requestId === _jamSearchRequestSeq) {
      jamSetBusy("jam-results", false);
      jamSetPager("jam-search", _jamSearchOffset, JAM_CATALOG_PAGE_SIZE, _jamSearchTotal, _jamSearchNextOffset, "result", false);
    }
  }
}

function jamFavoriteSummary(item) {
  var names = item.attributions.map(function(entry) { return entry.display_name; }).filter(Boolean);
  if (names.length) return "Saved to Echo by " + names.join(", ");
  var count = jamSafeInteger(item.favorite_contributor_count, 0);
  return count ? "Saved to Echo by " + count + (count === 1 ? " person" : " people") : "";
}

function jamCreateCatalogCard(item, context) {
  var card = document.createElement("div");
  card.className = "jam-result-item jam-catalog-item jam-catalog-" + item.kind;
  var explicitActions = context === "library" || (context === "search" && item.kind === "playlist");
  if (explicitActions) card.classList.add("jam-catalog-item-with-explicit-actions");
  card.setAttribute("role", "listitem");
  card.setAttribute("data-jam-item-key", jamItemKey(item));
  if (item.kind === "track" && context === "playlist-detail") {
    var position = jamSafeOptionalInteger(item.playlist_position);
    var choice = document.createElement("label");
    choice.className = "jam-playlist-track-choice";
    choice.hidden = !jamPlaylistSelectionAvailable();
    var checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "jam-playlist-track-select";
    checkbox.setAttribute("data-jam-playlist-position", position === null ? "" : String(position));
    checkbox.setAttribute(
      "aria-label",
      "Select " + item.name + " by " + (item.artist || "unknown artist") +
        (position === null ? "" : ", playlist position " + (position + 1))
    );
    checkbox.checked = position !== null && _jamPlaylistSelectedPositions.has(position);
    checkbox.disabled = position === null || jamPlaylistQueuePending() || !_jamContract || !_jamContract.canControl;
    checkbox.onchange = function() {
      if (position === null) return;
      if (checkbox.checked) _jamPlaylistSelectedPositions.add(position);
      else _jamPlaylistSelectedPositions.delete(position);
      renderJamPlaylistSelectionControls();
    };
    choice.appendChild(checkbox);
    card.appendChild(choice);
  }
  card.appendChild(jamCreateArtwork(item, "jam-result-art"));

  var info = document.createElement("div");
  info.className = "jam-result-info";
  info.appendChild(jamCreateSpotifyLink(item, item.name, "jam-result-name jam-spotify-link"));
  var meta = document.createElement("div");
  meta.className = "jam-result-artist";
  if (item.kind === "track") {
    meta.textContent = (item.artist || "Unknown artist") + (item.duration_ms ? " \u00b7 " + jamDuration(item.duration_ms) : "");
  } else {
    var playlistMeta = [];
    if (item.owner) playlistMeta.push("By " + item.owner);
    if (item.item_count || item.item_count === 0) playlistMeta.push(item.item_count + (item.item_count === 1 ? " song" : " songs"));
    meta.textContent = playlistMeta.join(" \u00b7 ");
  }
  info.appendChild(meta);
  var favoriteSummary = jamFavoriteSummary(item);
  if (favoriteSummary) {
    var attribution = document.createElement("div");
    attribution.className = "jam-favorite-summary";
    attribution.setAttribute("data-jam-favorite-key", jamItemKey(item));
    attribution.textContent = "\u2605 " + favoriteSummary;
    info.appendChild(attribution);
  }
  if (item.kind === "playlist" && item.description && context === "detail-summary") {
    var description = document.createElement("div");
    description.className = "jam-playlist-description";
    description.textContent = item.description;
    info.appendChild(description);
  }
  card.appendChild(info);

  var actions = document.createElement("div");
  actions.className = "jam-card-actions";
  var favorite = document.createElement("button");
  favorite.type = "button";
  favorite.className = "jam-favorite-btn";
  favorite.setAttribute("data-jam-favorite-key", jamItemKey(item));
  favorite.setAttribute("aria-pressed", item.favorited_by_me ? "true" : "false");
  favorite.setAttribute("aria-label", (item.favorited_by_me ? "Remove from Echo Favorites: " : "Add to Echo Favorites: ") + item.name);
  favorite.textContent = item.favorited_by_me ? "\u2605" : "\u2606";
  favorite.title = item.favorited_by_me ? "Remove from Echo Favorites" : "Add to Echo Favorites";
  favorite.disabled = !!_jamFavoritePending[jamItemKey(item)];
  favorite.onclick = function() { toggleJamFavorite(item); };
  actions.appendChild(favorite);

  if (explicitActions && item.kind === "track") actions.appendChild(jamCreateSongRadioAction(item));

  if (item.kind === "track" && context === "library") {
    var libraryAdd = document.createElement("button");
    libraryAdd.type = "button";
    libraryAdd.className = "jam-primary-btn jam-library-queue-btn";
    libraryAdd.textContent = "Add to queue";
    libraryAdd.setAttribute("aria-label", "Add " + item.name + " by " + (item.artist || "unknown artist") + " to queue");
    libraryAdd.disabled = jamTrackQueuePending() || !_jamContract || !_jamContract.canControl;
    libraryAdd.onclick = function() { addToQueue(item); };
    actions.appendChild(libraryAdd);
  } else if (item.kind === "track" && context === "search") {
    var add = document.createElement("button");
    add.type = "button";
    add.className = "jam-result-add";
    add.textContent = "+";
    add.title = "Add to queue";
    add.setAttribute("aria-label", "Add " + item.name + " by " + (item.artist || "unknown artist") + " to queue");
    add.disabled = jamTrackQueuePending() || !_jamContract || !_jamContract.canControl;
    add.onclick = function() { addToQueue(item); };
    actions.appendChild(add);
  } else if (item.kind === "playlist" && context !== "detail-summary") {
    var inspect = document.createElement("button");
    inspect.type = "button";
    inspect.className = "jam-secondary-btn jam-inspect-btn";
    inspect.textContent = "Choose songs";
    inspect.setAttribute("aria-label", "Choose songs from " + item.name);
    inspect.onclick = function(event) { openJamPlaylistDetail(item, event.currentTarget); };
    actions.appendChild(inspect);
  }
  card.appendChild(actions);
  return card;
}

function renderSearchResults(items) {
  var container = document.getElementById("jam-results");
  if (!container) return;
  container.innerHTML = "";
  _jamSearchItems = jamNormalizeCatalogItems(items, _jamSearchKind);
  if (_jamSearchItems.length) container.setAttribute("role", "list");
  else container.removeAttribute("role");
  _jamSearchItems.forEach(function(item) {
    container.appendChild(jamCreateCatalogCard(item, "search"));
  });
  jamSetPager("jam-search", _jamSearchOffset, JAM_CATALOG_PAGE_SIZE, _jamSearchTotal, _jamSearchNextOffset, "result", false);
}

function jamUpdateContributorOptions(contributors, items) {
  var select = document.getElementById("jam-library-contributor");
  if (!select) return;
  var selected = select.value;
  var selectedOption = select.options[select.selectedIndex];
  var selectedName = selectedOption
    ? jamSafeString(selectedOption.getAttribute("data-jam-contributor-name") || selectedOption.textContent).replace(/\s+\(\d+\)$/, "")
    : "";
  var all = jamNormalizeContributors(contributors);
  if (!all.length) {
    var combined = [];
    (items || []).forEach(function(item) { combined = combined.concat(item.attributions || []); });
    all = jamNormalizeContributors(combined);
  }
  select.innerHTML = "";
  var everyone = document.createElement("option");
  everyone.value = "";
  everyone.textContent = "Everyone";
  select.appendChild(everyone);
  all.sort(function(a, b) { return a.display_name.localeCompare(b.display_name); }).forEach(function(contributor) {
    var option = document.createElement("option");
    option.value = contributor.actor_id;
    option.textContent = contributor.display_name + (contributor.count ? " (" + contributor.count + ")" : "");
    option.setAttribute("data-jam-contributor-name", contributor.display_name);
    select.appendChild(option);
  });
  if (selected && !Array.prototype.some.call(select.options, function(option) { return option.value === selected; })) {
    var selectedZero = document.createElement("option");
    selectedZero.value = selected;
    selectedZero.textContent = (selectedName || "Selected contributor") + " (0)";
    selectedZero.setAttribute("data-jam-contributor-name", selectedName || "Selected contributor");
    select.appendChild(selectedZero);
  }
  if (Array.prototype.some.call(select.options, function(option) { return option.value === selected; })) select.value = selected;
}

async function loadJamLibrary(offset) {
  if (_jamLibraryController) _jamLibraryController.abort();
  var controller = typeof AbortController === "function" ? new AbortController() : null;
  _jamLibraryController = controller;
  var requestId = ++_jamLibraryRequestSeq;
  var requestedOffset = jamSafeInteger(offset, 0);
  var kind = document.getElementById("jam-library-kind");
  var contributor = document.getElementById("jam-library-contributor");
  var sort = document.getElementById("jam-library-sort");
  var direction = document.getElementById("jam-library-direction");
  var query = "?kind=" + encodeURIComponent(kind ? kind.value : "all") +
    (contributor && contributor.value ? "&actor_id=" + encodeURIComponent(contributor.value) : "") +
    "&sort=" + encodeURIComponent(sort ? sort.value : "added_at") +
    "&direction=" + encodeURIComponent(direction ? direction.value : "desc") +
    "&offset=" + requestedOffset + "&limit=" + JAM_LIBRARY_PAGE_SIZE;
  jamSetBusy("jam-library-list", true);
  jamSetViewStatus("jam-library-status", "Loading Echo Favorites...");
  jamSetPager("jam-library", requestedOffset, JAM_LIBRARY_PAGE_SIZE, _jamLibraryTotal, null, "favorite", true);
  try {
    var options = { headers: jamActorHeaders() };
    if (controller) options.signal = controller.signal;
    var response = await fetch(apiUrl("/api/jam/favorites" + query), options);
    if (requestId !== _jamLibraryRequestSeq) return;
    if (!response.ok) {
      jamSetViewStatus("jam-library-status", await jamApiErrorMessage(response, "load favorites"), "error");
      return;
    }
    var data = await response.json();
    if (requestId !== _jamLibraryRequestSeq) return;
    var unique = Object.create(null);
    _jamLibraryItems = jamNormalizeCatalogItems(data.items || []).filter(function(item) {
      var key = jamItemKey(item);
      if (unique[key]) return false;
      unique[key] = true;
      return true;
    });
    _jamLibraryOffset = jamSafeInteger(data.offset, requestedOffset);
    _jamLibraryTotal = jamSafeInteger(data.total, _jamLibraryItems.length);
    if ((!kind || kind.value === "all") && (!contributor || !contributor.value)) {
      _jamLibraryKnownEmpty = _jamLibraryTotal === 0;
    }
    renderJamLibrarySetup();
    var suppliedNext = data.next_offset;
    _jamLibraryNextOffset = suppliedNext === null || suppliedNext === undefined
      ? (_jamLibraryOffset + _jamLibraryItems.length < _jamLibraryTotal ? _jamLibraryOffset + JAM_LIBRARY_PAGE_SIZE : null)
      : jamSafeInteger(suppliedNext, 0);
    _jamLibraryLoaded = true;
    jamUpdateContributorOptions(data.contributors || (data.counts && data.counts.contributors), _jamLibraryItems);
    renderJamLibrary();
    jamSetViewStatus(
      "jam-library-status",
      _jamLibraryItems.length
        ? "Echo Favorites loaded."
        : _jamLibraryKnownEmpty === true
          ? "No Echo Favorites yet. Copy your Spotify saves above, or use Search and press ☆."
          : "No Echo Favorites match these filters."
    );
  } catch (error) {
    if (requestId !== _jamLibraryRequestSeq || (error && error.name === "AbortError")) return;
    jamSetViewStatus("jam-library-status", "Echo Favorites are unavailable right now.", "error");
    debugLog("[jam] favorites load error: " + error);
  } finally {
    if (requestId === _jamLibraryRequestSeq) {
      jamSetBusy("jam-library-list", false);
      jamSetPager("jam-library", _jamLibraryOffset, JAM_LIBRARY_PAGE_SIZE, _jamLibraryTotal, _jamLibraryNextOffset, "favorite", false);
    }
  }
}

function renderJamLibrary() {
  var container = document.getElementById("jam-library-list");
  if (!container) return;
  container.innerHTML = "";
  if (_jamLibraryItems.length) container.setAttribute("role", "list");
  else container.removeAttribute("role");
  _jamLibraryItems.forEach(function(item) { container.appendChild(jamCreateCatalogCard(item, "library")); });
  if (!_jamLibraryItems.length) {
    var empty = document.createElement("div");
    empty.className = "jam-library-empty";
    empty.textContent = _jamLibraryKnownEmpty === true
      ? "Your shared Echo Favorites library is empty."
      : "Nothing matches the current Library filters.";
    container.appendChild(empty);
  }
}

function jamApplyFavoriteState(item, favorited, normalizedResponse) {
  var responseItem = normalizedResponse || item;
  var previousCount = jamSafeInteger(item.favorite_contributor_count, 0);
  item.favorited_by_me = favorited;
  item.attributions = normalizedResponse ? normalizedResponse.attributions : (favorited ? item.attributions : []);
  item.favorite_contributor_count = normalizedResponse
    ? normalizedResponse.favorite_contributor_count
    : Math.max(0, previousCount + (favorited ? 1 : -1));
  item.contributor_count = item.favorite_contributor_count;
  [_jamSearchItems, _jamLibraryItems, _jamPlaylistItems].forEach(function(collection) {
    collection.forEach(function(candidate) {
      if (jamItemKey(candidate) !== jamItemKey(item)) return;
      candidate.favorited_by_me = item.favorited_by_me;
      candidate.attributions = item.attributions;
      candidate.favorite_contributor_count = item.favorite_contributor_count;
      candidate.contributor_count = item.contributor_count;
    });
  });
  if (_jamPlaylist && jamItemKey(_jamPlaylist) === jamItemKey(item)) {
    _jamPlaylist.favorited_by_me = item.favorited_by_me;
    _jamPlaylist.attributions = item.attributions;
    _jamPlaylist.favorite_contributor_count = item.favorite_contributor_count;
  }
  document.querySelectorAll("[data-jam-favorite-key]").forEach(function(element) {
    if (element.getAttribute("data-jam-favorite-key") !== jamItemKey(item)) return;
    if (element.tagName === "BUTTON") {
      element.setAttribute("aria-pressed", favorited ? "true" : "false");
      element.setAttribute("aria-label", (favorited ? "Remove from Echo Favorites: " : "Add to Echo Favorites: ") + item.name);
      element.textContent = favorited ? "\u2605" : "\u2606";
      element.title = favorited ? "Remove from Echo Favorites" : "Add to Echo Favorites";
    } else {
      var summary = jamFavoriteSummary(item);
      element.textContent = summary ? "\u2605 " + summary : "";
    }
  });
  var detailFavorite = document.getElementById("jam-playlist-favorite");
  if (_jamPlaylist && jamItemKey(_jamPlaylist) === jamItemKey(item) && detailFavorite) {
    detailFavorite.setAttribute("aria-pressed", favorited ? "true" : "false");
    detailFavorite.textContent = favorited ? "Remove from Echo Favorites" : "Save to Echo";
  }
}

async function toggleJamFavorite(rawItem) {
  var item = normalizeSpotifyCatalogItem(rawItem, rawItem && rawItem.kind);
  if (!item) return;
  var key = jamItemKey(item);
  if (_jamFavoritePending[key]) return;
  _jamFavoritePending[key] = true;
  document.querySelectorAll("[data-jam-favorite-key]").forEach(function(element) {
    if (element.getAttribute("data-jam-favorite-key") === key && element.tagName === "BUTTON") element.disabled = true;
  });
  var favorited = !rawItem.favorited_by_me;
  try {
    var response = await fetch(apiUrl("/api/jam/favorites/" + encodeURIComponent(item.kind) + "/" + encodeURIComponent(item.spotify_id)), {
      method: favorited ? "PUT" : "DELETE",
      headers: jamActorHeaders()
    });
    if (!response.ok) {
      showJamError(await jamApiErrorMessage(response, favorited ? "add to Echo Favorites" : "remove from Echo Favorites"));
      return;
    }
    var data = await response.json().catch(function() { return {}; });
    var normalized = data.item ? normalizeSpotifyCatalogItem(data.item, item.kind) : null;
    jamApplyFavoriteState(rawItem, favorited, normalized);
    _jamLibraryKnownEmpty = favorited ? false : null;
    var playlistDetail = document.getElementById("jam-playlist-detail");
    var preservingLibraryDetail = _jamPlaylistReturnView === "library" && playlistDetail && !playlistDetail.hidden;
    if (!preservingLibraryDetail) _jamLibraryLoaded = false;
    if (_jamActiveView === "library" && !preservingLibraryDetail) loadJamLibrary(_jamLibraryOffset);
  } catch (error) {
    showJamError("Could not update Echo Favorites.");
    debugLog("[jam] favorite update error: " + error);
  } finally {
    delete _jamFavoritePending[key];
    document.querySelectorAll("[data-jam-favorite-key]").forEach(function(element) {
      if (element.getAttribute("data-jam-favorite-key") === key && element.tagName === "BUTTON") element.disabled = false;
    });
  }
}

async function importSpotifyFavorites() {
  if (_jamImportPending) return;
  _jamImportPending = true;
  applyJamContractToControls();
  jamSetViewStatus("jam-library-status", "Checking Spotify for Liked Songs and saved playlists...");
  try {
    var response = await fetch(apiUrl("/api/jam/favorites/import-spotify"), {
      method: "POST",
      headers: jamActorHeaders(),
      body: JSON.stringify({})
    });
    if (!response.ok) {
      var importPayload = {};
      try { importPayload = await response.clone().json(); } catch (_) { importPayload = {}; }
      var importError = await jamApiErrorMessage(response, "import Spotify favorites");
      if (importPayload.error === "spotify_library_scope_required" && _jamState) {
        _jamState.spotify_library_authorized = false;
        renderJamLibrarySetup();
      }
      _jamLibraryLoaded = false;
      await loadJamLibrary(0);
      jamSetViewStatus("jam-library-status", importError, "error");
      return;
    }
    var data = await response.json();
    var tracks = jamSafeInteger(data.tracks_seen !== undefined ? data.tracks_seen : (data.tracks || data.track_count || data.tracks_imported), 0);
    var playlists = jamSafeInteger(data.playlists_seen !== undefined ? data.playlists_seen : (data.playlists || data.playlist_count || data.playlists_imported), 0);
    var skipped = jamSafeInteger(data.skipped, 0);
    var created = jamSafeOptionalInteger(data.items_created);
    var attributionsAdded = jamSafeOptionalInteger(data.attributions_added);
    var importMessage = "Checked " + tracks + " Liked Song" + (tracks === 1 ? "" : "s") +
      " and " + playlists + " saved playlist" + (playlists === 1 ? "" : "s");
    if (created !== null) {
      importMessage += "; added " + created + " new Echo Favorite" + (created === 1 ? "" : "s");
    }
    if (attributionsAdded !== null && created !== null && attributionsAdded > created) {
      var existingAttributions = attributionsAdded - created;
      importMessage += "; credited you on " + existingAttributions + " existing favorite" +
        (existingAttributions === 1 ? "" : "s");
    }
    if (skipped) importMessage += "; skipped " + skipped + " unavailable item" + (skipped === 1 ? "" : "s");
    var truncated = data.partial === true || data.truncated === true;
    if (truncated) importMessage += "; import stopped at Spotify's safety limit";
    if (_jamState) _jamState.spotify_library_authorized = true;
    _jamLibraryKnownEmpty = null;
    _jamLibraryLoaded = false;
    await loadJamLibrary(0);
    jamSetViewStatus("jam-library-status", importMessage + ".", truncated ? "warning" : "success");
  } catch (error) {
    jamSetViewStatus("jam-library-status", "Spotify import failed. Try again.", "error");
    debugLog("[jam] Spotify import error: " + error);
  } finally {
    _jamImportPending = false;
    applyJamContractToControls();
  }
}

// ──────────────────────────────────────────
// Queue
// ──────────────────────────────────────────

function jamSelectedPlaylistPositions() {
  return Array.from(_jamPlaylistSelectedPositions).sort(function(a, b) { return a - b; });
}

function jamPlaylistQueuePending() {
  return !!_jamPlaylistQueueOperation;
}

function jamBeginPlaylistQueueOperation(context) {
  if (jamPlaylistQueuePending()) return null;
  var operation = Object.freeze({
    epoch: _jamPlaylistQueueEpoch,
    context: context
  });
  _jamPlaylistQueueOperation = operation;
  return operation;
}

function jamPlaylistQueueOperationIsCurrent(operation) {
  return !!operation && operation.epoch === _jamPlaylistQueueEpoch &&
    _jamPlaylistQueueOperation === operation;
}

function jamFinishPlaylistQueueOperation(operation) {
  if (!jamPlaylistQueueOperationIsCurrent(operation)) return false;
  _jamPlaylistQueueOperation = null;
  renderJamPlaylistSummary();
  return true;
}

function invalidateJamPlaylistQueueLifecycle() {
  _jamPlaylistQueueEpoch += 1;
  _jamPlaylistQueueOperation = null;
  renderJamPlaylistSummary();
  renderJamPlaylistSelectionControls();
}

function jamPlaylistSelectionAvailable() {
  return !!_jamContract && _jamContract.playlistSelectionSupported === true &&
    !!_jamPlaylist && !_jamPlaylistAccessError && !!jamSafeString(_jamPlaylist.snapshot_id);
}

function renderJamPlaylistSelectionControls() {
  var selected = jamSelectedPlaylistPositions();
  var count = selected.length;
  var countLabel = document.getElementById("jam-playlist-selection-count");
  var clear = document.getElementById("jam-playlist-clear-selection");
  var addSelected = document.getElementById("jam-playlist-add-selected");
  var loadMore = document.getElementById("jam-playlist-load-more");
  var selectionGroup = document.querySelector(".jam-playlist-selection");
  var canControl = !!_jamContract && _jamContract.canControl;
  var selectionAvailable = jamPlaylistSelectionAvailable();
  if (selectionGroup) selectionGroup.hidden = !selectionAvailable;
  if (!selectionAvailable && _jamPlaylistSelectedPositions.size) {
    _jamPlaylistSelectedPositions.clear();
    _jamPlaylistResumeRequired = false;
    selected = [];
    count = 0;
  }
  if (countLabel) countLabel.textContent = count + (count === 1 ? " song selected" : " songs selected");
  if (clear) clear.disabled = !selectionAvailable || jamPlaylistQueuePending() || count === 0;
  if (addSelected) {
    addSelected.disabled = !selectionAvailable || jamPlaylistQueuePending() || _jamPlaylistLoading || count === 0 || !canControl;
    addSelected.title = count
      ? "Add the selected playlist songs as one queue batch"
      : "Select one or more playlist songs first";
  }
  if (loadMore) loadMore.disabled = jamPlaylistQueuePending() || _jamPlaylistLoading || !!_jamPlaylistAccessError;
  document.querySelectorAll(".jam-playlist-track-select").forEach(function(input) {
    var position = jamSafeOptionalInteger(input.getAttribute("data-jam-playlist-position"));
    var choice = input.closest(".jam-playlist-track-choice");
    if (choice) choice.hidden = !selectionAvailable;
    input.checked = position !== null && _jamPlaylistSelectedPositions.has(position);
    input.disabled = !selectionAvailable || position === null || jamPlaylistQueuePending() || !canControl;
  });
}

function clearJamPlaylistSelection() {
  if (jamPlaylistQueuePending() || !_jamPlaylistSelectedPositions.size) return;
  _jamPlaylistSelectedPositions.clear();
  if (_jamPlaylistResumeRequired) {
    _jamPlaylistResumeRequired = false;
    jamSetViewStatus("jam-playlist-status", "Remaining-song recovery was cleared. Adding the entire playlist again can duplicate songs already queued.", "warning");
  }
  renderJamPlaylistSelectionControls();
}

function renderJamPlaylistSummary() {
  var container = document.getElementById("jam-playlist-summary");
  var favorite = document.getElementById("jam-playlist-favorite");
  var addAll = document.getElementById("jam-playlist-add-all");
  if (!container || !_jamPlaylist) return;
  container.innerHTML = "";
  var header = document.createElement("div");
  header.className = "jam-playlist-header";
  header.appendChild(jamCreateArtwork(_jamPlaylist, "jam-playlist-art"));
  var info = document.createElement("div");
  info.className = "jam-playlist-header-info";
  var title = document.createElement("h3");
  title.id = "jam-playlist-detail-title";
  title.appendChild(jamCreateSpotifyLink(_jamPlaylist,
    _jamPlaylistRadioSeed ? _jamPlaylistRadioSeed.name + " Radio" : _jamPlaylist.name, "jam-spotify-link"));
  info.appendChild(title);
  var meta = document.createElement("div");
  meta.className = "jam-result-artist";
  var parts = [];
  if (_jamPlaylist.owner) parts.push("By " + _jamPlaylist.owner);
  var knownCount = _jamPlaylistTotal !== null && _jamPlaylistTotal !== undefined
    ? _jamPlaylistTotal
    : _jamPlaylist.item_count;
  if (knownCount !== null && knownCount !== undefined) parts.push(knownCount + (knownCount === 1 ? " song" : " songs"));
  if (_jamPlaylistRadioSeed) parts.push("Spotify Song Radio · first " + JAM_SONG_RADIO_MAX_TRACKS + " songs maximum");
  meta.textContent = parts.join(" \u00b7 ");
  info.appendChild(meta);
  if (_jamPlaylist.description) {
    var description = document.createElement("p");
    description.className = "jam-playlist-description";
    description.textContent = _jamPlaylist.description;
    info.appendChild(description);
  }
  header.appendChild(info);
  container.appendChild(header);
  if (favorite) {
    favorite.setAttribute("aria-pressed", _jamPlaylist.favorited_by_me ? "true" : "false");
    favorite.textContent = _jamPlaylist.favorited_by_me ? "Remove from Echo Favorites" : "Save to Echo";
    favorite.disabled = !!_jamFavoritePending[jamItemKey(_jamPlaylist)];
  }
  if (addAll) {
    var resumeReady = _jamPlaylistResumeRequired && _jamPlaylistSelectedPositions.size > 0;
    var exceedsBulkLimit = jamSafeInteger(_jamPlaylistTotal, 0) > JAM_PLAYLIST_MAX_QUEUE_TRACKS;
    addAll.textContent = resumeReady ? "Add remaining songs" : _jamPlaylistRadioSeed ? "Add Song Radio to queue" : "Add entire playlist";
    addAll.disabled = jamPlaylistQueuePending() || _jamPlaylistLoading || !!_jamPlaylistAccessError ||
      !_jamContract || !_jamContract.canControl ||
      (!resumeReady && exceedsBulkLimit) || (_jamPlaylistRadioSeed && !jamPlaylistSelectionAvailable()) ||
      (resumeReady && !jamPlaylistSelectionAvailable());
    if (_jamPlaylistAccessError) {
      addAll.title = "Spotify does not allow Echo to read this playlist's songs";
    } else if (resumeReady) {
      addAll.title = "Continue the interrupted batch without queueing its successful songs again";
    } else if (exceedsBulkLimit) {
      addAll.title = "Echo can queue at most 1,000 songs at once; select a smaller group";
    } else {
      addAll.title = _jamPlaylistRadioSeed
        ? "Add up to the first 250 songs from Spotify's Song Radio in their original order"
        : "Add every playable song from this playlist as one queue batch";
    }
  }
  var back = document.getElementById("jam-playlist-back");
  if (back) back.disabled = jamPlaylistQueuePending();
  document.querySelectorAll(".jam-browser-tab").forEach(function(tab) {
    tab.disabled = jamPlaylistQueuePending();
  });
  renderJamPlaylistSelectionControls();
}

function invalidateJamSongRadioRequest() {
  if (_jamSongRadioController) {
    _jamSongRadioController.abort();
    _jamPlaylistLoading = false;
    jamSetBusy("jam-playlist-items", false);
  }
  _jamSongRadioController = null;
  _jamSongRadioRequestSeq += 1;
}

async function openJamSongRadio(rawTrack, opener) {
  var track = normalizeSpotifyCatalogItem(rawTrack, "track");
  if (!track || jamPlaylistQueuePending()) return;
  openJamPanel(opener);
  invalidateJamSongRadioRequest();
  if (_jamPlaylistController) _jamPlaylistController.abort();
  _jamPlaylistRequestSeq += 1;
  var requestId = _jamSongRadioRequestSeq;
  var participantToken = currentAccessToken;
  var controller = typeof AbortController === "function" ? new AbortController() : null;
  _jamSongRadioController = controller;
  _jamPlaylist = null;
  _jamPlaylistRadioSeed = track;
  _jamPlaylistItems = [];
  _jamPlaylistTotal = 0;
  _jamPlaylistNextOffset = null;
  _jamPlaylistLoading = true;
  _jamPlaylistAccessError = null;
  _jamPlaylistSelectedPositions.clear();
  _jamPlaylistResumeRequired = false;
  _jamPlaylistReturnView = _jamActiveView;
  _jamPlaylistOpener = opener || document.activeElement;
  ["library", "search", "queue", "history"].forEach(function(name) {
    var panel = document.getElementById("jam-" + name + "-section");
    if (panel) panel.hidden = true;
  });
  var detail = document.getElementById("jam-playlist-detail");
  if (detail) detail.hidden = false;
  var summary = document.getElementById("jam-playlist-summary");
  if (summary) {
    summary.innerHTML = "";
    var title = document.createElement("h3");
    title.id = "jam-playlist-detail-title";
    title.appendChild(jamCreateSpotifyLink(track, track.name + " Radio", "jam-spotify-link"));
    summary.appendChild(title);
  }
  ["jam-playlist-favorite", "jam-playlist-add-all", "jam-playlist-add-selected"].forEach(function(id) {
    var button = document.getElementById(id);
    if (button) button.disabled = true;
  });
  var loadMore = document.getElementById("jam-playlist-load-more");
  if (loadMore) loadMore.hidden = true;
  var retry = document.getElementById("jam-radio-retry");
  if (retry) retry.hidden = true;
  var items = document.getElementById("jam-playlist-items");
  if (items) items.innerHTML = "";
  var back = document.getElementById("jam-playlist-back");
  if (back) { back.textContent = "Back to " + _jamActiveView; back.disabled = false; back.focus(); }
  renderJamPlaylistSelectionControls();
  jamSetBusy("jam-playlist-items", true);
  jamSetViewStatus("jam-playlist-status", "Finding Spotify's Song Radio for " + track.name + "...");
  try {
    var options = { headers: jamActorHeaders(participantToken) };
    if (controller) options.signal = controller.signal;
    var response = await fetch(apiUrl("/api/jam/tracks/" + encodeURIComponent(track.spotify_id) + "/radio"), options);
    if (requestId !== _jamSongRadioRequestSeq || participantToken !== currentAccessToken) return;
    if (!response.ok) {
      var message = await jamApiErrorMessage(response, "load Song Radio");
      if (requestId === _jamSongRadioRequestSeq && participantToken === currentAccessToken) {
        jamSetViewStatus("jam-playlist-status", message, "error");
      }
      return;
    }
    var data = await response.json();
    if (requestId !== _jamSongRadioRequestSeq || participantToken !== currentAccessToken) return;
    var playlist = normalizeSpotifyCatalogItem(data.playlist, "playlist");
    if (!playlist || data.seed_track_id !== track.spotify_id) {
      jamSetViewStatus("jam-playlist-status", "Spotify's Song Radio is unavailable for this song right now.", "error");
      return;
    }
    openJamPlaylistDetail(playlist, opener, track);
  } catch (error) {
    if (requestId !== _jamSongRadioRequestSeq || participantToken !== currentAccessToken || (error && error.name === "AbortError")) return;
    jamSetViewStatus("jam-playlist-status", "Spotify's Song Radio is unavailable right now. Try again shortly.", "error");
    debugLog("[jam] song radio error: " + error);
  } finally {
    if (requestId === _jamSongRadioRequestSeq && participantToken === currentAccessToken) {
      _jamSongRadioController = null;
      _jamPlaylistLoading = false;
      jamSetBusy("jam-playlist-items", false);
      if (retry) retry.hidden = !!_jamPlaylist;
    }
  }
}

function openJamPlaylistDetail(rawPlaylist, opener, radioSeed) {
  if (jamPlaylistQueuePending()) return;
  var playlist = normalizeSpotifyCatalogItem(rawPlaylist, "playlist");
  if (!playlist) {
    showJamError("That playlist is unavailable.");
    return;
  }
  closeJamSongMenu(false);
  invalidateJamSongRadioRequest();
  if (_jamPlaylistController) _jamPlaylistController.abort();
  _jamPlaylistRequestSeq += 1;
  _jamPlaylistLoading = false;
  _jamPlaylistAccessError = null;
  _jamPlaylistFailedOffset = 0;
  _jamPlaylistCacheTruncated = false;
  _jamPlaylistCachePositionLimit = JAM_PLAYLIST_MAX_QUEUE_TRACKS;
  _jamPlaylist = playlist;
  _jamPlaylistRadioSeed = radioSeed || null;
  var retry = document.getElementById("jam-radio-retry");
  if (retry) retry.hidden = true;
  _jamPlaylistItems = [];
  _jamPlaylistTotal = _jamPlaylistRadioSeed ? Math.min(playlist.item_count || 0, JAM_SONG_RADIO_MAX_TRACKS) : playlist.item_count;
  _jamPlaylistNextOffset = 0;
  _jamPlaylistSelectedPositions.clear();
  _jamPlaylistResumeRequired = false;
  _jamPlaylistReturnView = _jamActiveView;
  _jamPlaylistOpener = opener || document.activeElement;
  ["library", "search", "queue", "history"].forEach(function(name) {
    var panel = document.getElementById("jam-" + name + "-section");
    if (panel) panel.hidden = true;
  });
  var detail = document.getElementById("jam-playlist-detail");
  if (detail) detail.hidden = false;
  renderJamPlaylistSummary();
  renderJamPlaylistItems();
  jamSetViewStatus("jam-playlist-status", _jamPlaylistRadioSeed ? "Loading Spotify Song Radio songs..." : "Loading playlist songs...");
  fetchJamPlaylistItems(0, false);
  var back = document.getElementById("jam-playlist-back");
  if (back) {
    back.textContent = _jamPlaylistReturnView === "library"
      ? "Back to Library"
      : _jamPlaylistReturnView === "search"
        ? "Back to search results"
        : "Back to " + _jamPlaylistReturnView.charAt(0).toUpperCase() + _jamPlaylistReturnView.slice(1);
    back.focus();
  }
}

function closeJamPlaylistDetail() {
  if (jamPlaylistQueuePending()) {
    jamSetViewStatus("jam-playlist-status", "Wait for the playlist queue operation to finish before leaving this playlist.", "warning");
    return;
  }
  if (_jamPlaylistController) _jamPlaylistController.abort();
  _jamPlaylistRequestSeq += 1;
  _jamPlaylistLoading = false;
  var opener = _jamPlaylistOpener;
  var returnView = _jamPlaylistReturnView || "search";
  setJamView(returnView, false, { preserveContent: returnView === "library" });
  _jamPlaylistOpener = null;
  if (opener && document.contains(opener) && typeof opener.focus === "function") opener.focus();
}

function jamSkippedCount(value) {
  return Array.isArray(value) ? value.length : jamSafeInteger(value, 0);
}

async function fetchJamPlaylistItems(offset, append) {
  if (!_jamPlaylist || _jamPlaylistLoading || _jamPlaylistAccessError) return;
  if (_jamPlaylistController) _jamPlaylistController.abort();
  var controller = typeof AbortController === "function" ? new AbortController() : null;
  _jamPlaylistController = controller;
  var requestId = ++_jamPlaylistRequestSeq;
  var requestedOffset = jamSafeInteger(offset, 0);
  if (_jamPlaylistRadioSeed && requestedOffset >= JAM_SONG_RADIO_MAX_TRACKS) return;
  var expectedSnapshot = jamSafeString(_jamPlaylist.snapshot_id);
  var reloadForSnapshotChange = false;
  _jamPlaylistLoading = true;
  renderJamPlaylistSummary();
  jamSetBusy("jam-playlist-items", true);
  var loadMore = document.getElementById("jam-playlist-load-more");
  if (loadMore) loadMore.disabled = true;
  try {
    var options = { headers: jamActorHeaders() };
    if (controller) options.signal = controller.signal;
    var response = await fetch(apiUrl("/api/jam/playlists/" + encodeURIComponent(_jamPlaylist.spotify_id) + "/items?offset=" + requestedOffset + "&limit=" + JAM_PLAYLIST_PAGE_SIZE), options);
    if (requestId !== _jamPlaylistRequestSeq) return;
    if (!response.ok) {
      var rejection = {};
      try { rejection = await response.clone().json(); } catch (_) { rejection = {}; }
      var errorMessage = await jamApiErrorMessage(response, "load playlist songs");
      if ((response.status === 403 && rejection.error === "playlist_items_forbidden") ||
          rejection.error === "playlist_catalog_unavailable") {
        _jamPlaylistAccessError = {
          code: rejection.error || "playlist_catalog_unavailable",
          message: errorMessage
        };
        _jamPlaylistFailedOffset = requestedOffset;
        if (!append) _jamPlaylistItems = [];
        _jamPlaylistNextOffset = requestedOffset;
        _jamPlaylistSelectedPositions.clear();
        _jamPlaylistResumeRequired = false;
        renderJamPlaylistSummary();
        renderJamPlaylistItems();
      }
      jamSetViewStatus("jam-playlist-status", errorMessage, "error");
      return;
    }
    var data = await response.json();
    if (requestId !== _jamPlaylistRequestSeq) return;
    _jamPlaylistAccessError = null;
    _jamPlaylistFailedOffset = 0;
    var returnedPlaylist = data.playlist
      ? normalizeSpotifyCatalogItem(data.playlist, "playlist")
      : null;
    var returnedSnapshot = returnedPlaylist ? jamSafeString(returnedPlaylist.snapshot_id) : "";
    if (append && (!returnedPlaylist || returnedSnapshot !== expectedSnapshot)) {
      if (returnedPlaylist) _jamPlaylist = returnedPlaylist;
      _jamPlaylistItems = [];
      _jamPlaylistTotal = returnedPlaylist && returnedPlaylist.item_count !== null
        ? returnedPlaylist.item_count
        : jamSafeInteger(data.total, 0);
      if (_jamPlaylistRadioSeed) _jamPlaylistTotal = Math.min(_jamPlaylistTotal, JAM_SONG_RADIO_MAX_TRACKS);
      _jamPlaylistNextOffset = 0;
      _jamPlaylistSelectedPositions.clear();
      _jamPlaylistResumeRequired = false;
      reloadForSnapshotChange = true;
      renderJamPlaylistSummary();
      renderJamPlaylistItems();
      jamSetViewStatus("jam-playlist-status", "This playlist changed on Spotify. Reloading its songs before you select or queue anything...", "warning");
      return;
    }
    if (data.playlist) {
      if (returnedPlaylist) _jamPlaylist = returnedPlaylist;
    }
    var pageItems = jamNormalizeCatalogItems(data.items || [], "track");
    if (_jamPlaylistRadioSeed) pageItems = pageItems.filter(function(item) {
      return item.playlist_position !== null && item.playlist_position < JAM_SONG_RADIO_MAX_TRACKS;
    });
    _jamPlaylistItems = append ? _jamPlaylistItems.concat(pageItems) : pageItems;
    _jamPlaylistTotal = jamSafeInteger(data.total, _jamPlaylist.item_count || _jamPlaylistItems.length);
    if (_jamPlaylistRadioSeed) _jamPlaylistTotal = Math.min(_jamPlaylistTotal, JAM_SONG_RADIO_MAX_TRACKS);
    _jamPlaylist.item_count = _jamPlaylistTotal;
    var suppliedNext = data.next_offset;
    if (suppliedNext === null) {
      _jamPlaylistNextOffset = null;
    } else if (suppliedNext === undefined) {
      _jamPlaylistNextOffset = requestedOffset + pageItems.length < _jamPlaylistTotal
        ? requestedOffset + pageItems.length
        : null;
    } else {
      _jamPlaylistNextOffset = jamSafeInteger(suppliedNext, 0);
    }
    if (_jamPlaylistRadioSeed && _jamPlaylistNextOffset !== null && _jamPlaylistNextOffset >= JAM_SONG_RADIO_MAX_TRACKS) {
      _jamPlaylistNextOffset = null;
    }
    renderJamPlaylistSummary();
    renderJamPlaylistItems();
    var skipped = jamSkippedCount(data.skipped);
    var localCacheNote = "";
    if (data.items_source === "local_cache") {
      var cacheInfo = data.local_cache || {};
      var cachedCount = jamSafeInteger(cacheInfo.cached_count, _jamPlaylistItems.length);
      var cacheTotal = jamSafeInteger(cacheInfo.total, _jamPlaylistTotal);
      _jamPlaylistCacheTruncated = cacheInfo.truncated === true;
      _jamPlaylistCachePositionLimit = jamSafeInteger(
        cacheInfo.position_limit,
        JAM_PLAYLIST_MAX_QUEUE_TRACKS
      );
      localCacheNote = " " + cachedCount + " of " + cacheTotal +
        " songs are cached privately on Echo in 50-song chunks.";
      if (_jamPlaylistCacheTruncated) {
        localCacheNote += " Echo exposes the first " + _jamPlaylistCachePositionLimit +
          " positions; select a smaller group to queue.";
      }
    } else {
      _jamPlaylistCacheTruncated = false;
      _jamPlaylistCachePositionLimit = JAM_PLAYLIST_MAX_QUEUE_TRACKS;
    }
    jamSetViewStatus(
      "jam-playlist-status",
      "Loaded " + _jamPlaylistItems.length + " of " + _jamPlaylistTotal + " songs" + (skipped ? "; " + skipped + " unavailable skipped" : "") + "." +
        (_jamPlaylistRadioSeed ? " Song Radio includes up to Spotify's first 250 songs, in Spotify's order." : "") + localCacheNote,
      skipped ? "warning" : ""
    );
  } catch (error) {
    if (requestId !== _jamPlaylistRequestSeq || (error && error.name === "AbortError")) return;
    jamSetViewStatus("jam-playlist-status", "Playlist songs are unavailable right now.", "error");
    debugLog("[jam] playlist items error: " + error);
  } finally {
    if (requestId === _jamPlaylistRequestSeq) {
      _jamPlaylistLoading = false;
      renderJamPlaylistSummary();
      jamSetBusy("jam-playlist-items", false);
      if (loadMore) {
        loadMore.disabled = false;
        loadMore.hidden = !!_jamPlaylistAccessError || _jamPlaylistNextOffset === null;
      }
      if (reloadForSnapshotChange) fetchJamPlaylistItems(0, false);
    }
  }
}

function renderJamPlaylistItems() {
  var container = document.getElementById("jam-playlist-items");
  if (!container) return;
  container.innerHTML = "";
  if (_jamPlaylistAccessError && _jamPlaylist) {
    container.removeAttribute("role");
    var blocked = document.createElement("div");
    blocked.className = "jam-playlist-access-blocked";
    blocked.setAttribute("role", "alert");
    var title = document.createElement("strong");
    title.textContent = "Echo couldn't load this playlist's next 50 songs";
    blocked.appendChild(title);
    var explanation = document.createElement("p");
    explanation.textContent = "Spotify's normal playlist endpoint blocked this playlist, and Echo's bounded public-catalog fallback did not complete. Retry this 50-song chunk.";
    blocked.appendChild(explanation);
    var retry = document.createElement("button");
    retry.type = "button";
    retry.className = "jam-secondary-btn";
    retry.textContent = "Retry 50-song chunk";
    retry.addEventListener("click", function() {
      var retryOffset = _jamPlaylistFailedOffset;
      _jamPlaylistAccessError = null;
      _jamPlaylistNextOffset = retryOffset;
      renderJamPlaylistSummary();
      renderJamPlaylistItems();
      fetchJamPlaylistItems(retryOffset, retryOffset > 0);
    });
    blocked.appendChild(retry);
    container.appendChild(blocked);
    var blockedLoadMore = document.getElementById("jam-playlist-load-more");
    if (blockedLoadMore) blockedLoadMore.hidden = true;
    renderJamPlaylistSelectionControls();
    return;
  }
  if (_jamPlaylistItems.length) container.setAttribute("role", "list");
  else container.removeAttribute("role");
  _jamPlaylistItems.forEach(function(item) { container.appendChild(jamCreateCatalogCard(item, "playlist-detail")); });
  var loadMore = document.getElementById("jam-playlist-load-more");
  if (loadMore) {
    loadMore.hidden = _jamPlaylistNextOffset === null;
    loadMore.textContent = "Load next 50 songs";
  }
  renderJamPlaylistSelectionControls();
}

function jamRequestId() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
  return "jam-playlist-" + Date.now() + "-" + Math.random().toString(36).slice(2);
}

function jamTrackQueuePending() {
  return !!_jamTrackQueueOperation;
}

function jamTrackQueueFingerprint(track, generation) {
  return JSON.stringify([generation, track.spotify_uri]);
}

function jamTrackAmbiguousRequestMap() {
  if (_jamTrackAmbiguousRequests) return _jamTrackAmbiguousRequests;
  _jamTrackAmbiguousRequests = new Map();
  try {
    var saved = JSON.parse(sessionStorage.getItem(JAM_TRACK_AMBIGUOUS_STORAGE_KEY) || "[]");
    (Array.isArray(saved) ? saved.slice(-16) : []).forEach(function(entry) {
      if (!Array.isArray(entry) || entry.length !== 2) return;
      if (typeof entry[0] !== "string" || typeof entry[1] !== "string") return;
      if (entry[0].length > 512 || !/^[A-Za-z0-9_-]{8,128}$/.test(entry[1])) return;
      _jamTrackAmbiguousRequests.set(entry[0], entry[1]);
    });
  } catch (_) {}
  return _jamTrackAmbiguousRequests;
}

function jamPersistAmbiguousTrackRequests() {
  try {
    var entries = Array.from(jamTrackAmbiguousRequestMap().entries()).slice(-16);
    if (entries.length) sessionStorage.setItem(JAM_TRACK_AMBIGUOUS_STORAGE_KEY, JSON.stringify(entries));
    else sessionStorage.removeItem(JAM_TRACK_AMBIGUOUS_STORAGE_KEY);
  } catch (_) {}
}

function jamTrackQueueRequestRecord(track, generation) {
  var fingerprint = jamTrackQueueFingerprint(track, generation);
  var requests = jamTrackAmbiguousRequestMap();
  return {
    fingerprint: fingerprint,
    request_id: requests.get(fingerprint) || jamRequestId()
  };
}

function jamRememberAmbiguousTrackRequest(record) {
  var requests = jamTrackAmbiguousRequestMap();
  requests.delete(record.fingerprint);
  requests.set(record.fingerprint, record.request_id);
  while (requests.size > 16) requests.delete(requests.keys().next().value);
  jamPersistAmbiguousTrackRequests();
}

function jamForgetAmbiguousTrackRequest(record) {
  var requests = jamTrackAmbiguousRequestMap();
  if (requests.get(record.fingerprint) !== record.request_id) return;
  requests.delete(record.fingerprint);
  jamPersistAmbiguousTrackRequests();
}

function jamBeginTrackQueueOperation(record) {
  if (jamTrackQueuePending()) return null;
  var operation = Object.freeze({
    epoch: _jamTrackQueueEpoch,
    record: record
  });
  _jamTrackQueueOperation = operation;
  applyJamContractToControls();
  return operation;
}

function jamTrackQueueOperationIsCurrent(operation) {
  return !!operation && operation.epoch === _jamTrackQueueEpoch &&
    _jamTrackQueueOperation === operation;
}

function jamFinishTrackQueueOperation(operation) {
  if (!jamTrackQueueOperationIsCurrent(operation)) return false;
  _jamTrackQueueOperation = null;
  applyJamContractToControls();
  return true;
}

function invalidateJamTrackQueueLifecycle() {
  _jamTrackQueueEpoch += 1;
  _jamTrackQueueOperation = null;
  applyJamContractToControls();
}

function jamPlaylistQueueFingerprint(context) {
  return JSON.stringify([
    context.generation,
    context.playlist_id,
    context.snapshot_id || "",
    context.selected_positions === null ? null : context.selected_positions
  ]);
}

function jamPlaylistAmbiguousRequestMap() {
  if (_jamPlaylistAmbiguousRequests) return _jamPlaylistAmbiguousRequests;
  _jamPlaylistAmbiguousRequests = new Map();
  try {
    var saved = JSON.parse(sessionStorage.getItem(JAM_PLAYLIST_AMBIGUOUS_STORAGE_KEY) || "[]");
    (Array.isArray(saved) ? saved.slice(-8) : []).forEach(function(entry) {
      if (!Array.isArray(entry) || entry.length !== 2) return;
      if (typeof entry[0] !== "string" || typeof entry[1] !== "string") return;
      if (entry[0].length > 12000 || !/^[A-Za-z0-9_-]{8,128}$/.test(entry[1])) return;
      _jamPlaylistAmbiguousRequests.set(entry[0], entry[1]);
    });
  } catch (_) {}
  return _jamPlaylistAmbiguousRequests;
}

function jamPersistAmbiguousPlaylistRequests() {
  try {
    var entries = Array.from(jamPlaylistAmbiguousRequestMap().entries()).slice(-8);
    if (entries.length) sessionStorage.setItem(JAM_PLAYLIST_AMBIGUOUS_STORAGE_KEY, JSON.stringify(entries));
    else sessionStorage.removeItem(JAM_PLAYLIST_AMBIGUOUS_STORAGE_KEY);
  } catch (_) {}
}

function jamPlaylistRequestRecord(context) {
  var fingerprint = jamPlaylistQueueFingerprint(context);
  var requests = jamPlaylistAmbiguousRequestMap();
  return {
    fingerprint: fingerprint,
    request_id: requests.get(fingerprint) || jamRequestId()
  };
}

function jamRememberAmbiguousPlaylistRequest(record) {
  var requests = jamPlaylistAmbiguousRequestMap();
  requests.delete(record.fingerprint);
  requests.set(record.fingerprint, record.request_id);
  while (requests.size > 8) requests.delete(requests.keys().next().value);
  jamPersistAmbiguousPlaylistRequests();
}

function jamForgetAmbiguousPlaylistRequest(record) {
  var requests = jamPlaylistAmbiguousRequestMap();
  if (requests.get(record.fingerprint) !== record.request_id) return;
  requests.delete(record.fingerprint);
  jamPersistAmbiguousPlaylistRequests();
}

function jamClearAmbiguousPlaylistRequests() {
  jamPlaylistAmbiguousRequestMap().clear();
  jamPersistAmbiguousPlaylistRequests();
}

function jamPlaylistQueueActionContext(selectedPositions) {
  if (!_jamPlaylist) return null;
  if (selectedPositions !== null && !jamPlaylistSelectionAvailable()) return null;
  if (_jamPlaylistRadioSeed && selectedPositions !== null) selectedPositions = selectedPositions.filter(function(position) {
    return Number.isInteger(position) && position >= 0 && position < JAM_SONG_RADIO_MAX_TRACKS;
  });
  var positions = selectedPositions === null
    ? null
    : Object.freeze(selectedPositions.slice().sort(function(a, b) { return a - b; }));
  return Object.freeze({
    generation: _jamState && _jamState.generation,
    playlist_id: _jamPlaylist.spotify_id,
    playlist_name: _jamPlaylist.name,
    song_radio: !!_jamPlaylistRadioSeed,
    snapshot_id: _jamPlaylist.snapshot_id || null,
    selected_positions: positions,
    track_count: positions === null
      ? (_jamPlaylistTotal !== null && _jamPlaylistTotal !== undefined ? _jamPlaylistTotal : (_jamPlaylist.item_count || 0))
      : positions.length,
    detail_request_seq: _jamPlaylistRequestSeq,
    queue_epoch: _jamPlaylistQueueEpoch
  });
}

function jamPlaylistQueuePayload(context, requestId, confirmed) {
  var payload = {
    generation: context.generation,
    playlist_id: context.playlist_id,
    request_id: requestId,
    confirmed: confirmed,
    snapshot_id: context.snapshot_id
  };
  if (context.selected_positions !== null) payload.selected_positions = context.selected_positions.slice();
  return payload;
}

function jamPlaylistActionIsCurrent(context) {
  return !!_jamPlaylist && _jamPlaylist.spotify_id === context.playlist_id &&
    !!_jamState && _jamState.generation === context.generation &&
    _jamPlaylistRequestSeq === context.detail_request_seq &&
    _jamPlaylistQueueEpoch === context.queue_epoch;
}

function jamSetPlaylistActionStatus(context, message, tone) {
  if (jamPlaylistActionIsCurrent(context)) jamSetViewStatus("jam-playlist-status", message, tone);
}

function jamPlaylistResponsePositions(value) {
  if (!Array.isArray(value)) return [];
  var seen = new Set();
  return value.map(function(entry) {
    if (!entry || typeof entry !== "object") return jamSafeOptionalInteger(entry);
    return jamSafeOptionalInteger(entry.position !== undefined ? entry.position : entry.playlist_position);
  }).filter(function(position) {
    if (position === null || seen.has(position)) return false;
    seen.add(position);
    return true;
  });
}

function applyJamPlaylistSelectionReceipt(context, data) {
  if (context.selected_positions === null || !jamPlaylistActionIsCurrent(context)) return;
  var submitted = context.selected_positions.slice();
  var processed = new Set();
  var skippedPositions = jamPlaylistResponsePositions(data && data.skipped);
  skippedPositions.forEach(function(position) { processed.add(position); });

  var exactQueued = jamPlaylistResponsePositions(data && data.queued_positions);
  if (!exactQueued.length) exactQueued = jamPlaylistResponsePositions(data && data.queued);
  var exactProcessed = jamPlaylistResponsePositions(data && data.processed_positions);
  exactQueued.concat(exactProcessed).forEach(function(position) { processed.add(position); });

  var complete = data && data.complete === true;
  var partial = data && (data.partial === true || data.complete === false || data.ok === false);
  if (complete || !partial) {
    submitted.forEach(function(position) { processed.add(position); });
  } else if (!exactQueued.length && !exactProcessed.length) {
    var queuedRemaining = jamSafeInteger(data && data.queued_count, 0);
    submitted.forEach(function(position) {
      if (processed.has(position) || queuedRemaining <= 0) return;
      processed.add(position);
      queuedRemaining -= 1;
    });
  }

  processed.forEach(function(position) { _jamPlaylistSelectedPositions.delete(position); });
  if (context.song_radio) _jamPlaylistResumeRequired = partial && _jamPlaylistSelectedPositions.size > 0;
  if (_jamPlaylistResumeRequired && _jamPlaylistSelectedPositions.size === 0) {
    _jamPlaylistResumeRequired = false;
  }
  renderJamPlaylistSelectionControls();
}

function applyJamPlaylistEntireReceipt(context, data) {
  if (context.selected_positions !== null || !jamPlaylistActionIsCurrent(context)) return 0;
  var remaining = jamPlaylistResponsePositions(data && data.remaining_positions).filter(function(position) {
    return context.track_count <= 0 || position < context.track_count;
  });
  _jamPlaylistSelectedPositions.clear();
  remaining.forEach(function(position) { _jamPlaylistSelectedPositions.add(position); });
  _jamPlaylistResumeRequired = remaining.length > 0;
  renderJamPlaylistSelectionControls();
  return remaining.length;
}

function jamPlaylistConfirmationMessage(context, trackCount) {
  if (context.song_radio) return "Add " + trackCount + " songs from " + context.playlist_name + " Song Radio to the queue?";
  return context.selected_positions === null
    ? "Add all " + trackCount + " songs from " + context.playlist_name + " to the queue?"
    : "Add " + trackCount + " selected songs from " + context.playlist_name + " to the queue?";
}

async function enqueueJamPlaylist(context) {
  if (!context || jamPlaylistQueuePending() || !jamActionAllowed("control")) return;
  if (_jamPlaylistAccessError) {
    jamSetPlaylistActionStatus(context, _jamPlaylistAccessError.message, "error");
    return;
  }
  if (_jamPlaylistLoading) {
    jamSetPlaylistActionStatus(context, "Wait for the playlist details to finish loading.");
    return;
  }
  var selectedBatch = context.selected_positions !== null;
  if (selectedBatch && !jamPlaylistSelectionAvailable()) {
    jamSetPlaylistActionStatus(context, "Reopen this playlist after Echo finishes updating before adding selected songs.", "error");
    return;
  }
  var trackCount = context.track_count;
  if (selectedBatch && trackCount === 0) {
    jamSetPlaylistActionStatus(context, "Select one or more playlist songs first.");
    return;
  }
  var confirmed = false;
  if (trackCount > 25) {
    confirmed = window.confirm(jamPlaylistConfirmationMessage(context, trackCount));
    if (!confirmed) {
      jamSetPlaylistActionStatus(context, selectedBatch ? "Selected songs were not added." : "Playlist was not added.");
      return;
    }
  }
  var operation = jamBeginPlaylistQueueOperation(context);
  if (!operation) return;
  renderJamPlaylistSummary();
  jamSetPlaylistActionStatus(context, selectedBatch ? "Adding selected songs to the queue..." : "Adding playlist to the queue...");
  var requestRecord = jamPlaylistRequestRecord(context);
  var requestId = requestRecord.request_id;
  // Persist before dispatch. A reload or renderer exit can happen after the
  // server commits but before fetch rejects, so catch is too late to establish
  // the idempotency key needed by the next attempt.
  jamRememberAmbiguousPlaylistRequest(requestRecord);
  var endpoint = selectedBatch
    ? "/api/jam/queue/playlist/selection"
    : "/api/jam/queue/playlist";
  try {
    var response = await fetch(apiUrl(endpoint), {
      method: "POST",
      headers: jamActorHeaders(),
      body: JSON.stringify(jamPlaylistQueuePayload(context, requestId, confirmed))
    });
    if (!response.ok) {
      var rejection = {};
      try { rejection = await response.clone().json(); } catch (_) { rejection = {}; }
      if ((rejection.confirmation_required === true || rejection.error === "confirmation_required") && !confirmed) {
        var serverCount = jamSafeOptionalInteger(rejection.playable_count !== undefined
          ? rejection.playable_count
          : (rejection.track_count || rejection.item_count));
        confirmed = window.confirm(serverCount !== null
          ? jamPlaylistConfirmationMessage(context, serverCount)
          : "Add the available " + (selectedBatch ? "selected songs" : "songs") + " from " + context.playlist_name + " to the queue?");
        if (!confirmed) {
          jamForgetAmbiguousPlaylistRequest(requestRecord);
          jamSetPlaylistActionStatus(context, selectedBatch ? "Selected songs were not added." : "Playlist was not added.");
          return;
        }
        response = await fetch(apiUrl(endpoint), {
          method: "POST",
          headers: jamActorHeaders(),
          body: JSON.stringify(jamPlaylistQueuePayload(context, requestId, true))
        });
      }
    }
    if (!response.ok) {
      jamForgetAmbiguousPlaylistRequest(requestRecord);
      jamSetPlaylistActionStatus(context, await jamApiErrorMessage(response, selectedBatch ? "add selected songs to the queue" : "add playlist to the queue"), "error");
      return;
    }
    var data = await response.json();
    if (!jamPlaylistActionIsCurrent(context)) {
      // Keep the request ID until this exact playlist/snapshot is reopened.
      // Retrying then retrieves the server's cached receipt instead of
      // duplicating a batch whose response arrived after disconnect/cleanup.
      return;
    }
    jamForgetAmbiguousPlaylistRequest(requestRecord);
    var queued = jamSafeInteger(data.queued_count, 0);
    var skipped = jamSkippedCount(data.skipped);
    var failureObject = data.failure && typeof data.failure === "object" ? data.failure : null;
    var interrupted = !!failureObject;
    var failure = jamSafeString(failureObject ? failureObject.message : data.failure);
    var failureRetryAfter = failureObject && failureObject.retry_after !== null && failureObject.retry_after !== undefined
      ? String(failureObject.retry_after).trim()
      : "";
    var retryMessage = failureRetryAfter ? " Try again in " + failureRetryAfter + " seconds." : "";
    applyJamPlaylistSelectionReceipt(context, data);
    var remaining = selectedBatch
      ? _jamPlaylistSelectedPositions.size
      : applyJamPlaylistEntireReceipt(context, data);
    var recoveryMessage = interrupted && remaining
      ? " " + remaining + (remaining === 1 ? " song remains" : " songs remain") +
        (selectedBatch ? " selected." : " selected; use Add remaining songs to continue without duplicating the successful songs.")
      : interrupted
        ? " The batch stopped before Echo could confirm every remaining song."
        : "";
    var warning = interrupted || skipped > 0;
    jamSetPlaylistActionStatus(
      context,
      "Added " + queued + (queued === 1 ? " song" : " songs") + " to the queue" + (skipped ? "; skipped " + skipped + " unavailable" : "") + "." + recoveryMessage + (failure ? " " + failure : "") + retryMessage,
      warning ? "warning" : "success"
    );
    showJamToast("Added " + queued + (queued === 1 ? " song" : " songs") + " from " + context.playlist_name);
    fetchJamState();
  } catch (error) {
    // This is normally already persisted before dispatch; remembering again
    // refreshes its bounded recency without changing the request ID.
    jamRememberAmbiguousPlaylistRequest(requestRecord);
    jamSetPlaylistActionStatus(context, selectedBatch ? "Could not add the selected songs to the queue." : "Could not add that playlist to the queue.", "error");
    debugLog("[jam] playlist queue error: " + error);
  } finally {
    jamFinishPlaylistQueueOperation(operation);
  }
}

function addPlaylistToQueue() {
  var positions = _jamPlaylistResumeRequired ? jamSelectedPlaylistPositions() : null;
  if (positions === null && _jamPlaylistRadioSeed) {
    positions = Array.from({ length: Math.min(_jamPlaylistTotal, JAM_SONG_RADIO_MAX_TRACKS) }, function(_, index) { return index; });
    _jamPlaylistSelectedPositions = new Set(positions);
  }
  return enqueueJamPlaylist(jamPlaylistQueueActionContext(positions));
}

function addSelectedPlaylistTracksToQueue() {
  return enqueueJamPlaylist(jamPlaylistQueueActionContext(jamSelectedPlaylistPositions()));
}

function jamDateValue(value) {
  if (value === null || value === undefined || value === "") return null;
  var date;
  if (typeof value === "number" || /^\d+$/.test(String(value))) {
    var numeric = Number(value);
    if (numeric < 100000000000) numeric *= 1000;
    date = new Date(numeric);
  } else {
    date = new Date(value);
  }
  return Number.isNaN(date.getTime()) ? null : date;
}

function jamHistoryEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  var trackSource = raw.track && typeof raw.track === "object" ? Object.assign({}, raw.track) : {};
  trackSource.kind = "track";
  trackSource.spotify_id = trackSource.spotify_id || raw.spotify_id || raw.track_id || raw.track_spotify_id;
  trackSource.spotify_uri = trackSource.spotify_uri || trackSource.uri || raw.spotify_uri || raw.track_uri;
  trackSource.spotify_url = trackSource.spotify_url || trackSource.url || raw.spotify_url || raw.track_url;
  trackSource.name = trackSource.name || raw.name || raw.track_name;
  trackSource.artist = trackSource.artist || trackSource.artist_name || raw.artist || raw.track_artist;
  trackSource.artwork_url = trackSource.artwork_url || trackSource.album_art_url || raw.artwork_url || raw.album_art_url;
  if (trackSource.duration_ms === undefined || trackSource.duration_ms === null) {
    trackSource.duration_ms = raw.duration_ms;
  }
  var track = normalizeSpotifyCatalogItem(trackSource, "track");
  var playlistSource = raw.playlist && typeof raw.playlist === "object" ? Object.assign({}, raw.playlist) : null;
  if (!playlistSource && (raw.playlist_id || raw.playlist_spotify_id)) {
    playlistSource = {
      kind: "playlist",
      spotify_id: raw.playlist_id || raw.playlist_spotify_id,
      spotify_uri: raw.playlist_uri,
      spotify_url: raw.playlist_url,
      name: raw.playlist_name || "Playlist"
    };
  }
  if (playlistSource) playlistSource.kind = "playlist";
  var playlist = playlistSource ? normalizeSpotifyCatalogItem(playlistSource, "playlist") : null;
  var contributor = jamNormalizeContributor(raw.added_by_name || raw.added_by || raw.added_by_actor_id);
  return {
    track: track,
    track_name: track ? track.name : jamSafeString(raw.track_name || raw.name) || "Unknown track",
    artist: track ? track.artist : jamSafeString(raw.artist || raw.track_artist),
    playlist: playlist,
    added_by: contributor ? contributor.display_name : "Unknown",
    played_at: jamDateValue(raw.played_at_ms !== undefined ? raw.played_at_ms : raw.played_at),
    added_at: jamDateValue(raw.added_at_ms !== undefined ? raw.added_at_ms : raw.added_at)
  };
}

function jamAppendHistoryTime(parent, label, date) {
  var row = document.createElement("div");
  row.className = "jam-history-meta-row";
  row.appendChild(document.createTextNode(label + " "));
  if (date) {
    var time = document.createElement("time");
    time.dateTime = date.toISOString();
    time.textContent = date.toLocaleString();
    row.appendChild(time);
  } else {
    row.appendChild(document.createTextNode("Unknown"));
  }
  parent.appendChild(row);
}

function jamHistoryEmptyExplanation() {
  return "Nothing has played through Echo yet. History records only songs added through Echo and then observed playing. Songs opened or played directly in Spotify are not recorded because Echo has no Jam adder attribution.";
}

function jamHistoryQueueActionTitle(contract) {
  contract = contract || _jamContract || evaluateJamServerContract(null);
  if (jamTrackQueuePending()) return "Wait for the current song to finish adding";
  if (!contract.compatible) return contract.compatibilityMessage || "Queue controls are unavailable until Echo finishes updating";
  if (!contract.active) return "Start a Jam to add this song to the queue";
  if (contract.skipReconciliationPending) return "Wait for Echo to finish confirming the last Skip";
  if (!contract.spotifyConnected) return "Connect Spotify before adding songs to the queue";
  if (!contract.canControl) return "Queue controls are unavailable until the active Jam is ready";
  return "Add this song to the active Jam queue";
}

function renderJamHistory(items) {
  var list = document.getElementById("jam-history-list");
  if (!list) return 0;
  list.innerHTML = "";
  var rendered = 0;
  (items || []).forEach(function(raw) {
    var entry = jamHistoryEntry(raw);
    if (!entry) return;
    var row = document.createElement("li");
    row.className = "jam-history-item";
    row.appendChild(jamCreateArtwork(entry.track || { artwork_url: "" }, "jam-result-art"));
    var content = document.createElement("div");
    content.className = "jam-history-content";
    if (entry.track) content.appendChild(jamCreateSpotifyLink(entry.track, entry.track_name, "jam-result-name jam-spotify-link"));
    else {
      var name = document.createElement("span");
      name.className = "jam-result-name";
      name.textContent = entry.track_name;
      content.appendChild(name);
    }
    var artist = document.createElement("div");
    artist.className = "jam-result-artist";
    artist.textContent = entry.artist || "Unknown artist";
    content.appendChild(artist);
    jamAppendHistoryTime(content, "Played", entry.played_at);
    jamAppendHistoryTime(content, "Added", entry.added_at);
    var addedBy = document.createElement("div");
    addedBy.className = "jam-history-meta-row";
    addedBy.textContent = "Added by " + entry.added_by;
    content.appendChild(addedBy);
    if (entry.playlist) {
      var provenance = document.createElement("div");
      provenance.className = "jam-history-meta-row jam-history-playlist";
      provenance.appendChild(document.createTextNode("From "));
      provenance.appendChild(jamCreateSpotifyLink(entry.playlist, entry.playlist.name, "jam-spotify-link"));
      content.appendChild(provenance);
    }
    row.appendChild(content);
    if (entry.track) {
      var queueButton = document.createElement("button");
      queueButton.type = "button";
      queueButton.className = "jam-primary-btn jam-history-queue-btn";
      queueButton.textContent = "Add to queue";
      queueButton.setAttribute(
        "aria-label",
        "Add " + entry.track_name + " by " + (entry.artist || "unknown artist") + " to queue"
      );
      var contract = _jamContract || evaluateJamServerContract(null);
      queueButton.disabled = jamTrackQueuePending() || !contract.canControl;
      queueButton.title = jamHistoryQueueActionTitle(contract);
      queueButton.setAttribute("aria-description", queueButton.title);
      queueButton.onclick = async function() {
        if (await addToQueue(entry.track)) {
          jamSetViewStatus("jam-history-status", "Added " + entry.track_name + " to the queue.", "success");
        }
      };
      row.appendChild(queueButton);
    }
    list.appendChild(row);
    rendered += 1;
  });
  if (!rendered) {
    var empty = document.createElement("li");
    empty.className = "jam-history-empty";
    empty.textContent = jamHistoryEmptyExplanation();
    list.appendChild(empty);
  }
  return rendered;
}

async function loadJamHistory(offset) {
  if (_jamHistoryController) _jamHistoryController.abort();
  var controller = typeof AbortController === "function" ? new AbortController() : null;
  _jamHistoryController = controller;
  var requestId = ++_jamHistoryRequestSeq;
  var requestedHistoryRevision = jamSafeOptionalInteger(_jamState && _jamState.history_revision);
  var requestedOffset = jamSafeInteger(offset, 0);
  var sort = document.getElementById("jam-history-sort");
  var direction = document.getElementById("jam-history-direction");
  var query = "?sort=" + encodeURIComponent(sort ? sort.value : "played_at") +
    "&direction=" + encodeURIComponent(direction ? direction.value : "desc") +
    "&offset=" + requestedOffset + "&limit=" + JAM_HISTORY_PAGE_SIZE;
  jamSetBusy("jam-history-list", true);
  jamSetViewStatus("jam-history-status", "Loading play history...");
  jamSetPager("jam-history", requestedOffset, JAM_HISTORY_PAGE_SIZE, _jamHistoryTotal, null, "play", true);
  try {
    var options = { headers: jamActorHeaders() };
    if (controller) options.signal = controller.signal;
    var response = await fetch(apiUrl("/api/jam/history" + query), options);
    if (requestId !== _jamHistoryRequestSeq) return;
    if (!response.ok) {
      jamSetViewStatus("jam-history-status", await jamApiErrorMessage(response, "load play history"), "error");
      return;
    }
    var data = await response.json();
    if (requestId !== _jamHistoryRequestSeq) return;
    var items = Array.isArray(data) ? data : (data.items || []);
    _jamHistoryOffset = jamSafeInteger(data.offset, requestedOffset);
    _jamHistoryTotal = jamSafeInteger(data.total, items.length);
    var suppliedNext = data.next_offset;
    _jamHistoryNextOffset = suppliedNext === null || suppliedNext === undefined
      ? (_jamHistoryOffset + items.length < _jamHistoryTotal ? _jamHistoryOffset + JAM_HISTORY_PAGE_SIZE : null)
      : jamSafeInteger(suppliedNext, 0);
    _jamHistoryLoaded = true;
    _jamHistoryLoadedRevision = requestedHistoryRevision;
    var rendered = renderJamHistory(items);
    jamSetViewStatus("jam-history-status", rendered ? "Play history loaded." : jamHistoryEmptyExplanation());
  } catch (error) {
    if (requestId !== _jamHistoryRequestSeq || (error && error.name === "AbortError")) return;
    jamSetViewStatus("jam-history-status", "Play history is unavailable right now.", "error");
    debugLog("[jam] history load error: " + error);
  } finally {
    if (requestId === _jamHistoryRequestSeq) {
      jamSetBusy("jam-history-list", false);
      jamSetPager("jam-history", _jamHistoryOffset, JAM_HISTORY_PAGE_SIZE, _jamHistoryTotal, _jamHistoryNextOffset, "play", false);
    }
  }
}

async function addToQueue(track) {
  var normalizedTrack = normalizeSpotifyCatalogItem(Object.assign({}, track, { kind: "track" }), "track");
  if (!normalizedTrack || jamTrackQueuePending() || !jamActionAllowed("control")) return false;
  var generation = jamSafeOptionalInteger(_jamState && _jamState.generation);
  if (generation === null) {
    showJamError("Add to queue is unavailable until the Jam state refreshes.");
    return false;
  }
  var requestRecord = jamTrackQueueRequestRecord(normalizedTrack, generation);
  var operation = jamBeginTrackQueueOperation(requestRecord);
  if (!operation) return false;
  // Persist before dispatch so a renderer exit or interrupted response can
  // safely retry the same logical add against the server's idempotency cache.
  jamRememberAmbiguousTrackRequest(requestRecord);
  try {
    var resp = await fetch(apiUrl("/api/jam/queue"), {
      method: "POST",
      headers: jamActorHeaders(),
      body: JSON.stringify({
        spotify_uri: normalizedTrack.spotify_uri,
        name: normalizedTrack.name,
        artist: normalizedTrack.artist,
        album_art_url: normalizedTrack.artwork_url,
        duration_ms: normalizedTrack.duration_ms,
        generation: generation,
        request_id: requestRecord.request_id
      })
    });
    if (!resp.ok) {
      if (jamTrackQueueOperationIsCurrent(operation)) jamForgetAmbiguousTrackRequest(requestRecord);
      showJamError(await jamApiErrorMessage(resp, "add that song to the queue"));
      return false;
    }
    if (!jamTrackQueueOperationIsCurrent(operation)) return false;
    jamForgetAmbiguousTrackRequest(requestRecord);
    await fetchJamState();
    return true;
  } catch (e) {
    jamRememberAmbiguousTrackRequest(requestRecord);
    if (jamTrackQueueOperationIsCurrent(operation)) {
      showJamError("The add-to-queue response was interrupted. Try the same song again; Echo will reuse its request safely.");
    }
    debugLog("[jam] addToQueue error: " + e);
    return false;
  } finally {
    jamFinishTrackQueueOperation(operation);
  }
}

// ──────────────────────────────────────────
// Join / Leave
// ──────────────────────────────────────────

async function joinJam() {
  try {
    if (!jamActionAllowed("join")) return;
    await detectJamSourceHost();
    if (_jamSessionState && _jamSessionState.requestJoin) {
      _jamSessionState.requestJoin();
      syncJamButtonsFromState();
    }
    var identity = room && room.localParticipant ? room.localParticipant.identity : "";
    var resp = await fetch(apiUrl("/api/jam/join"), {
      method: "POST",
      headers: jamActorHeaders(),
      body: JSON.stringify({ identity: identity, generation: _jamState && _jamState.generation })
    });
    if (!resp.ok) {
      if (_jamSessionState && _jamSessionState.joinRejected) {
        _jamSessionState.joinRejected("join-status-" + resp.status);
        syncJamButtonsFromState();
      }
      showJamError("Join failed (status " + resp.status + ")");
      debugLog("[jam] joinJam server error: " + resp.status);
      return;
    }
    if (_jamSessionState && _jamSessionState.joinAccepted) {
      var joinedGeneration = Number(_jamState && _jamState.generation);
      _jamListeningGeneration = Number.isFinite(joinedGeneration) ? joinedGeneration : null;
      _jamSessionState.joinAccepted();
      syncJamButtonsFromState();
    }
    // Keep legacy source hosts from hearing a doubled relay. Native takeover
    // may explicitly enable this synced relay as the source PC's monitor.
    muteSourceHostRelayIfNeeded(true);
    // Start receiving audio via WebSocket
    startJamAudioStream();
    fetchJamState();
  } catch (e) {
    if (_jamSessionState && _jamSessionState.joinRejected) {
      _jamSessionState.joinRejected(e && e.message ? e.message : "join-error");
      syncJamButtonsFromState();
    }
    showJamError("Join failed: " + e.message);
    debugLog("[jam] joinJam error: " + e);
  }
}

async function leaveJam() {
  try {
    if (_jamSessionState && _jamSessionState.requestLeave) {
      _jamSessionState.requestLeave();
      syncJamButtonsFromState();
    }
    clearJamReconnectTimer();
    // Serialize an in-flight idempotent rejoin ahead of leave. Otherwise a slow
    // rejoin response could recreate server membership after leave succeeded.
    if (_jamRejoinPromise) await _jamRejoinPromise.catch(function() {});
    var identity = room && room.localParticipant ? room.localParticipant.identity : "";
    var resp = await fetch(apiUrl("/api/jam/leave"), {
      method: "POST",
      headers: jamActorHeaders(),
      body: JSON.stringify({
        identity: identity,
        generation: _jamListeningGeneration === null
          ? (_jamState && _jamState.generation)
          : _jamListeningGeneration
      })
    });
    if (!resp.ok) {
      if (_jamSessionState && _jamSessionState.leaveFailed) {
        _jamSessionState.leaveFailed("leave-status-" + resp.status);
        syncJamButtonsFromState();
      }
      debugLog("[jam] leaveJam server error: " + resp.status);
      if (!_jamAudioWs) scheduleJamReconnect(0);
      return;
    }
    if (_jamSessionState && _jamSessionState.leaveSucceeded) {
      _jamSessionState.leaveSucceeded();
      syncJamButtonsFromState();
    }
    _jamListeningGeneration = null;
    clearJamReconnectTimer();
    // Intentionally stop stream after leave API success so a transient server-side
    // leave failure does not silently drop local jam audio while still joined.
    stopJamAudioStream();
    fetchJamState();
  } catch (e) {
    if (_jamSessionState && _jamSessionState.leaveFailed) {
      _jamSessionState.leaveFailed(e && e.message ? e.message : "leave-error");
      syncJamButtonsFromState();
    }
    if (!_jamAudioWs) scheduleJamReconnect(0);
    showJamError("Leave failed: " + e.message);
    debugLog("[jam] leaveJam error: " + e);
  }
}

// ──────────────────────────────────────────
// State Polling
// ──────────────────────────────────────────

function jamHistoryNeedsRefresh(state) {
  var revision = jamSafeOptionalInteger(state && state.history_revision);
  return _jamActiveView === "history" && _jamHistoryLoaded && revision !== null &&
    revision !== _jamHistoryLoadedRevision;
}

async function fetchJamState() {
  // Native source state is local to this PC and intentionally independent of
  // room/login state. Refresh it alongside each server Jam poll.
  refreshJamSourceLocalControl();
  var requestId = _jamStateRequestGate.begin();
  try {
    var resp = await fetch(apiUrl("/api/jam/state"), {
      headers: { "Authorization": "Bearer " + adminToken }
    });
    if (!_jamStateRequestGate.isCurrent(requestId)) return;
    if (!resp.ok) {
      _jamState = null;
      _jamContract = unavailableJamContract("Jam status is unavailable — controls are paused");
      renderJamContractStatus();
      applyJamContractToControls();
      return;
    }
    var nextState = await resp.json();
    if (!_jamStateRequestGate.isCurrent(requestId)) return;
    reconcileJamListeningWithServer(nextState);
    _jamState = nextState;
    _jamContract = evaluateJamServerContract(_jamState);
    renderJamContractStatus();
    applyJamContractToControls();
    stopJamForCompatibilityFailure();
    renderJamPanel();
    updateNowPlayingBanner(_jamState);
    startPendingJamAudioIfNeeded();
    if (jamHistoryNeedsRefresh(_jamState)) loadJamHistory(_jamHistoryOffset);
  } catch (e) {
    if (!_jamStateRequestGate.isCurrent(requestId)) return;
    _jamState = null;
    _jamContract = unavailableJamContract("Jam status is unavailable — controls are paused");
    renderJamContractStatus();
    applyJamContractToControls();
    debugLog("[jam] state poll error: " + e);
  }
}

function renderJamPanel() {
  if (!_jamState) return;
  var contract = _jamContract || evaluateJamServerContract(_jamState);
  var identity = room && room.localParticipant ? room.localParticipant.identity : "";

  // Spotify status
  var statusEl = document.getElementById("jam-spotify-status");
  if (statusEl) {
    if (!isEffectiveJamSourceHost() && !_jamState.spotify_connected) {
      statusEl.textContent = "Host needs to connect Spotify";
    } else {
      statusEl.textContent = _jamState.spotify_connected ? "Spotify Connected" : "Not Connected";
    }
    statusEl.className = "jam-spotify-status " + (_jamState.spotify_connected ? "connected" : "");
  }

  renderJamSpotifySetup();

  // Host controls visibility (show if spotify is connected)
  var hostControls = document.getElementById("jam-host-controls");
  if (hostControls) {
    hostControls.style.display = _jamState.spotify_connected ? "" : "none";
  }

  // Strip -XXXX reconnect suffixes for identity comparison
  var idBase = typeof getIdentityBase === "function" ? getIdentityBase : function(id) { return id; };
  var myBase = idBase(identity);

  var startBtn = document.getElementById("jam-start-btn");
  var stopBtn = document.getElementById("jam-stop-music-btn");
  var endBtn = document.getElementById("jam-end-btn");
  var skipBtn = document.getElementById("jam-skip-btn");
  if (startBtn) {
    startBtn.style.display = _jamState.active ? "none" : "";
    startBtn.disabled = _jamStartPending || !contract.canStart;
  }
  if (stopBtn) {
    stopBtn.style.display = _jamState.active && contract.playbackStopSupported ? "" : "none";
    stopBtn.disabled = !contract.canStopPlayback;
  }
  if (endBtn) {
    var isExactHost = !!identity && _jamState.host_identity === identity;
    endBtn.style.display = _jamState.active && isExactHost ? "" : "none";
    endBtn.disabled = !contract.compatible;
  }
  if (skipBtn) {
    skipBtn.style.display = _jamState.active ? "" : "none";
    skipBtn.disabled = !contract.canControl;
  }

  // Now Playing
  renderNowPlaying(_jamState.now_playing);

  // Queue
  renderQueue(_jamState.queue || []);

  var isListening = false;
  if (_jamState.listeners && myBase) {
    for (var li = 0; li < _jamState.listeners.length; li++) {
      if (idBase(_jamState.listeners[li]) === myBase) { isListening = true; break; }
    }
  }
  var joinBtn = document.getElementById("jam-join-btn");
  var leaveBtn = document.getElementById("jam-leave-btn");
  var listenCount = document.getElementById("jam-listener-count");
  if (listenCount) listenCount.textContent = (_jamState.listener_count || 0) + " listening";

  if (_jamSessionState && _jamSessionState.snapshot) {
    // Rendering should be presentation-only: do not mutate state-machine transitions
    // from polling snapshots. Join/leave transitions are driven in explicit API
    // response callbacks (joinJam/leaveJam) and stream lifecycle handlers.
    syncJamButtonsFromState();
  } else {
    if (joinBtn) {
      joinBtn.style.display = (!isListening && _jamState.active) ? "" : "none";
      joinBtn.disabled = !contract.canJoin;
    }
    if (leaveBtn) leaveBtn.style.display = (isListening && _jamState.active) ? "" : "none";
  }

  // Jam actions visible only when jam is active
  var actionsSection = document.getElementById("jam-actions-section");
  if (actionsSection) actionsSection.style.display = (_jamState.active && contract.compatible) ? "" : "none";

  renderJamContractStatus();
  applyJamContractToControls();
}

function renderNowPlaying(np) {
  syncJamAudioVisualizer(np);
  var container = document.getElementById("jam-now-playing");
  if (!container) return;
  if (!np || !np.name || !np.is_playing) {
    container.innerHTML = '<div class="jam-now-playing-empty">No music playing</div>';
    container.removeAttribute("role");
    container.removeAttribute("tabindex");
    container.removeAttribute("aria-label");
    container.style.cursor = "";
    container.title = "";
    container.onclick = null;
    container.onkeydown = null;
    return;
  }
  var progress = np.duration_ms > 0 ? Math.min(100, (np.progress_ms / np.duration_ms) * 100) : 0;
  var track = normalizeSpotifyCatalogItem(Object.assign({}, np, { kind: "track" }), "track");
  container.innerHTML = "";
  container.appendChild(jamCreateArtwork({ artwork_url: jamSafeArtworkUrl(np.album_art_url || np.artwork_url) }, "jam-now-playing-art"));
  var info = document.createElement("div");
  info.className = "jam-now-playing-info";
  var title = track
    ? jamCreateSpotifyLink(track, jamSafeString(np.name), "jam-now-playing-name jam-spotify-link")
    : document.createElement("div");
  if (!track) {
    title.className = "jam-now-playing-name";
    title.textContent = jamSafeString(np.name);
  }
  info.appendChild(title);
  var artist = document.createElement("div");
  artist.className = "jam-now-playing-artist";
  artist.textContent = jamSafeString(np.artist);
  info.appendChild(artist);
  container.appendChild(info);
  var progressTrack = document.createElement("div");
  progressTrack.className = "jam-progress";
  var progressBar = document.createElement("div");
  progressBar.className = "jam-progress-bar";
  progressBar.style.width = progress.toFixed(1) + "%";
  progressTrack.appendChild(progressBar);
  container.appendChild(progressTrack);
  var nowPlayingName = container.querySelector(".jam-now-playing-name");
  var nowPlayingArtist = container.querySelector(".jam-now-playing-artist");
  if (nowPlayingName) nowPlayingName.title = np.name || "";
  if (nowPlayingArtist) nowPlayingArtist.title = np.artist || "";

  // Click now-playing card to join jam if not already listening
  if (!_jamAudioWs && _jamState && _jamState.active && !track) {
    container.style.cursor = "pointer";
    container.title = "Join the Jam";
    container.setAttribute("role", "button");
    container.setAttribute("tabindex", "0");
    container.setAttribute("aria-label", "Join Jam — " + np.name + " by " + np.artist + " is playing");
    container.onclick = function() { joinJam(); };
    container.onkeydown = function(event) {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      joinJam();
    };
  } else {
    container.style.cursor = "";
    container.title = "";
    container.removeAttribute("role");
    container.removeAttribute("tabindex");
    container.removeAttribute("aria-label");
    container.onclick = null;
    container.onkeydown = null;
  }
}

function jamQueueFallbackRenderSignature(queue) {
  return JSON.stringify((Array.isArray(queue) ? queue : []).map(function(track) {
    var playlist = track && track.playlist && typeof track.playlist === "object" ? track.playlist : {};
    return [
      jamQueueEntryId(track),
      jamSafeString(track && track.delivery_state),
      !!(track && track.can_remove),
      jamSafeString(track && track.spotify_uri),
      jamSafeString(track && track.name),
      jamSafeString(track && track.artist),
      jamSafeString(track && (track.album_art_url || track.artwork_url)),
      jamSafeString(track && (track.added_by_name || track.added_by || track.added_by_actor_id)),
      jamSafeString(playlist.spotify_uri || playlist.uri),
      jamSafeString(playlist.name)
    ];
  }));
}

function jamQueueRenderSignature(queue) {
  var revision = jamSafeOptionalInteger(_jamState && _jamState.queue_revision);
  var queueKey = revision === null
    ? "fallback:" + jamQueueFallbackRenderSignature(queue)
    : "revision:" + revision;
  var nowPlaying = _jamState && _jamState.now_playing;
  return JSON.stringify([
    jamSafeOptionalInteger(_jamState && _jamState.generation),
    queueKey,
    jamSafeString(nowPlaying && nowPlaying.spotify_uri),
    !!(nowPlaying && nowPlaying.is_playing)
  ]);
}

function captureJamQueueFocus(container) {
  var active = document.activeElement;
  if (!active || !container.contains(active)) return null;
  var row = active.closest(".jam-queue-item");
  if (!row) return null;
  var rows = Array.prototype.slice.call(container.querySelectorAll(".jam-queue-item"));
  return {
    entry_id: jamSafeString(row.getAttribute("data-queue-entry-id")),
    row_index: rows.indexOf(row),
    control: jamSafeString(active.getAttribute("data-jam-queue-control"))
  };
}

function restoreJamQueueFocus(container, focusState) {
  if (!focusState) return;
  var rows = Array.prototype.slice.call(container.querySelectorAll(".jam-queue-item"));
  var row = rows.find(function(candidate) {
    return candidate.getAttribute("data-queue-entry-id") === focusState.entry_id;
  });
  if (!row && rows.length) row = rows[Math.max(0, Math.min(focusState.row_index, rows.length - 1))];
  var target = null;
  if (row && focusState.control) {
    target = Array.prototype.find.call(row.querySelectorAll("[data-jam-queue-control]"), function(candidate) {
      return candidate.getAttribute("data-jam-queue-control") === focusState.control && !candidate.disabled;
    });
  }
  if (!target && row) target = row.querySelector("input:not(:disabled), button:not(:disabled), a[href]");
  if (!target) target = document.getElementById("jam-queue-remove-selected");
  if (!target || target.disabled) target = document.getElementById("jam-view-queue-tab");
  if (!target || target.disabled || typeof target.focus !== "function") return;
  try { target.focus({ preventScroll: true }); } catch (_) { target.focus(); }
}

function syncJamQueueInteractiveState() {
  var canControl = !!_jamContract && _jamContract.canControl;
  document.querySelectorAll("#jam-queue-list .jam-queue-item").forEach(function(row) {
    var entryId = jamSafeString(row.getAttribute("data-queue-entry-id"));
    var checkbox = row.querySelector(".jam-queue-select");
    var removeButton = row.querySelector(".jam-queue-remove-one");
    if (checkbox) {
      checkbox.checked = _jamQueueSelectedEntryIds.has(entryId);
      checkbox.disabled = _jamQueueRemovalPending || !canControl;
    }
    if (removeButton) removeButton.disabled = _jamQueueRemovalPending || !canControl;
  });
}

function renderQueue(queue) {
  var container = document.getElementById("jam-queue-list");
  if (!container) return;
  queue = Array.isArray(queue) ? queue : [];
  pruneJamQueueSelection(queue);
  renderJamQueueRemovalControls(queue);
  syncJamQueueInteractiveState();
  var section = document.getElementById("jam-queue-section");
  if (section && section.hidden) return;
  var renderKey = jamQueueRenderSignature(queue);
  if (_jamQueueRenderKey === renderKey) return;
  var focusState = captureJamQueueFocus(container);
  _jamQueueRenderKey = renderKey;
  if (!queue.length) {
    container.setAttribute("role", "list");
    container.innerHTML = '<div class="jam-queue-empty" role="listitem">Queue is empty</div>';
    restoreJamQueueFocus(container, focusState);
    return;
  }
  container.setAttribute("role", "list");
  container.innerHTML = "";
  queue.forEach(function(track, index) {
    var normalizedTrack = normalizeSpotifyCatalogItem(Object.assign({}, track, { kind: "track" }), "track");
    var item = document.createElement("div");
    item.className = "jam-queue-item";
    item.setAttribute("role", "listitem");
    var entryId = jamQueueEntryId(track);
    var removable = jamQueueEntryRemovable(track);
    if (entryId) item.setAttribute("data-queue-entry-id", entryId);
    item.classList.toggle("jam-queue-item-removable", removable);
    item.classList.toggle("jam-queue-item-locked", !removable);

    var choice = document.createElement("label");
    choice.className = "jam-queue-choice";
    if (removable) {
      var checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "jam-queue-select";
      checkbox.checked = _jamQueueSelectedEntryIds.has(entryId);
      checkbox.disabled = _jamQueueRemovalPending || !(_jamContract && _jamContract.canControl);
      checkbox.setAttribute("data-jam-queue-control", "select");
      checkbox.setAttribute("aria-label", jamQueueSelectionLabel(track, index));
      checkbox.onchange = function() {
        if (checkbox.checked) _jamQueueSelectedEntryIds.add(entryId);
        else _jamQueueSelectedEntryIds.delete(entryId);
        renderJamQueueRemovalControls(queue);
      };
      choice.appendChild(checkbox);
    } else {
      var lockedIcon = document.createElement("span");
      lockedIcon.className = "jam-queue-lock-icon";
      lockedIcon.setAttribute("aria-hidden", "true");
      lockedIcon.textContent = "\u2022";
      choice.appendChild(lockedIcon);
    }
    item.appendChild(choice);
    item.appendChild(jamCreateArtwork({ artwork_url: jamSafeArtworkUrl(track.album_art_url || track.artwork_url) }, "jam-result-art"));
    var info = document.createElement("div");
    info.className = "jam-result-info";
    var trackName = jamSafeString(track.name) || "Unknown track";
    var name = normalizedTrack
      ? jamCreateSpotifyLink(normalizedTrack, trackName, "jam-result-name jam-spotify-link")
      : document.createElement("div");
    if (normalizedTrack) name.setAttribute("data-jam-queue-control", "track-link");
    if (!normalizedTrack) {
      name.className = "jam-result-name";
      name.textContent = trackName;
    }
    info.appendChild(name);
    var artist = document.createElement("div");
    artist.className = "jam-result-artist";
    var addedBy = jamSafeString(track.added_by_name || track.added_by || track.added_by_actor_id);
    artist.textContent = (jamSafeString(track.artist) || "Unknown artist") + (addedBy ? " \u00b7 Added by " + addedBy : "");
    info.appendChild(artist);
    var playlistRaw = track.playlist && typeof track.playlist === "object"
      ? Object.assign({}, track.playlist, { kind: "playlist" })
      : null;
    var playlist = playlistRaw ? normalizeSpotifyCatalogItem(playlistRaw, "playlist") : null;
    if (playlist) {
      var provenance = document.createElement("div");
      provenance.className = "jam-queue-provenance";
      provenance.appendChild(document.createTextNode("From "));
      var playlistLink = jamCreateSpotifyLink(playlist, playlist.name, "jam-spotify-link");
      playlistLink.setAttribute("data-jam-queue-control", "playlist-link");
      provenance.appendChild(playlistLink);
      info.appendChild(provenance);
    }
    if (!removable) {
      var lockedReason = document.createElement("div");
      lockedReason.className = "jam-queue-lock-reason";
      lockedReason.textContent = jamQueueLockedReason(track, index);
      info.appendChild(lockedReason);
    }
    item.appendChild(info);
    if (removable) {
      var removeButton = document.createElement("button");
      removeButton.type = "button";
      removeButton.className = "jam-secondary-btn jam-queue-remove-one";
      removeButton.textContent = "Remove";
      removeButton.disabled = _jamQueueRemovalPending || !(_jamContract && _jamContract.canControl);
      removeButton.setAttribute("data-jam-queue-control", "remove");
      removeButton.setAttribute("aria-label", jamQueueRemoveLabel(track, index));
      removeButton.onclick = function() { removeJamQueueEntries([entryId]); };
      item.appendChild(removeButton);
    }
    name.title = name.textContent;
    artist.title = artist.textContent;
    container.appendChild(item);
  });
  restoreJamQueueFocus(container, focusState);
}

function jamQueueEntryId(track) {
  return jamSafeString(track && track.queue_entry_id);
}

function jamQueueEntryRemovable(track) {
  return !!track && track.can_remove === true &&
    jamSafeString(track.delivery_state) === "pending" && !!jamQueueEntryId(track);
}

function jamQueueTrackDescription(track, index) {
  var name = jamSafeString(track && track.name) || "Unknown track";
  var artist = jamSafeString(track && track.artist);
  return name + (artist ? " by " + artist : "") + ", queue position " + (index + 1);
}

function jamQueueSelectionLabel(track, index) {
  return "Select " + jamQueueTrackDescription(track, index) + " for removal";
}

function jamQueueRemoveLabel(track, index) {
  return "Remove " + jamQueueTrackDescription(track, index) + " from queue";
}

function jamQueueLockedReason(track, index) {
  var deliveryState = jamSafeString(track && track.delivery_state);
  if (deliveryState === "commit_unknown") {
    return "Spotify delivery could not be verified. End Jam and start a new one to recover.";
  }
  var nowPlayingUri = jamSafeString(_jamState && _jamState.now_playing && _jamState.now_playing.spotify_uri);
  var trackUri = jamSafeString(track && track.spotify_uri);
  if (index === 0 && nowPlayingUri && trackUri && nowPlayingUri === trackUri) {
    return "Currently playing in Spotify; it cannot be removed.";
  }
  if (deliveryState === "spotify_committed") {
    return "Already sent to Spotify; it cannot be removed.";
  }
  if (deliveryState === "pending") {
    return "This pending song is temporarily locked and cannot be removed.";
  }
  return "Removal is unavailable until Echo's server update is complete.";
}

function pruneJamQueueSelection(queue) {
  var removableIds = new Set();
  (Array.isArray(queue) ? queue : []).forEach(function(track) {
    if (jamQueueEntryRemovable(track)) removableIds.add(jamQueueEntryId(track));
  });
  _jamQueueSelectedEntryIds.forEach(function(entryId) {
    if (!removableIds.has(entryId)) _jamQueueSelectedEntryIds.delete(entryId);
  });
}

function renderJamQueueRemovalControls(queue) {
  var count = _jamQueueSelectedEntryIds.size;
  var countElement = document.getElementById("jam-queue-selection-count");
  var button = document.getElementById("jam-queue-remove-selected");
  var clear = document.getElementById("jam-queue-clear-all");
  if (countElement) countElement.textContent = count + " song" + (count === 1 ? "" : "s") + " selected";
  var contractCanControl = !!_jamContract && _jamContract.canControl;
  var hasRemovableEntries = (Array.isArray(queue) ? queue : []).some(jamQueueEntryRemovable);
  if (clear) {
    clear.disabled = _jamQueueRemovalPending || !contractCanControl || !hasRemovableEntries ||
      !(_jamState && _jamState.queue_clear_supported === true);
    clear.textContent = _jamQueueRemovalPending && _jamQueueRemovalKind === "clear" ? "Clearing..." : "Clear All";
    clear.title = "Remove every waiting song. Songs already controlled by Spotify keep playing and stay in the queue.";
  }
  if (!button) return;
  button.disabled = _jamQueueRemovalPending || !contractCanControl || !count || !hasRemovableEntries;
  button.textContent = _jamQueueRemovalPending ? "Removing..." : "Remove selected";
  button.title = !contractCanControl
    ? "Queue removal is unavailable until Jam controls are ready"
    : count
      ? "Remove the selected pending songs from Echo's queue"
      : "Select one or more pending songs first";
}

function jamQueueRemovalEntries(entryIds) {
  var selectedIds = new Set(Array.isArray(entryIds) ? entryIds : []);
  return ((_jamState && Array.isArray(_jamState.queue)) ? _jamState.queue : []).filter(function(track) {
    return jamQueueEntryRemovable(track) && selectedIds.has(jamQueueEntryId(track));
  }).map(jamQueueEntryId);
}

async function removeJamQueueEntries(entryIds, clearAll) {
  if (_jamQueueRemovalPending || !jamActionAllowed("control")) return;
  if (clearAll && !(_jamState && _jamState.queue_clear_supported === true)) return;
  var generation = jamSafeOptionalInteger(_jamState && _jamState.generation);
  var queueRevision = jamSafeOptionalInteger(_jamState && _jamState.queue_revision);
  var removableIds = jamQueueRemovalEntries(clearAll
    ? ((_jamState && _jamState.queue) || []).map(jamQueueEntryId)
    : entryIds);
  if (generation === null || queueRevision === null) {
    jamSetViewStatus("jam-queue-status", "Queue removal is unavailable until Echo's server update is complete.", "warning");
    return;
  }
  if (!removableIds.length) {
    pruneJamQueueSelection((_jamState && _jamState.queue) || []);
    renderQueue((_jamState && _jamState.queue) || []);
    jamSetViewStatus("jam-queue-status", "Those songs are no longer removable. Review the refreshed queue.", "warning");
    return;
  }

  _jamQueueRemovalPending = true;
  _jamQueueRemovalKind = clearAll ? "clear" : "remove";
  var epoch = ++_jamQueueRemovalEpoch;
  var participantToken = currentAccessToken;
  var isCurrent = function() {
    return epoch === _jamQueueRemovalEpoch && participantToken === currentAccessToken &&
      (!_jamState || jamSafeOptionalInteger(_jamState.generation) === generation);
  };
  renderQueue((_jamState && _jamState.queue) || []);
  jamSetViewStatus("jam-queue-status", clearAll ? "Clearing all waiting songs..." : "Removing " + removableIds.length + " song" + (removableIds.length === 1 ? "" : "s") + "...");
  try {
    var payload = { generation: generation, request_id: jamRequestId(), expected_queue_revision: queueRevision };
    if (!clearAll) payload.queue_entry_ids = removableIds;
    var response = await fetch(apiUrl(clearAll ? "/api/jam/queue/clear" : "/api/jam/queue/remove"), {
      method: "POST",
      headers: jamActorHeaders(participantToken),
      body: JSON.stringify(payload)
    });
    if (!isCurrent()) return;
    if (!response.ok) {
      if (response.status === 409) {
        await fetchJamState();
        if (!isCurrent()) return;
        jamSetViewStatus(
          "jam-queue-status",
          _jamState
            ? "The queue changed. Echo refreshed it; review your selections before removing again."
            : "The queue changed, but Echo could not refresh it. Refresh before trying again.",
          _jamState ? "warning" : "error"
        );
        return;
      }
      var message = await jamApiErrorMessage(response, clearAll ? "clear the queue" : "remove songs from the queue");
      if (isCurrent()) jamSetViewStatus("jam-queue-status", message, "error");
      return;
    }
    var result = await response.json();
    if (!isCurrent()) return;
    var removedIds = Array.isArray(result.removed_entry_ids) ? result.removed_entry_ids : removableIds;
    removedIds.forEach(function(entryId) { _jamQueueSelectedEntryIds.delete(jamSafeString(entryId)); });
    if (_jamState && Array.isArray(_jamState.queue)) {
      var removed = new Set(removedIds.map(jamSafeString));
      _jamState.queue = _jamState.queue.filter(function(track) { return !removed.has(jamQueueEntryId(track)); });
      if (jamSafeOptionalInteger(result.queue_revision) !== null) {
        _jamState.queue_revision = Math.max(jamSafeOptionalInteger(_jamState.queue_revision) || 0, jamSafeOptionalInteger(result.queue_revision));
      }
    }
    renderQueue((_jamState && _jamState.queue) || []);
    var removedCount = jamSafeOptionalInteger(result.removed_count);
    if (removedCount === null) removedCount = removedIds.length;
    var retainedCount = clearAll ? jamSafeInteger(result.retained_count, 0) : 0;
    jamSetViewStatus("jam-queue-status", "Removed " + removedCount + " song" + (removedCount === 1 ? "" : "s") + " from the queue." +
      (retainedCount ? " " + retainedCount + " already controlled by Spotify remain; playback is unchanged." : ""), "success");
    await fetchJamState();
  } catch (error) {
    if (!isCurrent()) return;
    debugLog("[jam] queue removal error: " + error);
    await fetchJamState();
    if (!isCurrent()) return;
    if (_jamState) {
      var refreshedIds = new Set((Array.isArray(_jamState.queue) ? _jamState.queue : []).map(jamQueueEntryId));
      var missingCount = removableIds.filter(function(entryId) { return !refreshedIds.has(entryId); }).length;
      if (missingCount === removableIds.length) {
        jamSetViewStatus(
          "jam-queue-status",
          "The response was interrupted, but Echo refreshed the queue and confirmed " +
            missingCount + (clearAll ? " waiting song" : " selected song") + (missingCount === 1 ? " is" : "s are") + " no longer queued.",
          "success"
        );
      } else {
        jamSetViewStatus(
          "jam-queue-status",
          "The response was interrupted. Echo refreshed the queue; review your selections before trying again.",
          "warning"
        );
      }
    } else {
      jamSetViewStatus(
        "jam-queue-status",
        "The response was interrupted and Echo could not refresh the queue. Do not retry until the queue is available.",
        "error"
      );
    }
  } finally {
    if (epoch === _jamQueueRemovalEpoch) {
      _jamQueueRemovalPending = false;
      _jamQueueRemovalKind = null;
      if (_jamState) renderQueue(_jamState.queue || []);
      else renderJamQueueRemovalControls([]);
    }
  }
}

function removeSelectedJamQueueEntries() {
  removeJamQueueEntries(Array.from(_jamQueueSelectedEntryIds));
}

function clearJamQueue() {
  return removeJamQueueEntries([], true);
}

// ──────────────────────────────────────────
// WebSocket Audio Streaming
// ──────────────────────────────────────────

function startJamAudioStream() {
  if (_jamAudioWs) return; // already connected
  if (!_jamContract || !_jamContract.canJoin) {
    debugLog("[jam] blocked audio WebSocket: Jam protocol/source state is not ready");
    return;
  }

  try {
    _jamAudioStreamReady = false;
    syncJamAudioVisualizer();
    // Build WebSocket URL from current API base (wss for https, ws for http)
    var base = apiUrl("/api/jam/audio");
    var wsUrl;
    if (base.indexOf("https://") === 0) {
      wsUrl = "wss://" + base.substring(8);
    } else if (base.indexOf("http://") === 0) {
      wsUrl = "ws://" + base.substring(7);
    } else {
      var proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      wsUrl = proto + "//" + window.location.host + base;
    }

    // Keep credentials and identity out of URLs, browser history, proxy access
    // logs, and debug output. Authentication is the first WebSocket text frame.
    if (!window.EchoJamSessionState ||
        typeof window.EchoJamSessionState.buildJamAudioSocketQuery !== "function" ||
        typeof window.EchoJamSessionState.parseJamAudioControlMessage !== "function") {
      throw new Error("Jam audio protocol helper is unavailable");
    }
    var socketQuery = window.EchoJamSessionState.buildJamAudioSocketQuery(
      JAM_PROTOCOL_VERSION,
      _jamListeningGeneration
    );
    var socketUrl = new URL(wsUrl);
    socketUrl.search = socketQuery;
    wsUrl = socketUrl.toString();
    var participantToken = currentAccessToken;
    if (!participantToken) throw new Error("Jam participant token is unavailable");

    debugLog(
      "[jam] opening audio WebSocket protocol=" + JAM_PROTOCOL_VERSION +
      " generation=" + _jamListeningGeneration
    );

    // Create AudioContext for playback (48 kHz stereo)
    if (!_jamAudioCtx) {
      _jamAudioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
      _jamGainNode = _jamAudioCtx.createGain();
      _jamGainNode.gain.value = currentJamRelayGain();

      var speakerSelect = document.getElementById("speaker-select");
      if (speakerSelect && speakerSelect.value && typeof _jamAudioCtx.setSinkId === "function") {
        _jamAudioCtx.setSinkId(speakerSelect.value).catch(function() {});
      }

      _jamGainNode.connect(_jamAudioCtx.destination);

      // Echo Pulse observes the real Jam PCM on a separate muted branch. The
      // existing playback graph remains source -> Jam gain -> destination, so
      // visualization setup can never change volume, routing, or reliability.
      if (window.EchoJamVisualizer && typeof window.EchoJamVisualizer.createAnalysisGraph === "function") {
        try {
          _jamAudioAnalysisGraph = window.EchoJamVisualizer.createAnalysisGraph(_jamAudioCtx);
        } catch (analysisError) {
          _jamAudioAnalysisGraph = null;
          disableJamAudioVisualizer(analysisError);
        }
      }
    }

    if (_jamAudioCtx.state === "suspended") {
      _jamAudioCtx.resume();
    }

    _jamNextPlayTime = 0;

    var ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    _jamAudioWs = ws;
    syncJamAudioVisualizer();
    var terminalHandled = false;
    var protocolReady = false;
    var readyTimer = null;

    function handleTerminal(reason) {
      if (terminalHandled) return;
      terminalHandled = true;
      if (readyTimer) {
        clearTimeout(readyTimer);
        readyTimer = null;
      }
      if (_jamAudioWs === ws) _jamAudioWs = null;
      _jamAudioStreamReady = false;
      syncJamAudioVisualizer();
      if (_jamSessionState && _jamSessionState.streamClosedTransient) {
        var closeState = _jamSessionState.streamClosedTransient(reason);
        syncJamButtonsFromState();
        if (closeState.shouldReconnect && (!_jamContract || _jamContract.compatible)) {
          scheduleJamReconnect(closeState.delayMs);
        }
      }
    }

    ws.onopen = function() {
      if (_jamAudioWs !== ws) return;
      try {
        if (participantToken !== currentAccessToken) {
          handleTerminal("ws-participant-token-superseded");
          try { ws.close(); } catch (closeError) {}
          return;
        }
        ws.send(JSON.stringify({ type: "auth", token: currentAccessToken }));
        debugLog("[jam] audio WebSocket open; authentication sent");
        readyTimer = setTimeout(function() {
          if (protocolReady || _jamAudioWs !== ws) return;
          debugLog("[jam] audio WebSocket ready handshake timed out");
          handleTerminal("ws-ready-timeout");
          try { ws.close(); } catch (closeError) {}
        }, 7000);
      } catch (e) {
        handleTerminal("ws-auth-send-failed");
        try { ws.close(); } catch (closeError) {}
      }
    };

    ws.onmessage = function(e) {
      if (_jamAudioWs !== ws || !_jamAudioCtx) return;
      if (typeof e.data === "string") {
        var control = window.EchoJamSessionState.parseJamAudioControlMessage(e.data);
        if (control.type === "ready") {
          if (protocolReady) return;
          protocolReady = true;
          if (readyTimer) {
            clearTimeout(readyTimer);
            readyTimer = null;
          }
          debugLog("[jam] audio WebSocket authenticated and ready");
          _jamAudioStreamReady = true;
          syncJamAudioVisualizer();
          if (_jamSessionState && _jamSessionState.streamOpen) {
            _jamSessionState.streamOpen();
            syncJamButtonsFromState();
          }
          clearJamReconnectTimer();
          return;
        }
        debugLog("[jam] audio WebSocket rejected its control handshake");
        handleTerminal("ws-auth-rejected");
        try { ws.close(); } catch (closeError) {}
        return;
      }
      if (!(e.data instanceof ArrayBuffer)) return;
      if (!protocolReady) {
        debugLog("[jam] audio WebSocket sent PCM before ready; closing");
        handleTerminal("ws-pcm-before-ready");
        try { ws.close(); } catch (closeError) {}
        return;
      }

      var f32 = new Float32Array(e.data);
      var samplesPerChannel = f32.length / 2;
      if (samplesPerChannel <= 0) return;

      var buffer = _jamAudioCtx.createBuffer(2, samplesPerChannel, 48000);
      var left = buffer.getChannelData(0);
      var right = buffer.getChannelData(1);
      for (var i = 0; i < samplesPerChannel; i++) {
        left[i] = f32[i * 2];
        right[i] = f32[i * 2 + 1];
      }

      var now = _jamAudioCtx.currentTime;
      var schedule = window.EchoJamSessionState && typeof window.EchoJamSessionState.planAudioFrame === "function"
        ? window.EchoJamSessionState.planAudioFrame(_jamNextPlayTime, now, buffer.duration, 0.5)
        : {
            drop: _jamNextPlayTime - now > 0.5,
            startTime: _jamNextPlayTime < now ? now + 0.02 : _jamNextPlayTime,
            nextPlayTime: null,
          };
      if (schedule.drop) return;

      var source = _jamAudioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(_jamGainNode);
      var analysisConnected = false;
      if (_jamAudioAnalysisGraph && _jamAudioAnalysisGraph.available && _jamAudioAnalysisGraph.analyser) {
        try {
          source.connect(_jamAudioAnalysisGraph.analyser);
          analysisConnected = true;
        } catch (_analysisConnectError) {}
      }
      if (_jamAudioAnalysisGraph && _jamAudioAnalysisGraph.available && !analysisConnected) {
        destroyJamAudioAnalysisGraph();
        syncJamAudioVisualizer();
      }
      source.start(schedule.startTime);
      _jamNextPlayTime = Number.isFinite(schedule.nextPlayTime)
        ? schedule.nextPlayTime
        : schedule.startTime + buffer.duration;
    };

    ws.onclose = function() {
      debugLog("[jam] audio WebSocket closed");
      handleTerminal("ws-close");
    };

    ws.onerror = function(e) {
      debugLog("[jam] audio WebSocket error: " + (e.message || e.type || "unknown"));
      handleTerminal(e.message || e.type || "ws-error");
      try { ws.close(); } catch (closeError) {}
      if (typeof showToast === "function") showToast("Jam audio dropped — retrying");
    };
  } catch (ex) {
    debugLog("[jam] startJamAudioStream exception: " + ex.message);
    if (_jamSessionState && _jamSessionState.streamClosedTransient) {
      var failureState = _jamSessionState.streamClosedTransient(ex.message || "stream-start-failed");
      syncJamButtonsFromState();
      if (failureState.shouldReconnect && (!_jamContract || _jamContract.compatible)) {
        scheduleJamReconnect(failureState.delayMs);
      }
    }
  }
}

function stopJamAudioStream() {
  clearJamReconnectTimer();
  _jamAudioStreamReady = false;
  if (_jamAudioWs) {
    _jamAudioWs.close();
    _jamAudioWs = null;
  }
  destroyJamAudioAnalysisGraph();
  if (_jamAudioCtx) {
    _jamAudioCtx.close().catch(function() {});
    _jamAudioCtx = null;
    _jamGainNode = null;
  }
  _jamNextPlayTime = 0;
  syncJamAudioVisualizer();
}

// ──────────────────────────────────────────
// Volume
// ──────────────────────────────────────────

function onJamVolumeChange(e) {
  _jamVolume = parseInt(e.target.value, 10);
  var label = document.getElementById("jam-volume-value");
  if (label) label.textContent = _jamVolume + "%";
  // Preserve both global Mute All and the source-PC monitor policy while the
  // user adjusts their independent Jam volume.
  applyJamRelayGain();
}

// ──────────────────────────────────────────
// Toast Notifications
// ──────────────────────────────────────────

function showJamToast(message) {
  var existing = document.querySelector(".jam-toast");
  if (existing) {
    releaseJamToastTheme(existing);
    existing.remove();
  }
  var toast = document.createElement("div");
  toast.className = "jam-toast";
  toast.textContent = message;
  document.body.appendChild(toast);
  if (window.EchoTheme && typeof window.EchoTheme.bindModule === "function") {
    toast._echoThemeUnbind = window.EchoTheme.bindModule("jam", toast);
  }
  setTimeout(function() { toast.classList.add("jam-toast-visible"); }, 10);
  setTimeout(function() {
    toast.classList.remove("jam-toast-visible");
    setTimeout(function() {
      toast.remove();
      releaseJamToastTheme(toast);
    }, 400);
  }, 4000);
}

function releaseJamToastTheme(toast) {
  if (toast && typeof toast._echoThemeUnbind === "function") {
    toast._echoThemeUnbind();
    toast._echoThemeUnbind = null;
  }
}

function showJamError(msg) {
  var el = document.getElementById("jam-status");
  if (el) { el.textContent = msg; el.className = "jam-status error"; }
  setTimeout(function() { if (el) el.textContent = ""; }, 5000);
}

function showJamStatus(msg) {
  var el = document.getElementById("jam-status");
  if (el) { el.textContent = msg; el.className = "jam-status"; }
}

// ──────────────────────────────────────────
// Jam notification chime (Web Audio API)
// ──────────────────────────────────────────

function playJamStartChime() {
  try {
    var AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    var ctx = new AudioCtx();
    var now = ctx.currentTime;
    // Fun ascending arpeggio — musical "something exciting is starting"
    var notes = [
      [523.25, 0],      // C5
      [659.25, 0.1],    // E5
      [783.99, 0.2],    // G5
      [1046.5, 0.3]     // C6
    ];
    notes.forEach(function(pair) {
      var freq = pair[0], offset = pair[1];
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.15, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.3);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + 0.35);
    });
    // Close context after chime finishes
    setTimeout(function() { ctx.close(); }, 1000);
  } catch (e) {
    // silent — chime is non-critical
  }
}

// ──────────────────────────────────────────
// Data Channel Handler (jam messages)
// ──────────────────────────────────────────

function handleJamDataMessage(payload) {
  if (!payload || !payload.type) return;
  if (payload.type === "jam-started") {
    playJamStartChime();
    startBannerPolling();
    fetchJamState();
  } else if (payload.type === "jam-playback-stopped") {
    if (_jamState) {
      _jamState.spotify_is_playing = false;
      if (_jamState.now_playing) _jamState.now_playing.is_playing = false;
      _jamContract = evaluateJamServerContract(_jamState);
      renderJamPanel();
      updateNowPlayingBanner(_jamState);
    }
    fetchJamState();
  } else if (payload.type === "jam-stopped") {
    resetLocalJamListening();
    syncJamButtonsFromState();
    stopBannerPolling();
    updateNowPlayingBanner(null);
    fetchJamState();
  }
}

// ──────────────────────────────────────────
// Init
// ──────────────────────────────────────────

function bindJamCatalogControls() {
  document.querySelectorAll(".jam-browser-tab").forEach(function(tab) {
    tab.onclick = function() { setJamView(tab.getAttribute("data-jam-view"), false); };
    tab.onkeydown = function(event) {
      jamTabKeydown(event, ".jam-browser-tab", function(nextTab) {
        setJamView(nextTab.getAttribute("data-jam-view"), false);
      });
    };
  });
  document.querySelectorAll(".jam-search-kind-tab").forEach(function(tab) {
    tab.onclick = function() { setJamSearchKind(tab.getAttribute("data-jam-search-kind"), false); };
    tab.onkeydown = function(event) {
      jamTabKeydown(event, ".jam-search-kind-tab", function(nextTab) {
        setJamSearchKind(nextTab.getAttribute("data-jam-search-kind"), false);
      });
    };
  });

  var searchInput = document.getElementById("jam-search-input");
  if (searchInput) searchInput.oninput = onSearchInput;
  var searchPrevious = document.getElementById("jam-search-prev");
  if (searchPrevious) searchPrevious.onclick = function() {
    searchSpotify(_jamSearchQuery, Math.max(0, _jamSearchOffset - JAM_CATALOG_PAGE_SIZE));
  };
  var searchNext = document.getElementById("jam-search-next");
  if (searchNext) searchNext.onclick = function() {
    if (_jamSearchNextOffset !== null) searchSpotify(_jamSearchQuery, _jamSearchNextOffset);
  };

  ["jam-library-kind", "jam-library-contributor", "jam-library-sort", "jam-library-direction"].forEach(function(id) {
    var control = document.getElementById(id);
    if (control) control.onchange = function() { loadJamLibrary(0); };
  });
  var libraryPrevious = document.getElementById("jam-library-prev");
  if (libraryPrevious) libraryPrevious.onclick = function() {
    loadJamLibrary(Math.max(0, _jamLibraryOffset - JAM_LIBRARY_PAGE_SIZE));
  };
  var libraryNext = document.getElementById("jam-library-next");
  if (libraryNext) libraryNext.onclick = function() {
    if (_jamLibraryNextOffset !== null) loadJamLibrary(_jamLibraryNextOffset);
  };
  var importButton = document.getElementById("jam-import-spotify");
  if (importButton) importButton.onclick = importSpotifyFavorites;
  var libraryRefreshButton = document.getElementById("jam-library-refresh-spotify");
  if (libraryRefreshButton) libraryRefreshButton.onclick = connectSpotify;

  var playlistBack = document.getElementById("jam-playlist-back");
  if (playlistBack) playlistBack.onclick = closeJamPlaylistDetail;
  var playlistFavorite = document.getElementById("jam-playlist-favorite");
  if (playlistFavorite) playlistFavorite.onclick = function() {
    if (_jamPlaylist) toggleJamFavorite(_jamPlaylist);
  };
  var playlistAddAll = document.getElementById("jam-playlist-add-all");
  if (playlistAddAll) playlistAddAll.onclick = addPlaylistToQueue;
  var playlistAddSelected = document.getElementById("jam-playlist-add-selected");
  if (playlistAddSelected) playlistAddSelected.onclick = addSelectedPlaylistTracksToQueue;
  var playlistClearSelection = document.getElementById("jam-playlist-clear-selection");
  if (playlistClearSelection) playlistClearSelection.onclick = clearJamPlaylistSelection;
  var playlistLoadMore = document.getElementById("jam-playlist-load-more");
  if (playlistLoadMore) playlistLoadMore.onclick = function() {
    if (_jamPlaylistNextOffset !== null) fetchJamPlaylistItems(_jamPlaylistNextOffset, true);
  };
  var radioRetry = document.getElementById("jam-radio-retry");
  if (radioRetry) radioRetry.onclick = function() {
    if (_jamPlaylistRadioSeed) openJamSongRadio(_jamPlaylistRadioSeed, _jamPlaylistOpener);
  };

  ["jam-history-sort", "jam-history-direction"].forEach(function(id) {
    var control = document.getElementById(id);
    if (control) control.onchange = function() { loadJamHistory(0); };
  });
  var historyPrevious = document.getElementById("jam-history-prev");
  if (historyPrevious) historyPrevious.onclick = function() {
    loadJamHistory(Math.max(0, _jamHistoryOffset - JAM_HISTORY_PAGE_SIZE));
  };
  var historyNext = document.getElementById("jam-history-next");
  if (historyNext) historyNext.onclick = function() {
    if (_jamHistoryNextOffset !== null) loadJamHistory(_jamHistoryNextOffset);
  };
  var queueRemoveSelected = document.getElementById("jam-queue-remove-selected");
  if (queueRemoveSelected) queueRemoveSelected.onclick = removeSelectedJamQueueEntries;
  var queueClearAll = document.getElementById("jam-queue-clear-all");
  if (queueClearAll) queueClearAll.onclick = clearJamQueue;
}

function initJam() {
  if (_jamInited) return;
  _jamInited = true;
  // Full polling owns Jam state once the panel initializes. Cancel the
  // lightweight banner loop before issuing the first ordered full-state fetch.
  stopBannerPolling();
  refreshJamSourceLocalControl();
  _jamContract = unavailableJamContract("Checking Jam server and host source…");

  // Wire up event listeners
  var closeBtn = document.getElementById("close-jam");
  if (closeBtn) closeBtn.onclick = closeJamPanel;

  var connectBtn = document.getElementById("jam-connect-spotify");
  if (connectBtn) connectBtn.onclick = connectSpotify;

  var startBtn = document.getElementById("jam-start-btn");
  if (startBtn) startBtn.onclick = startJam;

  var stopBtn = document.getElementById("jam-stop-music-btn");
  if (stopBtn) stopBtn.onclick = stopJamPlayback;

  var endBtn = document.getElementById("jam-end-btn");
  if (endBtn) endBtn.onclick = endJam;

  var skipBtn = document.getElementById("jam-skip-btn");
  if (skipBtn) skipBtn.onclick = skipTrack;

  var joinBtn = document.getElementById("jam-join-btn");
  if (joinBtn) joinBtn.onclick = joinJam;

  var leaveBtn = document.getElementById("jam-leave-btn");
  if (leaveBtn) leaveBtn.onclick = leaveJam;

  bindJamCatalogControls();
  setJamView(_jamActiveView, false);
  setJamSearchKind(_jamSearchKind, false);

  var volumeInput = document.getElementById("jam-volume-slider");
  if (volumeInput) volumeInput.oninput = onJamVolumeChange;

  renderJamContractStatus();
  applyJamContractToControls();

  // Start polling
  fetchJamState();
  _jamPollTimer = setInterval(fetchJamState, 5000);
}

// Cleanup on disconnect (called from app.js if wired up)
function cleanupJam() {
  // Invalidate any in-flight banner/full-state response before clearing local
  // state so a late response cannot resurrect Jam UI after disconnect.
  _jamStateRequestGate.begin();
  closeJamSongMenu(false);
  invalidateJamSongRadioRequest();
  _jamPlaylistRadioSeed = null;
  if (_jamPollTimer) {
    clearInterval(_jamPollTimer);
    _jamPollTimer = null;
  }
  if (_spotifyPollTimer) {
    clearInterval(_spotifyPollTimer);
    _spotifyPollTimer = null;
  }
  clearTimeout(_searchTimer);
  _searchTimer = null;
  [_jamSearchController, _jamLibraryController, _jamPlaylistController, _jamHistoryController].forEach(function(controller) {
    if (controller) controller.abort();
  });
  _jamSearchController = null;
  _jamLibraryController = null;
  _jamPlaylistController = null;
  _jamHistoryController = null;
  _jamSearchRequestSeq += 1;
  _jamLibraryRequestSeq += 1;
  _jamPlaylistRequestSeq += 1;
  _jamHistoryRequestSeq += 1;
  _jamPlaylistLoading = false;
  invalidateJamPlaylistQueueLifecycle();
  invalidateJamTrackQueueLifecycle();
  _jamPlaylistAccessError = null;
  _jamPlaylistFailedOffset = 0;
  _jamPlaylistSelectedPositions.clear();
  _jamPlaylistResumeRequired = false;
  _jamImportPending = false;
  _jamQueueSelectedEntryIds.clear();
  _jamQueueRemovalPending = false;
  _jamQueueRemovalEpoch += 1;
  _jamQueueRemovalKind = null;
  _jamQueueRenderKey = null;
  _jamLibraryLoaded = false;
  _jamLibraryKnownEmpty = null;
  _jamHistoryLoaded = false;
  _jamHistoryLoadedRevision = null;
  stopBannerPolling();
  updateNowPlayingBanner(null);
  _jamState = null;
  _jamContract = null;
  _jamListeningGeneration = null;
  _jamInited = false;
  clearJamReconnectTimer();
  if (_jamSessionState && _jamSessionState.leaveSucceeded) {
    _jamSessionState.leaveSucceeded();
    syncJamButtonsFromState();
  }
  stopJamAudioStream();
  closeJamPanel({ restoreFocus: false });
  destroyJamAudioVisualizer();
}

// ──────────────────────────────────────────
// Now Playing Banner (room-top bar)
// ──────────────────────────────────────────

function updateNowPlayingBanner(state) {
  var banner = document.getElementById("jam-banner");
  if (!banner) return;

  if ((_jamContract && !_jamContract.compatible) || !state || !state.active || !state.now_playing || !state.now_playing.name || !state.now_playing.is_playing) {
    banner.classList.add("hidden");
    banner.removeAttribute("role");
    banner.removeAttribute("tabindex");
    banner.removeAttribute("aria-label");
    banner.style.cursor = "";
    return;
  }

  var np = state.now_playing;
  var track = normalizeSpotifyCatalogItem(Object.assign({}, np, { kind: "track" }), "track");
  banner.innerHTML = "";
  banner.appendChild(jamCreateArtwork({ artwork_url: jamSafeArtworkUrl(np.album_art_url || np.artwork_url) }, "jam-banner-art"));
  var info = document.createElement("div");
  info.className = "jam-banner-info";
  var title = track
    ? jamCreateSpotifyLink(track, jamSafeString(np.name), "jam-banner-title jam-spotify-link")
    : document.createElement("div");
  if (!track) {
    title.className = "jam-banner-title";
    title.textContent = jamSafeString(np.name);
  }
  info.appendChild(title);
  var artist = document.createElement("div");
  artist.className = "jam-banner-artist";
  artist.textContent = jamSafeString(np.artist);
  info.appendChild(artist);
  banner.appendChild(info);
  var live = document.createElement("button");
  live.type = "button";
  live.className = "jam-banner-live jam-banner-open";
  live.textContent = "JAM";
  live.setAttribute("aria-label", "Open Jam and listen");
  live.onclick = function(event) {
    event.stopPropagation();
    openJamPanel(live);
    if (_jamState && _jamState.active && !_jamAudioWs) joinJam();
  };
  banner.appendChild(live);
  banner.classList.remove("hidden");
  banner.setAttribute("role", "group");
  banner.removeAttribute("tabindex");
  banner.setAttribute("aria-label", "Now playing " + np.name + " by " + np.artist);
  banner.style.cursor = "";
}

// Lightweight poll for banner — runs independently of the Jam panel
async function fetchBannerState() {
  // A queued interval callback can still run after clearInterval(). Do not let
  // that stale banner request supersede an in-flight full-state request.
  if (_jamPollTimer) return;
  var requestId = _jamStateRequestGate.begin();
  try {
    var resp = await fetch(apiUrl("/api/jam/state"), {
      headers: { "Authorization": "Bearer " + adminToken }
    });
    var requestMayApply = window.EchoJamSessionState &&
      typeof window.EchoJamSessionState.shouldApplyBannerResponse === "function"
      ? window.EchoJamSessionState.shouldApplyBannerResponse(
          !!_jamPollTimer,
          _jamStateRequestGate.isCurrent(requestId)
        )
      : !_jamPollTimer && _jamStateRequestGate.isCurrent(requestId);
    if (!requestMayApply) return;
    if (!resp.ok) return;
    var state = await resp.json();
    requestMayApply = window.EchoJamSessionState &&
      typeof window.EchoJamSessionState.shouldApplyBannerResponse === "function"
      ? window.EchoJamSessionState.shouldApplyBannerResponse(
          !!_jamPollTimer,
          _jamStateRequestGate.isCurrent(requestId)
        )
      : !_jamPollTimer && _jamStateRequestGate.isCurrent(requestId);
    if (!requestMayApply) return;
    _jamContract = evaluateJamServerContract(state);
    if (!_jamContract.compatible) stopJamForCompatibilityFailure();
    _jamState = state;
    updateNowPlayingBanner(state);
    // If jam ended, stop polling
    if (!state.active) stopBannerPolling();
  } catch (e) {
    // silent — banner is non-critical
  }
}

function startBannerPolling() {
  if (_bannerPollTimer) return;  // already running
  if (_jamPollTimer) return;     // full poll already running, it updates the banner
  fetchBannerState();
  _bannerPollTimer = setInterval(fetchBannerState, 5000);
}

function stopBannerPolling() {
  if (_bannerPollTimer) {
    clearInterval(_bannerPollTimer);
    _bannerPollTimer = null;
  }
}

// Source-PC settings must be available on the login portal before Echo
// Connect, so this boot path deliberately does not depend on initJam().
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initJamSourceLocalControlUi, { once: true });
} else {
  initJamSourceLocalControlUi();
}
