// ClassView Helper — main process.
// Shares the primary screen with the trainer and, only while the learner has
// approved it, turns the trainer's mouse/keyboard messages into real input.
const { app, BrowserWindow, ipcMain, desktopCapturer, session, screen,
        systemPreferences, shell, globalShortcut, Notification, dialog } = require("electron");
const path = require("path");
const fs = require("fs");

const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";
// On Windows, Chromium can decide a window is "hidden behind something" and stop drawing it, which shows up as a
// plain black window (seen with the Eyes on me cover). Turn that guess off; our windows are few and small.
if (IS_WIN) app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");

let robot = null, robotErr = null;
try {
  robot = require("@jitsi/robotjs");
  robot.setMouseDelay(0);
  robot.setKeyboardDelay(0);
} catch (e) { robotErr = String(e && e.message || e); }

if (!app.requestSingleInstanceLock()) { app.quit(); }

let win = null, bar = null, controlling = false, trainerPlatform = "win";

// ---------- staying alive: crash log, rejoin after a crash, and no accidental closing ----------
// run-state.json says whether the last run ended cleanly, and which class we were in.
let inClassInfo = null, quitting = false, lastExit = "", pendingAutoJoin = null;
const STATE_FILE = () => path.join(app.getPath("userData"), "run-state.json");
const LOG_FILE = () => path.join(app.getPath("userData"), "classview-log.txt");
function log(msg) {
  try {
    const f = LOG_FILE(), line = new Date().toISOString() + " " + msg + "\n";
    if (fs.existsSync(f) && fs.statSync(f).size > 200000) fs.writeFileSync(f, fs.readFileSync(f, "utf8").slice(-100000));
    fs.appendFileSync(f, line);
  } catch {}
}
function writeState(running) {
  try { fs.mkdirSync(app.getPath("userData"), { recursive: true }); fs.writeFileSync(STATE_FILE(), JSON.stringify({ running, alive: Date.now(), inClass: inClassInfo, version: app.getVersion(), lastProblem })); } catch {}
}
let lastProblem = "";
function readPreviousRun() {
  try {
    const st = JSON.parse(fs.readFileSync(STATE_FILE(), "utf8"));
    if (st.running) {
      const when = new Date(st.alive).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      lastExit = "ClassView closed unexpectedly around " + when + (st.lastProblem ? " (" + st.lastProblem + ")" : "");
      log("previous run ended unexpectedly; last alive " + new Date(st.alive).toISOString() + (st.lastProblem ? "; " + st.lastProblem : ""));
      // crashed or was killed in the middle of a class within the last 30 minutes: go straight back in
      if (st.inClass && st.inClass.code && Date.now() - st.alive < 30 * 60 * 1000) pendingAutoJoin = st.inClass;
    }
  } catch {}
}
process.on("uncaughtException", e => { lastProblem = "error: " + String((e && e.message) || e).slice(0, 120); log("uncaughtException " + ((e && e.stack) || e)); writeState(true); });
process.on("unhandledRejection", e => { log("unhandledRejection " + ((e && e.stack) || e)); });
ipcMain.on("in-class", (_e, info) => {
  inClassInfo = info && info.code ? { code: String(info.code).slice(0, 8), name: String(info.name || "").slice(0, 60) } : null;
  writeState(true);
});
app.on("child-process-gone", (_e, d) => { lastProblem = d.type + " process " + d.reason; log("child-process-gone " + JSON.stringify(d)); writeState(true); });

// The portable Windows .exe unpacks to a temp folder each run; PORTABLE_EXECUTABLE_FILE is the real file.
const EXE_PATH = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
const LAUNCHED_AT_STARTUP = process.argv.includes("--startup") || (IS_MAC && app.getLoginItemSettings().wasOpenedAtLogin);
const ICON = path.join(__dirname, "icon.png");

