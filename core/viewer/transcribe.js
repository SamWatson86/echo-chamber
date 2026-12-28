// The heartbeat controls discoverability. Control independently authorizes every operation.
(() => {
  const el = key => document.getElementById("transcribe-" + key);
  const open = document.getElementById("open-transcribe");
  const dialog = el("dialog"), history = el("history"), lines = el("lines");
  const start = el("start"), stop = el("stop"), save = el("save");
  const notice = el("notice"), view = notice.querySelector("button");
  const status = message => { el("state").textContent = message; };
  let allowed = false, generation = 0, timer, exportText = "", rendered = "";
  const date = id => new Date(Number(id.split("-")[0]) * 1000).toLocaleString();

  function allow(value) {
    if (!value && allowed) {
      cancel();
      dialog.close();
      history.replaceChildren();
      clearText();
    }
    allowed = value;
    open.classList.toggle("hidden", !allowed);
    view.classList.toggle("hidden", !allowed);
  }

  function cancel() {
    clearTimeout(timer);
    generation++;
  }

  function clearText() {
    exportText = rendered = "";
    save.disabled = true;
    lines.replaceChildren();
  }

  async function api(path, method = "GET") {
    const response = await fetch(getControlUrl() + "/api/transcripts" + path, {
      method, headers: { Authorization: "Bearer " + currentAccessToken },
      cache: "no-store", signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(String(response.status));
    return path.endsWith("/stop") ? null : response.json();
  }

  function render(id, data) {
    const ready = data.events.find(e => e.kind === "ready");
    const done = data.events.some(e => e.kind === "done");
    const entries = data.events.filter(e => e.kind === "line").sort((a, b) => a.at - b.at);
    const roomName = ready?.room || "";
    if (data.active) {
      status(data.stopping ? "Stopping and saving the last words…" : ready
        ? "Live in " + roomName + " · Closing this window keeps transcription running."
        : "Starting speech recognition…");
    } else {
      status(!done ? "Transcription interrupted. Any text below was saved."
        : entries.length ? "Saved · " + roomName : "Stopped · No speech detected.");
    }
    start.classList.toggle("hidden", data.active);
    start.disabled = data.active;
    stop.classList.toggle("hidden", !data.active);
    stop.disabled = data.stopping;
    history.disabled = data.active;
    if (rendered === id + "/" + entries.length) return;
    const follow = lines.scrollHeight - lines.scrollTop - lines.clientHeight < 40;
    lines.replaceChildren();
    exportText = "Echo Chamber · " + roomName + " · " + date(id) + "\r\n";
    for (const entry of entries) {
      const row = document.createElement("div");
      const speaker = document.createElement("strong");
      const time = document.createElement("time");
      speaker.textContent = entry.speaker;
      speaker.title = entry.identity;
      time.dateTime = new Date(entry.at).toISOString();
      time.textContent = new Date(entry.at).toLocaleTimeString([], {hour12: false});
      row.append(time, speaker, document.createTextNode(entry.text));
      lines.append(row);
      exportText += "\r\n[" + time.textContent + "] " + entry.speaker + " — " + entry.text;
    }
    if (follow) lines.scrollTop = lines.scrollHeight;
    rendered = id + "/" + entries.length;
    save.disabled = !entries.length;
  }

  async function update(action = "list") {
    if (!allowed || !dialog.open) return;
    cancel();
    const request = generation;
    const id = history.value;
    if (action !== "poll") {
      start.disabled = stop.disabled = history.disabled = true;
      if (action !== "stop") clearText();
      status(action === "start" ? "Starting…" : action === "stop" ? "Stopping…" : "Loading…");
    }
    try {
      if (action === "start") await api("", "POST");
      if (action === "stop") await api("/" + id + "/stop", "POST");
      if (request !== generation) return;
      if (action !== "poll" && action !== "select") {
        const list = await api("");
        if (request !== generation) return;
        history.replaceChildren(...list.ids.map(item => new Option(date(item), item)));
        history.value = list.active || list.ids[0] || "";
        if (!history.value) {
          status("Ready · Join a discussion and start when everyone is aware.");
          start.disabled = false;
          start.classList.remove("hidden");
          stop.classList.add("hidden");
          return;
        }
      }
      const selected = history.value;
      const data = await api("/" + selected);
      if (request !== generation) return;
      render(selected, data);
      if (data.active) timer = setTimeout(() => update("poll"), 1500);
    } catch {
      if (request !== generation) return;
      status("Couldn’t confirm transcription status. Checking again…");
      timer = setTimeout(() => update("list"), 3000);
    }
  }

  function show() {
    if (!allowed) return;
    dialog.showModal();
    update();
  }
  open.onclick = view.onclick = show;
  el("close").onclick = () => dialog.close();
  dialog.addEventListener("close", cancel);
  history.onchange = () => update("select");
  start.onclick = () => update("start");
  stop.onclick = () => update("stop");
  save.onclick = () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([exportText], {type: "text/plain;charset=utf-8"}));
    link.download = "Echo-" + history.value + ".txt";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  };

  window.EchoTranscribe = {
    allow,
    notice(active) { notice.classList.toggle("hidden", !active); },
    reset() { allow(false); notice.classList.add("hidden"); },
  };
})();
