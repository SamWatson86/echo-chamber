
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function el(extra) {
  const node = {
    hidden: false,
    textContent: "",
    className: "",
    style: {},
    disabled: false,
    checked: false,
    title: "",
    listeners: {},
    classList: {
      toggle(name, force) {
        node._classes = node._classes || new Set();
        if (force === false) node._classes.delete(name);
        else if (force === true) node._classes.add(name);
        else if (node._classes.has(name)) node._classes.delete(name);
        else node._classes.add(name);
      },
      contains(name) { return !!(node._classes && node._classes.has(name)); }
    },
    addEventListener(type, fn) {
      node.listeners[type] = node.listeners[type] || [];
      node.listeners[type].push(fn);
    },
    setAttribute() {},
    removeAttribute() {},
    querySelector() { return null; },
    click() {
      (node.listeners.click || []).forEach((fn) => fn());
    }
  };
  return Object.assign(node, extra || {});
}

function harness(isSourceHost) {
  const cards = [el(), el()];
  const previewButtons = [el(), el()];
  const banner = el({ hidden: true });
  const connect = el();
  const libraryRefresh = el();
  const importButton = el();
  const title = el();
  const description = el();
  const copy = el();
  copy.querySelector = (sel) => sel === "strong" ? title : sel === "p" ? description : null;
  const libraryCard = el();
  libraryCard.querySelector = (sel) => sel === ".jam-library-import-copy" ? copy : null;
  const status = el({ textContent: "Not Connected" });
  const guidance = el({ hidden: true });
  const byId = {
    "jam-connect-spotify": connect,
    "jam-library-refresh-spotify": libraryRefresh,
    "jam-import-spotify": importButton,
    "jam-library-import-card": libraryCard,
    "jam-spotify-status": status,
    "jam-spotify-start-guidance": guidance
  };
  const document = {
    readyState: "loading",
    addEventListener() {},
    getElementById(id) { return byId[id] || null; },
    querySelectorAll(sel) {
      if (sel === "[data-jam-source-local-card]") return cards;
      if (sel === "[data-friend-preview-toggle]") return previewButtons;
      if (sel === "[data-friend-preview-banner]") return banner ? [banner] : [];
      return [];
    },
    querySelector() { return null; }
  };
  const context = {
    document,
    window: {},
    console,
    setTimeout,
    clearTimeout,
    setInterval() { return 1; },
    clearInterval() {},
    debugLog() {}, room: null,
    hasTauriIPC() { return true; },
    tauriInvoke: async () => ({ is_source_host: isSourceHost })
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "jam.js"), "utf8"), context);
  context._jamSourceLocalControl = { is_source_host: isSourceHost === true };
  context._jamState = { spotify_connected: false, spotify_library_authorized: false };
  context.bindFriendPreviewControls();
  context.renderJamSourceLocalControl();
  context.renderJamSpotifySetup();
  context.renderJamLibrarySetup();
  context.renderJamPanel();
  return { context, cards, previewButtons, banner, connect, libraryRefresh, status, description };
}

test("friends never see source-PC Spotify controls or friend preview", () => {
  const h = harness(false);
  assert.equal(h.context.isRealJamSourceHost(), false);
  assert.equal(h.context.isEffectiveJamSourceHost(), false);
  h.cards.forEach((card) => assert.equal(card.hidden, true));
  h.previewButtons.forEach((button) => assert.equal(button.hidden, true));
  assert.equal(h.banner.hidden, true);
  assert.equal(h.connect.hidden, true);
  assert.equal(h.connect.style.display, "none");
  assert.equal(h.libraryRefresh.hidden, true);
  assert.equal(h.status.textContent, "Host needs to connect Spotify");
  assert.match(h.description.textContent, /host needs to/i);
  h.previewButtons[0].click();
  assert.equal(h.context._friendPreviewEnabled, false);
  h.context.setFriendPreviewEnabled(true);
  assert.equal(h.context._friendPreviewEnabled, false);
  assert.equal(h.banner.hidden, true);
});

test("source PC shows Spotify controls and hides the exit pill until preview", () => {
  const h = harness(true);
  assert.equal(h.context.isRealJamSourceHost(), true);
  assert.equal(h.context.isEffectiveJamSourceHost(), true);
  h.cards.forEach((card) => assert.equal(card.hidden, false));
  h.previewButtons.forEach((button) => assert.equal(button.hidden, false));
  assert.equal(h.banner.hidden, true);
  assert.equal(h.connect.hidden, false);
  assert.notEqual(h.connect.style.display, "none");
  assert.equal(h.libraryRefresh.hidden, false);
  assert.equal(h.status.textContent, "Not Connected");
});

test("preview as friend hides source controls and exit restores them", () => {
  const h = harness(true);
  h.previewButtons[0].click();
  assert.equal(h.context._friendPreviewEnabled, true);
  assert.equal(h.context.isEffectiveJamSourceHost(), false);
  h.cards.forEach((card) => assert.equal(card.hidden, true));
  h.previewButtons.forEach((button) => assert.equal(button.hidden, true));
  assert.equal(h.banner.hidden, false);
  assert.equal(h.connect.hidden, true);
  assert.equal(h.libraryRefresh.hidden, true);
  assert.equal(h.status.textContent, "Host needs to connect Spotify");

  h.banner.click();
  assert.equal(h.context._friendPreviewEnabled, false);
  assert.equal(h.context.isEffectiveJamSourceHost(), true);
  h.cards.forEach((card) => assert.equal(card.hidden, false));
  h.previewButtons.forEach((button) => assert.equal(button.hidden, false));
  assert.equal(h.banner.hidden, true);
  assert.equal(h.connect.hidden, false);
  assert.equal(h.libraryRefresh.hidden, false);
});