function createWindow() {
  win = new BrowserWindow({
    width: 480, height: 760, minWidth: 380, minHeight: 560,
    title: "ClassView Helper",
    icon: ICON,
    show: !LAUNCHED_AT_STARTUP,
    backgroundColor: "#eef1f3",
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.loadFile(path.join(__dirname, "app.html"));
  // If the page crashes or freezes, reload it and rejoin the class by itself.
  win.webContents.on("render-process-gone", (_e, d) => {
    lastProblem = "page " + d.reason; log("render-process-gone " + JSON.stringify(d)); writeState(true);
    if (d.reason === "clean-exit" || quitting) return;
    pendingAutoJoin = inClassInfo; lastExit = "ClassView restarted itself after a problem (" + d.reason + ")";
    setTimeout(() => { try { win && !win.isDestroyed() && win.reload(); } catch {} }, 800);
  });
  let hangT = null;
  win.on("unresponsive", () => {
    log("page unresponsive");
    clearTimeout(hangT);
    hangT = setTimeout(() => { try { lastProblem = "page froze"; pendingAutoJoin = inClassInfo; win.webContents.forcefullyCrashRenderer(); } catch {} }, 15000);
  });
  win.on("responsive", () => clearTimeout(hangT));
  // Closing the window by accident shouldn't drop the learner out of class.
  win.on("close", e => {
    if (quitting || !inClassInfo) return;
    e.preventDefault();
    const r = dialog.showMessageBoxSync(win, {
      type: "question", buttons: ["Keep sharing", "Leave class and close"], defaultId: 0, cancelId: 0, noLink: true,
      title: "ClassView Helper", message: "You're sharing your screen with your trainer.", detail: "Close ClassView and leave the class?",
    });
    if (r === 1) { quitting = true; inClassInfo = null; writeState(true); win.close(); }
    else win.minimize();
  });
  if (LAUNCHED_AT_STARTUP) win.once("ready-to-show", () => { win.showInactive(); win.minimize(); });
  if (process.env.CLASSVIEW_DEBUG) {
    win.webContents.on("console-message", (e) => console.log("[renderer]", e.level, e.message));
    win.webContents.on("preload-error", (_e, p, err) => console.log("[preload-error]", p, err));
    win.webContents.on("did-fail-load", (_e, c, d) => console.log("[fail-load]", c, d));
  }
  win.on("closed", () => { win = null; endControl(); eyesOff(); try { pointWin && pointWin.destroy(); } catch {} app.quit(); });
}

function createBar() {
  if (bar) return bar;
  const wa = screen.getPrimaryDisplay().workArea;
  const W = 380, H = 46;
  bar = new BrowserWindow({
    width: W, height: H, x: wa.x + wa.width - W - 16, y: wa.y + wa.height - H - 16,
    frame: false, resizable: false, movable: true, minimizable: false, maximizable: false,
    alwaysOnTop: true, skipTaskbar: true, focusable: false, show: false, hasShadow: true,
    backgroundColor: "#7a3fd0",
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false },
  });
  bar.setAlwaysOnTop(true, "screen-saver");
  if (IS_MAC) bar.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  bar.loadFile(path.join(__dirname, "bar.html"));
  bar.on("closed", () => { bar = null; });
  return bar;
}

app.whenReady().then(() => {
  readPreviousRun();
  writeState(true);
  setInterval(() => writeState(true), 60000);
  // Always share the whole primary screen, without a picker.
  session.defaultSession.setDisplayMediaRequestHandler(async (_req, cb) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } });
      const primary = String(screen.getPrimaryDisplay().id);
      const src = sources.find(s => s.display_id === primary) || sources[0];
      cb(src ? { video: src } : {});
    } catch (e) { cb({}); }
  });
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(["media", "display-capture", "notifications", "clipboard-sanitized-write"].includes(perm)));
  createWindow();
  createBar();
});
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => { quitting = true; });
app.on("will-quit", () => { inClassInfo = null; writeState(false); log("clean quit"); });
app.on("will-quit", () => { try { globalShortcut.unregisterAll(); } catch {} releaseAll(); eyesOff(); try { pointWin && pointWin.destroy(); } catch {} });

// ---------- permissions ----------
function permissions() {
  if (!IS_MAC) return { screen: "granted", accessibility: true };
  let scr = "unknown";
  try { scr = systemPreferences.getMediaAccessStatus("screen"); } catch {}
  let acc = false;
  try { acc = systemPreferences.isTrustedAccessibilityClient(false); } catch {}
  return { screen: scr, accessibility: acc };
}

ipcMain.handle("env", () => {
  const aj = pendingAutoJoin; pendingAutoJoin = null;   // rejoin once only
  const le = lastExit; lastExit = "";
  return envInfo(aj, le);
});
function envInfo(pendingAutoJoin, lastExit) { return ({
  platform: process.platform,
  version: app.getVersion(),
  robotOk: !!robot, robotErr,
  peer: process.env.CLASSVIEW_PEERHOST ? {
    host: process.env.CLASSVIEW_PEERHOST,
    port: Number(process.env.CLASSVIEW_PEERPORT || 443),
    path: process.env.CLASSVIEW_PEERPATH || "/",
    secure: process.env.CLASSVIEW_PEERSECURE !== "0",
  } : null,
  autoJoin: process.env.CLASSVIEW_AUTOJOIN || (pendingAutoJoin ? pendingAutoJoin.code + ":" + pendingAutoJoin.name : null),
  lastExit,
  startup: LAUNCHED_AT_STARTUP,
  testAutoAllow: process.env.CLASSVIEW_TEST_AUTOALLOW === "1",
}); }
ipcMain.handle("permissions", () => permissions());
// "Start when this computer starts" (opt-in, per laptop)
function loginOpts(on){ return IS_WIN ? { openAtLogin: on, path: EXE_PATH, args: ["--startup"] } : { openAtLogin: on }; }
ipcMain.handle("startup-get", () => {
  try { const s = IS_WIN ? app.getLoginItemSettings({ path: EXE_PATH, args: ["--startup"] }) : app.getLoginItemSettings(); return !!s.openAtLogin; } catch { return false; }
});
ipcMain.handle("startup-set", (_e, on) => { try { app.setLoginItemSettings(loginOpts(!!on)); return true; } catch { return false; } });
ipcMain.handle("ask-accessibility", () => { if (IS_MAC) { try { return systemPreferences.isTrustedAccessibilityClient(true); } catch { return false; } } return true; });
ipcMain.handle("open-settings", (_e, which) => {
  if (!IS_MAC) return;
  const pane = which === "screen" ? "Privacy_ScreenCapture" : "Privacy_Accessibility";
  shell.openExternal("x-apple.systempreferences:com.apple.preference.security?" + pane);
});
ipcMain.handle("relaunch", () => { app.relaunch(); app.exit(0); });
ipcMain.handle("minimize", () => { if (win && !win.isMinimized()) win.minimize(); });
ipcMain.handle("attention", (_e, text) => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
  win.setAlwaysOnTop(true); setTimeout(() => win && win.setAlwaysOnTop(false), 1500);
  if (IS_MAC) { try { app.dock.bounce("critical"); } catch {} } else { win.flashFrame(true); }
  try { if (Notification.isSupported()) new Notification({ title: "ClassView Helper", body: text || "Your trainer is asking to control your laptop" }).show(); } catch {}
});

// ---------- control session ----------
ipcMain.handle("control-start", (_e, platform) => {
  releaseAll();
  controlling = true;
  lastInputAt = Date.now();
  trainerPlatform = platform === "mac" ? "mac" : "win";
  const b = createBar();
  const show = () => { if (bar) bar.showInactive(); };
  if (b.webContents.isLoading()) b.webContents.once("did-finish-load", show); else show();
  try {
    globalShortcut.register("CommandOrControl+Shift+X", () => { if (win) win.webContents.send("stop-hotkey"); });
  } catch {}
  if (win) win.minimize();
  return true;
});
ipcMain.handle("control-end", () => { endControl(); return true; });
ipcMain.on("bar-stop", () => { if (win) win.webContents.send("stop-hotkey"); });

// ---------- "Point": a ring on the learner's screen, click-through, no control ----------
let pointWin = null, pointHideT = null, pointReady = null;
function getPointWin() {
  if (pointWin) return pointWin;
  const d = screen.getPrimaryDisplay();
  pointWin = new BrowserWindow({
    x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
    transparent: true, frame: false, resizable: false, movable: false, focusable: false,
    skipTaskbar: true, alwaysOnTop: true, show: false, hasShadow: false, enableLargerThanScreen: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false },
  });
  pointWin.setIgnoreMouseEvents(true);
  pointWin.setAlwaysOnTop(true, "screen-saver");
  if (IS_MAC) pointWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  pointReady = new Promise(r => pointWin.webContents.once("did-finish-load", r));
  pointWin.loadFile(path.join(__dirname, "point.html"));
  pointWin.on("closed", () => { pointWin = null; });
  return pointWin;
}
ipcMain.handle("point", async (_e, x, y) => {
  const w = getPointWin();
  await pointReady;
  w.setBounds(screen.getPrimaryDisplay().bounds);
  w.webContents.send("point", { x: Number(x) || 0, y: Number(y) || 0 });
  w.showInactive();
  clearTimeout(pointHideT);
  pointHideT = setTimeout(() => { if (pointWin) pointWin.hide(); }, 4500);
  return true;
});

// ---------- "Eyes on me": cover every display until the trainer releases ----------
// Idempotent (repeat messages don't flicker), re-asserted every second so nothing can sit on top,
// and it reports back whether every display is really covered.
let eyesWins = [], eyesTimer = null, eyesGuard = null, eyesText = "", eyesDisplays = "";
const EYES_DEFAULT = "Eyes on the trainer, please";
ipcMain.handle("eyes", async (_e, on, text) => {
  try {
    if (!on) { eyesOff(); return { on:false, ok:true }; }
    const r = await eyesOn(String(text || ""));
    if (!r.ok) r.err = "cover not visible (" + r.n + " of " + screen.getAllDisplays().length + " screens)";
    return r;
  } catch (e) { return { on: !!on, ok:false, err: String((e && e.message) || e).slice(0, 160) }; }
});
const displaySig = () => screen.getAllDisplays().map(d => [d.id, d.bounds.x, d.bounds.y, d.bounds.width, d.bounds.height].join(":")).join("|");
function eyesStatus(){
  const alive = eyesWins.filter(w => !w.isDestroyed());
  const ok = alive.length > 0 && alive.length === screen.getAllDisplays().length && alive.every(w => w.isVisible());
  return { on:true, ok, n: alive.length };
}
async function eyesOn(text) {
  const changedText = text !== eyesText; eyesText = text;
  if (eyesWins.length && eyesDisplays === displaySig()) {
    if (changedText) for (const w of eyesWins) { try { w.webContents.executeJavaScript("document.getElementById('m').textContent=" + JSON.stringify(text || EYES_DEFAULT)); } catch {} }
    eyesAssert();
    return eyesStatus();
  }
  await eyesBuild();
  clearInterval(eyesGuard); eyesGuard = setInterval(eyesAssert, 1000);
  // Safety net: never leave a screen covered for more than 15 minutes.
  clearTimeout(eyesTimer); eyesTimer = setTimeout(eyesOff, 15 * 60 * 1000);
  return eyesStatus();
}
function eyesBuild() {
  for (const w of eyesWins) { try { w.setClosable(true); w.destroy(); } catch {} }
  eyesWins = []; eyesDisplays = displaySig();
  return Promise.all(screen.getAllDisplays().map(d => new Promise(res => {
    const w = new BrowserWindow({
      x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
      frame: false, resizable: false, movable: false, minimizable: false, maximizable: false, closable: false,
      fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, show: false, backgroundColor: "#10161b",
      enableLargerThanScreen: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    });
    w.setAlwaysOnTop(true, "screen-saver");
    if (IS_MAC) w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    const load = () => { try { w.loadFile(path.join(__dirname, "eyes.html"), { query: { text: eyesText } }); } catch {} };
    load();
    w.webContents.on("did-fail-load", () => setTimeout(() => { if (!w.isDestroyed()) load(); }, 300));
    w.webContents.on("render-process-gone", () => setTimeout(() => { if (!w.isDestroyed()) load(); }, 300));
    // 1px taller than the screen: an exactly screen-sized topmost window can be treated by Windows as "full-screen"
    // and drawn black on some graphics drivers
    const box = { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height + 1 };
    let done = false;
    const showIt = () => {
      if (done || w.isDestroyed()) return; done = true;
      w.setBounds(box); w.show(); w.moveTop(); w.focus(); res();
      for (const t of [150, 600, 1500]) setTimeout(() => { try { if (!w.isDestroyed()) w.webContents.invalidate(); } catch {} }, t);
      setTimeout(() => eyesCheckDrawn(w), 2000);
    };
    w.once("ready-to-show", showIt);
    setTimeout(showIt, 2000);   // don't wait forever for the first paint: show it anyway
    w.on("minimize", () => { try { w.restore(); } catch {} });
    eyesWins.push(w);
  })));
}
// If the cover page didn't load (black, no text), load it again.
async function eyesCheckDrawn(w) {
  try {
    if (w.isDestroyed()) return;
    const ok = await w.webContents.executeJavaScript("!!(document.getElementById('m') && document.getElementById('m').textContent)");
    if (!ok) { log("eyes cover had no content; reloading"); w.webContents.reload(); }
  } catch { try { if (!w.isDestroyed()) w.webContents.reload(); } catch {} }
}
let eyesTick = 0;
function eyesAssert() {
  if (!eyesWins.length) return;
  if (eyesDisplays !== displaySig() || eyesWins.some(w => w.isDestroyed())) { eyesBuild(); return; }
  let anyFocused = false;
  for (const w of eyesWins) {
    try {
      if (!w.isVisible() || w.isMinimized()) { w.restore(); w.show(); }
      w.setAlwaysOnTop(true, "screen-saver"); w.moveTop();
      if (++eyesTick % 3 === 0) { w.webContents.invalidate(); eyesCheckDrawn(w); }   // keep it drawn
      if (w.isFocused()) anyFocused = true;
    } catch {}
  }
  // keep the keyboard on the cover too, so shortcuts can't reach the app underneath
  if (!anyFocused) { try { if (IS_MAC) app.focus({ steal: true }); eyesWins[0].focus(); } catch {} }
}
function eyesOff() {
  clearTimeout(eyesTimer); eyesTimer = null;
  clearInterval(eyesGuard); eyesGuard = null;
  for (const w of eyesWins) { try { w.setClosable(true); w.destroy(); } catch {} }
  eyesWins = []; eyesText = ""; eyesDisplays = "";
}

function endControl() {
  const was = controlling;
  controlling = false;
  releaseAll();
  try { globalShortcut.unregister("CommandOrControl+Shift+X"); } catch {}
  if (bar) bar.hide();
  // Stay out of the learner's way: the window was minimized when control started, so leave it there.
}

// ---------- input injection ----------
const buttons = new Set();     // mouse buttons currently held
const mods = new Set();        // robot modifier names currently held
const keysDown = new Set();    // robot key names currently held
let size = null, sizeAt = 0;
function screenSize() {
  const now = Date.now();
  if (!size || now - sizeAt > 3000) { try { size = robot.getScreenSize(); } catch { size = { width: 1920, height: 1080 }; } sizeAt = now; }
  return size;
}
function pt(nx, ny) {
  const s = screenSize();
  const c = v => Math.min(1, Math.max(0, Number(v) || 0));
  return [Math.round(c(nx) * (s.width - 1)), Math.round(c(ny) * (s.height - 1))];
}

const CODE_MAP = {
  Enter: "enter", NumpadEnter: "enter", Backspace: "backspace", Tab: "tab", Escape: "escape", Space: "space",
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
  Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown", Delete: "delete", Insert: "insert",
  CapsLock: "capslock", ContextMenu: "menu", PrintScreen: "printscreen",
  Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";",
  Quote: "'", Comma: ",", Period: ".", Slash: "/", Backquote: "`", IntlBackslash: "\\",
  NumpadAdd: "numpad_+", NumpadSubtract: "numpad_-", NumpadMultiply: "numpad_*", NumpadDivide: "numpad_/", NumpadDecimal: "numpad_.",
};
// Modifier keys, with Ctrl/Cmd swapped when trainer and learner use different systems,
// so the trainer's usual shortcuts (copy, undo…) do the expected thing on the learner's laptop.
function modName(code) {
  const learnerMac = IS_MAC, trainerMac = trainerPlatform === "mac";
  if (code.startsWith("Shift")) return "shift";
  if (code.startsWith("Alt")) return "alt";
  if (code.startsWith("Control")) return (!trainerMac && learnerMac) ? "command" : "control";
  if (code.startsWith("Meta") || code.startsWith("OS")) {
    if (trainerMac && !learnerMac) return "control";
    return "command";
  }
  return null;
}
function keyName(code) {
  if (!code) return null;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return "numpad_" + code.slice(6);
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code.toLowerCase();
  return CODE_MAP[code] || null;
}

function releaseAll() {
  if (!robot) return;
  for (const b of buttons) { try { robot.mouseToggle("up", b); } catch {} }
  buttons.clear();
  for (const k of keysDown) { try { robot.keyToggle(k, "up"); } catch {} }
  keysDown.clear();
  for (const m of mods) { try { robot.keyToggle(m, "up"); } catch {} }
  mods.clear();
}

// Safety net: if the trainer's connection hiccups and a "release" message is lost, never leave a
// mouse button or key held down on the learner's laptop for more than a few seconds of silence.
let lastInputAt = 0;
setInterval(() => {
  if ((buttons.size || mods.size || keysDown.size) && Date.now() - lastInputAt > 6000) releaseAll();
}, 1000);

ipcMain.on("input", (_e, m) => {
  if (!controlling || !robot || !m || typeof m !== "object") return;
  lastInputAt = Date.now();
  try {
    switch (m.e) {
      case "mm": {
        const [x, y] = pt(m.x, m.y);
        if (buttons.size) robot.dragMouse(x, y, [...buttons][0]); else robot.moveMouse(x, y);
        break;
      }
      case "md": {
        if (!["left", "right", "middle"].includes(m.b)) return;
        const [x, y] = pt(m.x, m.y);
        robot.moveMouse(x, y);
        robot.mouseToggle("down", m.b);
        buttons.add(m.b);
        break;
      }
      case "mu": {
        if (!["left", "right", "middle"].includes(m.b)) return;
        const [x, y] = pt(m.x, m.y);
        if (buttons.size) robot.dragMouse(x, y, m.b); else robot.moveMouse(x, y);
        robot.mouseToggle("up", m.b);
        buttons.delete(m.b);
        break;
      }
      case "wh": {
        const n = Math.max(-20, Math.min(20, Number(m.n) || 0));
        if (m.x != null) { const [x, y] = pt(m.x, m.y); robot.moveMouse(x, y); }
        if (IS_WIN) robot.scrollMouse(0, Math.round(n * 120));
        else if (IS_MAC) robot.scrollMouse(0, Math.round(n * 24));
        else robot.scrollMouse(0, Math.round(n) || Math.sign(n));
        break;
      }
      case "kd":
      case "ku": {
        const dir = m.e === "kd" ? "down" : "up";
        const mod = modName(String(m.code || ""));
        if (mod) {
          robot.keyToggle(mod, dir);
          if (dir === "down") mods.add(mod); else mods.delete(mod);
          return;
        }
        const k = keyName(String(m.code || ""));
        if (!k) return;
        if (IS_MAC) robot.keyToggle(k, dir, [...mods]); else robot.keyToggle(k, dir);
        if (dir === "down") keysDown.add(k); else keysDown.delete(k);
        break;
      }
      case "allup": releaseAll(); break;
    }
  } catch (e) { /* ignore a single bad event */ }
});
