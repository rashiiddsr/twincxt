// Twincxt for Linux (Electron). Windows (Go + WebView2) and macOS (Swift +
// WKWebView, macos/) do the same; all share ui/shell.html and ui/service.js.
// Linux keeps Chromium because the system WebKitGTK has no WebRTC (calls).
//
// Layout: one window. The shell (sidebar, title strip, settings) covers it;
// the account views (0 to 5, each WhatsApp or Telegram) sit in the content
// area on top of it. Every account added here has its own Electron session
// (partition), so two WhatsApp accounts stay signed in side by side.

const {
  app, BaseWindow, WebContentsView, BrowserWindow, ipcMain, Menu, Tray, Notification,
  nativeTheme, nativeImage, shell, session, systemPreferences, screen, clipboard, dialog,
} = require('electron');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const path = require('path');
const os = require('os');
const { Updater } = require('./updater');

const IS_MAC = process.platform === 'darwin';
const PLATFORM = IS_MAC ? 'mac' : 'linux';
const SIDE_W = 76;
const STRIP_H = IS_MAC ? 38 : 46; // Linux: the strip is a GNOME header bar
const MIN_W = 960;
const MIN_H = 620;
const WARM_MS = 10 * 60 * 1000;
// The storage every account used before accounts existed (and the two
// migrated ones still use, so their logins survive the update). Accounts
// added later get 'persist:twincxt-<id>' (userData/Partitions/twincxt-<id>).
const PARTITION = 'persist:twincxt';
const PROFILE_PREFIX = 'persist:twincxt-';
const MAX_ACCOUNTS = 5;
const ID_RE = /^[a-z0-9]{1,16}$/;
const UI = path.join(__dirname, 'ui');
const NAMES = { wa: 'WhatsApp', tg: 'Telegram' };
const isType = (t) => t === 'wa' || t === 'tg';

app.setName('Twincxt');
// For tests: keep all data in another folder.
if (process.env.TWINCXT_USERDATA) app.setPath('userData', process.env.TWINCXT_USERDATA);
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// ---- config -------------------------------------------------------------------

const CONFIG = path.join(app.getPath('userData'), 'config.json');
const DEFAULTS = {
  active: '', theme: 'system',
  autostart: false, startHidden: false, closeAction: 'tray',
  badge: true, releaseMedia: true,
  downloadDir: '', downloadAsk: false,
  autoUpdate: true, skippedVersion: '',
  blurMessages: false, blurPreviews: false, blurNames: false, blurPhotos: false, blurMedia: false,
  lockEnabled: false, lockType: 'pin', lockHash: '', lockSalt: '', lockAfter: 5, lockFails: 0, lockUntil: 0,
  window: { x: 0, y: 0, w: 1240, h: 800, maximized: false },
};
// Settings that were per service before accounts; they move into the two
// migrated accounts and leave the file.
const LEGACY_KEYS = ['zoomWa', 'zoomTg', 'notifyWa', 'notifyTg', 'telegramVersion'];
let migrated = false;
let cfg = loadConfig();
if (migrated) saveConfig();

function validZoom(z) { return z >= 50 && z <= 200 ? z : 100; }
function cleanName(v) {
  return Array.from(String(v == null ? '' : v).replace(/\s+/g, ' ').trim()).slice(0, 24).join('').trim();
}

function loadConfig() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CONFIG, 'utf8').replace(/^﻿/, '')); } catch (_) { /* first start */ }
  if (!c || typeof c !== 'object' || Array.isArray(c)) c = {};
  // No accounts yet (an older Twincxt, or the first start): the two services
  // of before become two accounts in the shared storage, so nobody has to
  // sign in again. A saved empty list means "no accounts" and stays so.
  if (!Array.isArray(c.accounts)) {
    migrated = true;
    c.accounts = [
      { id: 'wa', type: 'wa', name: '', profile: '', zoom: c.zoomWa, notify: c.notifyWa, preview: true, badge: true, tgVersion: 'a' },
      { id: 'tg', type: 'tg', name: '', profile: '', zoom: c.zoomTg, notify: c.notifyTg, preview: true, badge: true, tgVersion: c.telegramVersion },
    ];
  }
  for (const k of LEGACY_KEYS) if (k in c) { delete c[k]; migrated = true; }
  c = { ...DEFAULTS, ...c, window: { ...DEFAULTS.window, ...(c.window || {}) } };

  const list = [];
  const sharedUsed = { wa: false, tg: false };
  for (const a of c.accounts) {
    if (list.length >= MAX_ACCOUNTS) break;
    if (!a || typeof a !== 'object' || !isType(a.type)) continue;
    const id = String(a.id || '');
    if (!ID_RE.test(id) || list.some((x) => x.id === id)) continue;
    // Storage: '' is the shared one, else this account's own. Two accounts of
    // one service can't share storage (they would be the same login).
    let profile = a.profile === '' ? '' : PROFILE_PREFIX + id;
    if (profile === '' && sharedUsed[a.type]) profile = PROFILE_PREFIX + id;
    if (profile === '') sharedUsed[a.type] = true;
    list.push({
      id,
      type: a.type,
      name: cleanName(a.name),
      profile,
      zoom: validZoom(a.zoom),
      notify: a.notify !== false,
      preview: a.preview !== false,
      badge: a.badge !== false,
      tgVersion: a.tgVersion === 'k' ? 'k' : 'a',
    });
  }
  c.accounts = list;
  if (!list.some((a) => a.id === c.active)) c.active = list.length ? list[0].id : '';
  if (!['light', 'dark', 'system'].includes(c.theme)) c.theme = 'system';
  if (!['tray', 'quit'].includes(c.closeAction)) c.closeAction = 'tray';
  c.badge = c.badge !== false;
  c.releaseMedia = c.releaseMedia !== false;
  if (![0, 1, 5, 15].includes(c.lockAfter)) c.lockAfter = 5;
  if (c.lockType !== 'password') c.lockType = 'pin';
  if (c.lockEnabled && !c.lockHash) c.lockEnabled = false;
  return c;
}

function saveConfig() {
  try {
    fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
    fs.writeFileSync(CONFIG + '.tmp', JSON.stringify(cfg, null, 2));
    fs.renameSync(CONFIG + '.tmp', CONFIG);
  } catch (e) { log('config: ' + e.message); }
}

function log(line) {
  if (!process.env.TWINCXT_DEBUG) return;
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'debug.log'), new Date().toISOString().slice(11, 23) + '  ' + line + '\n'); } catch (_) {}
}

// ---- state ----------------------------------------------------------------------

let win = null;
let shellView = null;
let shellReady = false;
let tray = null;
let refreshTray = () => {};
let quitting = false;
let settingsOpen = false;
let locked = false; // a required update must be installed first
let appLocked = false; // the app lock screen is showing
let awaySince = 0;
let lastMaxToggle = 0;
let fullSvc = ''; // the account whose page is in HTML full screen
let updater = null;
// One entry per account, keyed by account id (no prototype: ids are free text).
const svcs = Object.create(null);
const popups = new Map(); // BrowserWindow -> { svc: account id, closing }
const views = new Map(); // webContents.id -> { svc: account id, type, popup }
const sessionsReady = new Set(); // partitions set up by setupSession

function makeSvc(a) {
  return { id: a.id, type: a.type, acc: a, view: null, unread: 0, strip: null, ready: false, leftAt: 0, cold: false, removed: false };
}
for (const a of cfg.accounts) svcs[a.id] = makeSvc(a);

// The accounts' entries in sidebar order.
function ordered() {
  return cfg.accounts.map((a) => svcs[a.id]).filter(Boolean);
}

function partitionOf(a) {
  return a.profile || PARTITION;
}

function serviceURL(a) {
  return a.type === 'wa' ? 'https://web.whatsapp.com/' : `https://web.telegram.org/${a.tgVersion === 'k' ? 'k' : 'a'}/`;
}

// The name shown for an account: its own name, else the service name,
// numbered when several accounts of that service have no name ("WhatsApp 2").
// Same rule as label() in ui/shell.html.
function accLabel(a) {
  if (!a) return 'Twincxt';
  const name = String(a.name || '').trim();
  if (name) return name;
  const same = cfg.accounts.filter((x) => x.type === a.type && !String(x.name || '').trim());
  const base = NAMES[a.type] || 'Account';
  return same.length > 1 ? `${base} ${same.indexOf(a) + 1}` : base;
}

function isDark() {
  return cfg.theme === 'dark' || (cfg.theme === 'system' && nativeTheme.shouldUseDarkColors);
}

function trusted(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    return ['whatsapp.com', 'whatsapp.net', 'telegram.org'].some((d) => u.hostname === d || u.hostname.endsWith('.' + d));
  } catch (_) { return false; }
}

// A Chrome user agent with this Electron's Chromium version: WhatsApp refuses
// browsers it does not recognise, and Electron's own agent names Electron.
const USER_AGENT = (() => {
  const v = process.versions.chrome.split('.')[0] + '.0.0.0';
  const osPart = IS_MAC ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`;
})();

const SERVICE_JS = fs.readFileSync(path.join(UI, 'service.js'), 'utf8');
// The page script needs the service (wa / tg), not the account id.
function serviceScript(type, popup) {
  return SERVICE_JS.split('__SVC__').join(type).split('__POPUP__').join(popup ? 'true' : 'false');
}

// Clicks WhatsApp's own "Move here" so a call (and the camera) returns to the
// main window when you close the call window.
const MOVE_HERE_JS = `(function(){
  var re=/move here|pindahkan ke sini|pindah ke sini|mover aqu|mover para c|hierher|ici/i;
  var els=document.querySelectorAll('button,[role="button"]');
  for(var i=0;i<els.length;i++){
    var l=(els[i].getAttribute('aria-label')||'')+' '+(els[i].getAttribute('title')||'')+' '+(els[i].textContent||'');
    if(re.test(l)){els[i].click();return true;}
  }
  return false;
})()`;

// ---- shell ----------------------------------------------------------------------

function shellEval(js) {
  if (shellReady && shellView) shellView.webContents.executeJavaScript(js).catch(() => {});
}

function pushState() {
  shellEval('twincxt.state(' + JSON.stringify({
    platform: PLATFORM,
    version: app.getVersion(),
    // Without profile: where an account keeps its data is the host's business.
    accounts: cfg.accounts.map((a) => ({
      id: a.id, type: a.type, name: a.name, zoom: a.zoom,
      notify: a.notify, preview: a.preview, badge: a.badge, tgVersion: a.tgVersion,
    })),
    active: cfg.active,
    maxAccounts: MAX_ACCOUNTS,
    multiSession: true,
    theme: cfg.theme,
    autostart: cfg.autostart,
    startHidden: cfg.startHidden,
    closeAction: cfg.closeAction,
    badge: cfg.badge,
    releaseMedia: cfg.releaseMedia,
    downloadDir: downloadDir(),
    downloadCustom: !!cfg.downloadDir,
    downloadAsk: cfg.downloadAsk,
    autoUpdate: cfg.autoUpdate,
    blurMessages: cfg.blurMessages,
    blurPreviews: cfg.blurPreviews,
    blurNames: cfg.blurNames,
    blurPhotos: cfg.blurPhotos,
    blurMedia: cfg.blurMedia,
    lockEnabled: cfg.lockEnabled,
    locked: appLocked,
    lockAfter: cfg.lockAfter,
    lockType: cfg.lockType,
    decorationLayout: DECORATION_LAYOUT,
    maximized: !!win && win.isMaximized(),
    settingsOpen,
  }) + ')');
}

// GNOME's window button layout, for the header bar buttons the shell draws.
const DECORATION_LAYOUT = (() => {
  if (IS_MAC) return '';
  try {
    const v = execFileSync('gsettings', ['get', 'org.gnome.desktop.wm.preferences', 'button-layout'],
      { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().replace(/^'|'$/g, '');
    if (v) return v;
  } catch (_) { /* not GNOME */ }
  return 'appmenu:minimize,maximize,close';
})();

const BLUR_KEYS = ['blurMessages', 'blurPreviews', 'blurNames', 'blurPhotos', 'blurMedia'];
// Hands the blur settings to a service page (ui/service.js keeps them in the
// site's localStorage so the next load is blurred from the start).
function pushPrivacy(s) {
  if (!s || !s.view) return;
  const p = {};
  for (const k of BLUR_KEYS) p[k] = !!cfg[k];
  s.view.webContents.executeJavaScript('window.twincxtPrivacy && window.twincxtPrivacy(' + JSON.stringify(p) + ')').catch(() => {});
}

function pushUnread(s) {
  shellEval(`twincxt.unread(${JSON.stringify(s.id)},${s.unread})`);
  updateBadge();
}

// The app icon counts the accounts that have "Count in the unread badge" on;
// the tray tooltip counts them all.
function updateBadge() {
  let total = 0;
  let counted = 0;
  for (const s of ordered()) {
    total += s.unread;
    if (s.acc.badge) counted += s.unread;
  }
  const shown = cfg.badge ? counted : 0;
  if (IS_MAC) app.dock.setBadge(shown ? String(shown) : '');
  else app.setBadgeCount(shown);
  if (tray) tray.setToolTip(total ? `Twincxt · ${total} unread` : 'Twincxt');
}

function applyStrip() {
  const s = svcs[cfg.active];
  if (settingsOpen || appLocked || !s || !s.strip) return shellEval("twincxt.strip('', '')");
  const { r, g, b } = s.strip;
  const dark = (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
  shellEval(`twincxt.strip(${JSON.stringify(`rgb(${r},${g},${b})`)},${JSON.stringify(dark ? '#D1D7DB' : '#3B4A54')})`);
}

// After an account was added, removed, moved or renamed: the places outside
// the shell that list accounts.
function accountsChanged() {
  if (IS_MAC) buildMenu();
  refreshTray();
  updateBadge();
}

// ---- window and layout -------------------------------------------------------------

function contentSize() {
  const [w, h] = win.getContentSize();
  return { w, h };
}

// The visible account is on top; the others stay running underneath the
// shell ("warm") so switching is instant and calls keep working. After
// WARM_MS out of view (and with no call window or audio) one is paused.
function layout() {
  if (!win) return;
  const { w, h } = contentSize();
  shellView.setBounds({ x: 0, y: 0, width: w, height: h });
  const order = [];
  for (const s of ordered()) {
    if (!s.view) continue;
    const full = fullSvc === s.id;
    s.view.setBounds(full ? { x: 0, y: 0, width: w, height: h } : { x: SIDE_W, y: STRIP_H, width: Math.max(0, w - SIDE_W), height: Math.max(0, h - STRIP_H) });
    const onTop = !appLocked && ((!settingsOpen && s.id === cfg.active) || full);
    if (onTop) {
      s.leftAt = 0;
      setCold(s, false);
      s.view.setVisible(true);
    } else {
      if (!s.leftAt) s.leftAt = Date.now();
      // Covered by the shell, the page would still be drawn every frame.
      // Hidden it is not drawn, but keeps running at full speed (no
      // background throttling until it goes cold). A page in a call (sound
      // or a call window) stays as it is.
      if (!s.cold) s.view.setVisible(busy(s) || !!s.pairing);
    }
    order.push({ s, onTop });
  }
  // z-order: accounts out of view, then the shell, then the visible account.
  const cv = win.contentView;
  for (const { s, onTop } of order) if (!onTop) cv.addChildView(s.view, 0);
  cv.addChildView(shellView);
  for (const { s, onTop } of order) if (onTop) cv.addChildView(s.view);
}

function setCold(s, cold) {
  if (s.cold === cold || !s.view) return;
  s.cold = cold;
  log(`${s.id}: cold=${cold}`);
  // A paused page in the background must not keep the camera or microphone.
  if (cold) releaseMedia(s, 'all');
  s.view.setVisible(!cold);
  s.view.webContents.setBackgroundThrottling(cold);
}

function busy(s) {
  for (const p of popups.values()) if (p.svc === s.id) return true;
  return !!s.view && s.view.webContents.isCurrentlyAudible();
}

setInterval(() => {
  for (const s of ordered()) {
    if (s.leftAt && !s.cold && Date.now() - s.leftAt >= WARM_MS && !busy(s) && !s.pairing) setCold(s, true);
  }
}, Math.min(60000, WARM_MS / 2));

// ---- camera, microphone and screen sharing ------------------------------------------
// ui/service.js remembers every track a page opens; twincxtReleaseMedia stops
// them. Chromium keeps a hidden page's camera running, so this is how the
// camera light goes off when nobody can see the page any more.

function releaseMedia(s, kind) {
  if (!s || !s.view) return;
  s.view.webContents.executeJavaScript(`window.twincxtReleaseMedia && window.twincxtReleaseMedia(${JSON.stringify(kind)})`).catch(() => {});
}

// A call window that is open (not being closed by you): the call goes on there.
function hasCallWindow(s) {
  for (const [child, p] of popups) if (p.svc === s.id && !p.closing && !child.isDestroyed()) return true;
  return false;
}

function releaseAllMedia(kind, why) {
  log(`media: release ${kind} (${why})`);
  for (const s of ordered()) if (!hasCallWindow(s)) releaseMedia(s, kind);
}

// The window went to the tray (close button, or the tray icon).
function hideToTray() {
  if (!win) return;
  const done = () => { if (cfg.releaseMedia) releaseAllMedia('all', 'hidden'); };
  if (IS_MAC && win.isFullScreen()) {
    win.once('leave-full-screen', () => { if (win) win.hide(); done(); });
    win.setFullScreen(false);
  } else {
    win.hide();
    done();
  }
}

function focusActive() {
  const s = svcs[cfg.active];
  if (settingsOpen || appLocked || !s || !s.view) {
    if (!shellView) return;
    shellView.webContents.focus();
    if (appLocked) shellEval('twincxt.focusLock && twincxt.focusLock()'); // ready to type
    return;
  }
  s.view.webContents.focus();
}

function selectService(id, source) {
  if (!svcs[id]) return;
  if (locked) { settingsOpen = true; layout(); pushState(); return; }
  log(`select ${id} by ${source}`);
  cfg.active = id;
  settingsOpen = false;
  layout();
  pushState();
  applyStrip();
  focusActive();
  saveConfig();
}

// The next (dir 1) or previous (dir -1) account, wrapping around.
function selectStep(dir, source) {
  const list = cfg.accounts;
  if (!list.length) return;
  const i = list.findIndex((a) => a.id === cfg.active);
  const n = list.length;
  selectService(list[(((i < 0 ? 0 : i + dir) % n) + n) % n].id, source);
}

function toggleSettings(on) {
  settingsOpen = locked || (on === undefined ? !settingsOpen : on);
  layout();
  pushState();
  applyStrip();
  focusActive();
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  focusActive();
}

function lockForUpdate() {
  if (locked) return;
  locked = true;
  log('update: below the minimum version, services locked');
  settingsOpen = true;
  layout();
  pushState();
  applyStrip();
  showWindow();
}

function createWindow() {
  const wb = cfg.window;
  const visible = screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    return wb.w >= MIN_W / 2 && wb.x < a.x + a.width && wb.x + wb.w > a.x && wb.y < a.y + a.height && wb.y + wb.h > a.y;
  });
  win = new BaseWindow({
    width: Math.max(MIN_W, wb.w || 1240),
    height: Math.max(MIN_H, wb.h || 800),
    ...(visible ? { x: wb.x, y: wb.y } : {}),
    minWidth: MIN_W,
    minHeight: MIN_H,
    show: false,
    title: 'Twincxt',
    backgroundColor: isDark() ? '#1A1A1A' : '#EBEBEB',
    ...(IS_MAC
      ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 14, y: 13 } }
      : { frame: false, autoHideMenuBar: true, icon: path.join(UI, 'icons', 'app.png') }),
  });

  shellView = new WebContentsView({
    webPreferences: { preload: path.join(__dirname, 'preload-shell.js'), contextIsolation: true, sandbox: true, spellcheck: false },
  });
  shellView.setBackgroundColor(isDark() ? '#1A1A1A' : '#EBEBEB');
  win.contentView.addChildView(shellView);
  shellView.webContents.loadFile(path.join(UI, 'shell.html'));
  shellView.webContents.on('will-navigate', (e) => e.preventDefault());
  shellView.webContents.on('before-input-event', (e, input) => onKey(e, input));

  for (const s of ordered()) createService(s);

  win.on('resize', () => { layout(); pushState(); });
  win.on('maximize', () => { lastMaxToggle = Date.now(); pushState(); });
  win.on('unmaximize', () => { lastMaxToggle = Date.now(); pushState(); });
  win.on('focus', () => { win.flashFrame(false); checkAway(); awaySince = 0; focusActive(); });
  win.on('blur', () => { if (!awaySince) awaySince = Date.now(); });
  win.on('minimize', () => { if (!awaySince) awaySince = Date.now(); });
  win.on('hide', () => { if (!awaySince) awaySince = Date.now(); });
  win.on('close', (e) => {
    saveBounds();
    if (!quitting && cfg.closeAction === 'tray') {
      e.preventDefault();
      hideToTray();
    }
  });
  win.on('closed', () => {
    win = null;
    // "Keluar" chosen for the close button: quit (macOS would otherwise keep
    // the app running without a window).
    if (!quitting) { quitting = true; app.quit(); }
  });

  if (cfg.lockEnabled) appLocked = true;
  layout();
  const autostarted = process.argv.includes('--autostart') || (IS_MAC && app.getLoginItemSettings().wasOpenedAtLogin);
  if (!(autostarted && cfg.startHidden)) {
    if (wb.maximized) win.maximize();
    win.show();
  }
}

function saveBounds() {
  if (!win || win.isMinimized() || win.isFullScreen()) return;
  const b = win.isMaximized() ? (cfg.window || {}) : win.getBounds();
  cfg.window = { x: b.x, y: b.y, w: b.width || b.w, h: b.height || b.h, maximized: win.isMaximized() };
  saveConfig();
}

// ---- accounts -----------------------------------------------------------------------

function webPrefs(extra) {
  return {
    preload: path.join(__dirname, 'preload-service.js'),
    contextIsolation: true,
    sandbox: true,
    partition: PARTITION,
    spellcheck: true,
    ...extra,
  };
}

function createService(s) {
  const partition = partitionOf(s.acc);
  setupSession(partition);
  const view = new WebContentsView({ webPreferences: webPrefs({ partition }) });
  s.view = view;
  const wc = view.webContents;
  views.set(wc.id, { svc: s.id, type: s.type, popup: false });
  view.setBackgroundColor(isDark() ? '#161717' : '#FFFFFF');
  wc.setUserAgent(USER_AGENT);
  wc.setVisualZoomLevelLimits(1, 1); // no pinch zoom
  wc.setZoomFactor(s.acc.zoom / 100);
  wc.on('did-finish-load', () => { wc.setZoomFactor(s.acc.zoom / 100); pushPrivacy(s); });
  configurePage(wc, s.id);

  wc.on('page-title-updated', (_e, title) => {
    if (s.removed) return;
    const m = /\((\d+)\)/.exec(title || '');
    const n = m ? Number(m[1]) : 0;
    if (n !== s.unread) { s.unread = n; pushUnread(s); }
  });
  wc.on('did-start-navigation', (_e, url, inPage, isMain) => {
    if (s.removed) return;
    if (isMain && !inPage && trusted(url)) { s.ready = false; shellEval(`twincxt.loading(${JSON.stringify(s.id)},true)`); }
  });
  wc.on('did-stop-loading', () => {
    if (s.removed) return;
    s.ready = true;
    shellEval(`twincxt.loading(${JSON.stringify(s.id)},false)`);
  });
  wc.on('render-process-gone', (_e, d) => {
    log(`${s.id}: renderer gone (${d.reason})`);
    if (d.reason !== 'clean-exit' && !s.removed && !wc.isDestroyed()) wc.reload();
  });
  wc.on('enter-html-full-screen', () => { if (!win) return; fullSvc = s.id; win.setFullScreen(true); layout(); });
  wc.on('leave-html-full-screen', () => { if (!win) return; fullSvc = ''; win.setFullScreen(false); layout(); });

  wc.loadURL(serviceURL(s.acc));
}

// Sign out: everything the account's page stored. Its own storage is emptied
// completely; in the shared storage only this service's site is cleared (the
// other service may still be signed in there).
function clearAccountData(a) {
  const ses = session.fromPartition(partitionOf(a));
  if (a.profile) return Promise.all([ses.clearStorageData(), ses.clearCache()]);
  return ses.clearStorageData({ origin: new URL(serviceURL(a)).origin });
}

function closeContents(wc) {
  try {
    if (wc.isDestroyed()) return;
    if (typeof wc.close === 'function') wc.close(); else wc.destroy();
  } catch (e) { log('close view: ' + e.message); }
}

function onAccountMessage(m) {
  const id = String(m.id || '');
  switch (m.op) {
    case 'add': addAccount(m.type, m.name); break;
    case 'remove': removeAccount(id); break;
    case 'move': moveAccount(id, Number(m.dir)); break;
    case 'set': setAccountOption(id, String(m.key || ''), m.value); break;
  }
}

function addAccount(type, name) {
  if (locked || appLocked || !isType(type)) return;
  if (cfg.accounts.length >= MAX_ACCOUNTS) {
    log(`account: not added, already ${MAX_ACCOUNTS}`);
    pushState();
    return;
  }
  let id;
  do { id = 'a' + crypto.randomBytes(3).toString('hex'); } while (svcs[id] || cfg.accounts.some((x) => x.id === id));
  const a = {
    id, type, name: cleanName(name), profile: PROFILE_PREFIX + id,
    zoom: 100, notify: true, preview: true, badge: true, tgVersion: 'a',
  };
  log(`account: add ${id} (${type})`);
  cfg.accounts.push(a);
  const s = makeSvc(a);
  svcs[id] = s;
  createService(s);
  cfg.active = id;
  settingsOpen = false;
  saveConfig();
  layout();
  pushState();
  applyStrip();
  focusActive();
  accountsChanged();
}

function removeAccount(id) {
  const s = svcs[id];
  if (!s || locked || appLocked) return;
  const i = cfg.accounts.indexOf(s.acc);
  log(`account: remove ${id}`);
  s.removed = true;
  // destroy() skips the call window's close handler (no "Move here" dance).
  for (const [child, p] of [...popups]) if (p.svc === id && !child.isDestroyed()) child.destroy();
  if (fullSvc === id) { fullSvc = ''; if (win && win.isFullScreen()) win.setFullScreen(false); }
  const view = s.view;
  s.view = null;
  if (view) {
    views.delete(view.webContents.id);
    if (win) win.contentView.removeChildView(view);
    closeContents(view.webContents);
  }
  // With the page gone nothing writes to its storage while it is cleared.
  // A dedicated storage's folder itself goes at the next start (cleanPartitions).
  clearAccountData(s.acc).then(() => log(`account: ${id} data cleared`), (e) => log(`account: clearing ${id}: ${e.message}`));
  if (i >= 0) cfg.accounts.splice(i, 1);
  delete svcs[id];
  if (cfg.active === id) {
    const next = cfg.accounts[i] || cfg.accounts[i - 1];
    cfg.active = next ? next.id : '';
  }
  saveConfig();
  layout();
  pushState();
  applyStrip();
  focusActive();
  accountsChanged();
}

function moveAccount(id, dir) {
  const list = cfg.accounts;
  const i = list.findIndex((a) => a.id === id);
  const j = i + (dir < 0 ? -1 : 1);
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  saveConfig();
  layout();
  pushState();
  accountsChanged();
}

function setAccountOption(id, key, value) {
  const s = svcs[id];
  if (!s) return;
  const a = s.acc;
  switch (key) {
    case 'name': a.name = cleanName(value); break;
    case 'notify': a.notify = !!value; break;
    case 'preview': a.preview = !!value; break;
    case 'badge': a.badge = !!value; break;
    case 'tgVersion':
      if (a.type === 'tg' && (value === 'a' || value === 'k') && value !== a.tgVersion) {
        a.tgVersion = value;
        if (s.view) s.view.webContents.loadURL(serviceURL(a));
      }
      break;
    default: return;
  }
  saveConfig();
  pushState();
  accountsChanged();
}

// Settings shared by the account views and their call windows.
function configurePage(wc, svcId) {
  wc.setWindowOpenHandler(({ url, features }) => {
    const s = svcs[svcId];
    if (s && (trusted(url) || url === '' || url.startsWith('about:'))) {
      // WhatsApp's call window: the page itself only opens it from "Move to
      // new window" (see ui/service.js). It must use the account's storage,
      // or the call would not be signed in.
      const size = {};
      for (const part of String(features || '').split(',')) {
        const [k, v] = part.split('=').map((x) => (x || '').trim());
        if ((k === 'width' || k === 'height') && Number(v) >= 200) size[k] = Number(v);
      }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: size.width || 960,
          height: size.height || 680,
          minWidth: 360,
          minHeight: 300,
          title: accLabel(s.acc),
          autoHideMenuBar: true,
          backgroundColor: isDark() ? '#161717' : '#FFFFFF',
          icon: IS_MAC ? undefined : path.join(UI, 'icons', 'app.png'),
          webPreferences: webPrefs({ partition: partitionOf(s.acc) }),
        },
      };
    }
    if (/^(https?:|mailto:|tel:)/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('did-create-window', (child) => setupPopup(child, svcId));
  wc.on('will-navigate', (e, url) => {
    if (trusted(url) || !/^https?:/i.test(url)) return;
    e.preventDefault();
    shell.openExternal(url);
  });
  wc.on('before-input-event', (e, input) => onKey(e, input));
  wc.on('context-menu', (_e, params) => contextMenu(wc, params));
}

function setupPopup(child, svcId) {
  const s0 = svcs[svcId];
  if (!s0) { child.destroy(); return; } // the account was just removed
  const wcId = child.webContents.id;
  popups.set(child, { svc: svcId, closing: false });
  views.set(wcId, { svc: svcId, type: s0.type, popup: true });
  child.webContents.setUserAgent(USER_AGENT);
  child.webContents.setVisualZoomLevelLimits(1, 1);
  configurePage(child.webContents, svcId);
  log(`popup: opened for ${svcId}`);

  // Closing the call window hands the call back to the main window through
  // WhatsApp's own "Move here". Until WhatsApp has done so the window stays
  // "visible" to the page but invisible to you, so the camera keeps running.
  child.on('close', (e) => {
    const p = popups.get(child);
    const s = svcs[svcId];
    if (!p || p.closing || !s || s.type !== 'wa' || !s.view || quitting) return;
    p.closing = true;
    e.preventDefault();
    if (IS_MAC) child.setOpacity(0); else child.setPosition(-32000, -32000);
    child.setIgnoreMouseEvents(true);
    child.setSkipTaskbar(true);
    log(`popup: closed by you, asking WhatsApp (${svcId}) to move the call back`);
    s.view.webContents.executeJavaScript(MOVE_HERE_JS).then((found) => {
      if (!found && !child.isDestroyed()) child.destroy();
    }).catch(() => { if (!child.isDestroyed()) child.destroy(); });
    setTimeout(() => { if (!child.isDestroyed()) child.destroy(); }, 3000);
  });
  child.on('closed', () => { popups.delete(child); views.delete(wcId); });
}

function contextMenu(wc, p) {
  const items = [];
  for (const word of p.dictionarySuggestions || []) {
    items.push({ label: word, click: () => wc.replaceMisspelling(word) });
  }
  if (p.misspelledWord) {
    items.push({ label: 'Add to Dictionary', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
    items.push({ type: 'separator' });
  }
  // Only real web links: photos, videos and files in WhatsApp and Telegram
  // are blob: or data: addresses that mean nothing outside the page.
  if (p.linkURL && /^https?:\/\//i.test(p.linkURL)) {
    items.push({ label: 'Open Link in Browser', click: () => shell.openExternal(p.linkURL) });
    items.push({ label: 'Copy Link', click: () => clipboard.writeText(p.linkURL) });
    items.push({ type: 'separator' });
  }
  if (p.mediaType === 'image') {
    items.push({ label: 'Copy Image', click: () => wc.copyImageAt(p.x, p.y) });
    items.push({ type: 'separator' });
  }
  const f = p.editFlags || {};
  if (p.isEditable) {
    items.push({ label: 'Undo', role: 'undo', enabled: f.canUndo });
    items.push({ label: 'Redo', role: 'redo', enabled: f.canRedo });
    items.push({ type: 'separator' });
    items.push({ label: 'Cut', role: 'cut', enabled: f.canCut });
  }
  if (p.isEditable || p.selectionText) items.push({ label: 'Copy', role: 'copy', enabled: f.canCopy });
  if (p.isEditable) items.push({ label: 'Paste', role: 'paste', enabled: f.canPaste });
  if (p.isEditable || p.selectionText) items.push({ label: 'Select All', role: 'selectAll' });
  while (items.length && items[items.length - 1].type === 'separator') items.pop();
  if (items.length) Menu.buildFromTemplate(items).popup();
}

// Shortcuts while any page has focus. macOS: ⌘1…⌘9 / ⌘,; Linux: Alt+1…Alt+9 / Ctrl+,.
// Ctrl+Tab / Ctrl+Shift+Tab: the next / previous account everywhere.
function onKey(e, input) {
  if (input.type !== 'keyDown') return;
  const mod = IS_MAC ? input.meta : input.alt;
  const settingsMod = IS_MAC ? input.meta : input.control;
  const digit = /^[1-9]$/.test(input.key) ? Number(input.key) : 0;
  let handled = true;
  if ((IS_MAC ? input.meta : input.control) && !input.alt && !input.shift && input.key.toLowerCase() === 'l') {
    lockNow();
    e.preventDefault();
    return;
  }
  if (appLocked) {
    if ((input.control && input.key === 'Tab') || (mod && digit) || (settingsMod && input.key === ',')) e.preventDefault();
    return;
  }
  if (input.control && input.key === 'Tab') selectStep(input.shift ? -1 : 1, 'Ctrl+Tab');
  else if (mod && !input.control && digit) {
    const a = cfg.accounts[digit - 1];
    if (a) selectService(a.id, 'shortcut');
  }
  else if (settingsMod && input.key === ',') toggleSettings();
  else handled = false;
  if (handled) e.preventDefault();
}

// ---- messages from the shell and the pages ---------------------------------------------

ipcMain.on('shell-msg', (_e, raw) => {
  let m;
  try { m = JSON.parse(raw); } catch (_) { return; }
  if (!m || typeof m !== 'object') return;
  log('shell: ' + raw);
  switch (m.type) {
    case 'ready':
      shellReady = true;
      pushState();
      for (const s of ordered()) {
        pushUnread(s);
        shellEval(`twincxt.loading(${JSON.stringify(s.id)},${!s.ready})`);
      }
      applyStrip();
      if (updater) updater.onState(updater.state);
      if (appLocked && win && win.isFocused()) focusActive();
      break;
    case 'select': selectService(String(m.data), 'sidebar'); break;
    case 'settings': toggleSettings(!!m.data); break;
    case 'zoom': if (m.data) setZoom(String(m.data.svc), Number(m.data.value)); break;
    case 'account': onAccountMessage(m.data || {}); break;
    case 'set': if (m.data) setOption(m.data.key, m.data.value); break;
    case 'action': runAction(String(m.data)); break;
    case 'lock': onLockMessage(m.data || {}); break;
    case 'download':
      if (m.data === 'choose') chooseDownloadDir();
      else { cfg.downloadDir = ''; saveConfig(); pushState(); }
      break;
    case 'update':
      if (m.data === 'check') updater.check(true);
      else if (m.data === 'install') updater.install();
      else if (m.data === 'skip') updater.skip();
      break;
    case 'window':
      if (m.data === 'min') win.minimize();
      else if (m.data === 'max') {
        // A double-click on the header bar may already have been handled by
        // the window manager.
        if (Date.now() - lastMaxToggle > 400) win.isMaximized() ? win.unmaximize() : win.maximize();
      }
      else if (m.data === 'close') win.close();
      break;
  }
});

ipcMain.on('service-init', (e) => {
  const v = views.get(e.sender.id);
  // A call window's page may load before did-create-window: treat an unknown
  // page as a call window (service.js only uses the service name outside call
  // windows, so which account it belongs to does not matter there).
  e.returnValue = v ? serviceScript(v.type, v.popup) : serviceScript('wa', true);
});

ipcMain.on('svc-msg', (e, raw) => {
  const v = views.get(e.sender.id);
  if (!v) return;
  const s = svcs[v.svc];
  if (!s) return;
  let m;
  try { m = JSON.parse(raw); } catch (_) { return; }
  if (!m || typeof m !== 'object') return;
  log(`${v.svc}${v.popup ? ' popup' : ''}: ${raw.slice(0, 300)}`);
  if (m.type === 'frame' && !v.popup) {
    const c = { r: m.r | 0, g: m.g | 0, b: m.b | 0 };
    if (!s.strip || s.strip.r !== c.r || s.strip.g !== c.g || s.strip.b !== c.b) {
      s.strip = c;
      if (s.id === cfg.active) applyStrip();
    }
  } else if (m.type === 'notify') {
    notifyMessage(s, String(m.title || ''), String(m.body || ''));
  } else if (m.type === 'pairing' && !v.popup) {
    // Signing in (QR code, chats loading): kept visible and never paused, so
    // the phone does not give up on the link.
    s.pairing = !!m.on;
    if (s.pairing) setCold(s, false);
    layout();
  }
});

function setZoom(id, z) {
  const s = svcs[id];
  if (!s) return;
  s.acc.zoom = validZoom(z);
  if (s.view) s.view.webContents.setZoomFactor(s.acc.zoom / 100);
  saveConfig();
}

function setOption(key, value) {
  switch (key) {
    case 'theme': if (['light', 'dark', 'system'].includes(value)) { cfg.theme = value; nativeTheme.themeSource = value; } break;
    case 'autostart': cfg.autostart = !!value; setAutostart(cfg.autostart); break;
    case 'startHidden': cfg.startHidden = !!value; break;
    case 'closeAction': cfg.closeAction = value === 'quit' ? 'quit' : 'tray'; break;
    case 'badge': cfg.badge = !!value; updateBadge(); break;
    case 'releaseMedia': cfg.releaseMedia = !!value; break;
    case 'downloadAsk': cfg.downloadAsk = !!value; break;
    case 'autoUpdate': cfg.autoUpdate = !!value; if (cfg.autoUpdate) updater.check(false); break;
    case 'blurMessages': case 'blurPreviews': case 'blurNames': case 'blurPhotos': case 'blurMedia':
      cfg[key] = !!value;
      for (const s of ordered()) pushPrivacy(s);
      break;
    case 'lockAfter': {
      const n = Number(value);
      if ([0, 1, 5, 15].includes(n)) cfg.lockAfter = n;
      break;
    }
  }
  saveConfig();
  pushState();
}

function runAction(action) {
  const i = action.indexOf(':');
  const what = i < 0 ? action : action.slice(0, i);
  const id = i < 0 ? '' : action.slice(i + 1);
  const s = svcs[id];
  if (!s || !s.view) return;
  if (what === 'reload') s.view.webContents.loadURL(serviceURL(s.acc));
  if (what === 'reset') {
    log(`account: sign out ${id}`);
    clearAccountData(s.acc).catch((e) => log(`account: clearing ${id}: ${e.message}`)).then(() => {
      if (s.removed || !s.view) return;
      s.unread = 0;
      pushUnread(s);
      s.view.webContents.loadURL(serviceURL(s.acc));
    });
  }
}

// ---- app lock ---------------------------------------------------------------------------------
// Same rules as applock.go (Windows): PBKDF2-HMAC-SHA256, 200,000 rounds, a
// random 16-byte salt; after 5 wrong PINs each try waits 30 s, doubling up to
// 5 minutes; "Forgot PIN?" signs out of every account and removes the PIN.

const PIN_RE = /^[0-9]{4,8}$/;
const lockKind = (k) => (k === 'password' ? 'password' : 'pin');
const lockName = () => (cfg.lockType === 'password' ? 'password' : 'PIN');
// Validates a new PIN or password; '' when it is fine.
function checkSecret(kind, v) {
  v = String(v || '');
  if (kind === 'password') return [...v].length >= 6 && [...v].length <= 128 ? '' : 'Use at least 6 characters.';
  return PIN_RE.test(v) ? '' : 'Use 4 to 8 digits.';
}

function hashPin(pin, saltHex) {
  try { return crypto.pbkdf2Sync(String(pin), Buffer.from(saltHex, 'hex'), 200000, 32, 'sha256').toString('hex'); } catch (_) { return ''; }
}

function lockNow() {
  if (!cfg.lockEnabled || appLocked) return;
  log('lock: locked');
  appLocked = true;
  // Nobody can see the pages behind the lock screen: no camera for them.
  // A call in its own window goes on (that window is not locked).
  releaseAllMedia('video', 'locked');
  layout();
  pushState();
  applyStrip();
  focusActive();
}

function unlockApp() {
  appLocked = false;
  awaySince = 0;
  log('lock: unlocked');
  layout();
  pushState();
  applyStrip();
  focusActive();
}

function checkAway() {
  if (!cfg.lockEnabled || appLocked || cfg.lockAfter <= 0 || !awaySince || inCall()) return;
  if (Date.now() - awaySince >= cfg.lockAfter * 60000) lockNow();
}

// A call in progress (a call window open, or a page playing sound) or a call
// window in front counts as using Twincxt: no automatic lock then.
function inCall() {
  return ordered().some(busy);
}

setInterval(() => {
  if (!win) return;
  const popupFocused = [...popups.keys()].some((p) => !p.isDestroyed() && p.isFocused());
  if (inCall() || popupFocused) { awaySince = 0; return; }
  if (!(win.isVisible() && win.isFocused() && !win.isMinimized())) {
    if (!awaySince) awaySince = Date.now();
    checkAway();
  }
}, 15000);

function waitText(ms) {
  let sec = Math.max(1, Math.round(ms / 1000));
  if (sec >= 60 && sec % 60 === 0) { const m = sec / 60; return `${m} ${m === 1 ? 'minute' : 'minutes'}`; }
  return `${sec} ${sec === 1 ? 'second' : 'seconds'}`;
}

// Returns '' when the PIN is right, otherwise the message to show.
function checkPin(pin) {
  const now = Date.now();
  if (cfg.lockUntil * 1000 > now) return `Too many tries. Try again in ${waitText(cfg.lockUntil * 1000 - now)}.`;
  const got = hashPin(pin, cfg.lockSalt);
  if (cfg.lockHash && got && got.length === cfg.lockHash.length &&
      crypto.timingSafeEqual(Buffer.from(got), Buffer.from(cfg.lockHash))) {
    cfg.lockFails = 0;
    cfg.lockUntil = 0;
    saveConfig();
    return '';
  }
  cfg.lockFails += 1;
  let msg = `Wrong ${lockName()}.`;
  if (cfg.lockFails >= 5) {
    const wait = Math.min(30000 * 2 ** (cfg.lockFails - 5), 300000);
    cfg.lockUntil = Math.floor((now + wait) / 1000);
    msg = `Wrong ${lockName()}. Try again in ${waitText(wait)}.`;
  } else if (5 - cfg.lockFails <= 2) {
    const left = 5 - cfg.lockFails;
    msg = `Wrong ${lockName()}. ${left} ${left === 1 ? 'try' : 'tries'} left before a pause.`;
  }
  saveConfig();
  return msg;
}

function setPin(pin) {
  cfg.lockSalt = crypto.randomBytes(16).toString('hex');
  cfg.lockHash = hashPin(pin, cfg.lockSalt);
  cfg.lockFails = 0;
  cfg.lockUntil = 0;
}

function clearLock() {
  Object.assign(cfg, { lockEnabled: false, lockType: 'pin', lockHash: '', lockSalt: '', lockFails: 0, lockUntil: 0 });
  saveConfig();
}

function onLockMessage(m) {
  const reply = (ok, error) => shellEval('twincxt.lockResult(' + JSON.stringify({ op: m.op, ok, error: error || '' }) + ')');
  switch (m.op) {
    case 'set':
      if (cfg.lockEnabled) return reply(false, 'App lock is already on.');
      { const bad = checkSecret(lockKind(m.kind), m.pin); if (bad) return reply(false, bad); }
      setPin(m.pin);
      cfg.lockType = lockKind(m.kind);
      cfg.lockEnabled = true;
      saveConfig();
      log('lock: turned on');
      reply(true);
      pushState();
      break;
    case 'change': {
      const err = checkPin(m.old || '');
      if (err) return reply(false, err);
      { const bad = checkSecret(lockKind(m.kind), m.pin); if (bad) return reply(false, bad); }
      setPin(m.pin);
      cfg.lockType = lockKind(m.kind);
      saveConfig();
      reply(true);
      pushState();
      break;
    }
    case 'disable': {
      const err = checkPin(m.old || '');
      if (err) return reply(false, err);
      clearLock();
      log('lock: turned off');
      reply(true);
      pushState();
      break;
    }
    case 'unlock': {
      if (!appLocked) return;
      const err = checkPin(m.pin || '');
      if (err) return reply(false, err);
      reply(true);
      unlockApp();
      break;
    }
    case 'now': lockNow(); break;
    case 'reset':
      if (!appLocked) return;
      log('lock: forgot PIN, signing out of every account');
      for (const s of ordered()) runAction('reset:' + s.id);
      clearLock();
      reply(true);
      unlockApp();
      break;
  }
}

// ---- notifications ----------------------------------------------------------------------------

function iconFor(type) {
  const p = path.join(UI, 'icons', type + '.png');
  return fs.existsSync(p) ? p : path.join(UI, 'icons', 'app.png');
}

function notifyMessage(s, title, body) {
  const a = s.acc;
  if (!a.notify) return;
  const focused = win && win.isVisible() && win.isFocused() && !win.isMinimized();
  if (focused && s.id === cfg.active && !settingsOpen) return; // already looking at it
  // "Show message text" off, or the app locked: say that, not what.
  if (!a.preview || appLocked) { title = accLabel(a); body = 'New message'; }
  if (Notification.isSupported()) {
    const n = new Notification({ title: title || accLabel(a), body, icon: iconFor(s.type), silent: true });
    n.on('click', () => { selectService(s.id, 'notification'); showWindow(); });
    n.show();
  }
}

function notifyPlain(title, body) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: path.join(UI, 'icons', 'app.png'), silent: true });
  n.on('click', () => { toggleSettings(true); showWindow(); });
  n.show();
}

// ---- autostart -----------------------------------------------------------------------------------

function autostartFile() { return path.join(os.homedir(), '.config', 'autostart', 'twincxt.desktop'); }

function setAutostart(on) {
  if (IS_MAC) {
    app.setLoginItemSettings({ openAtLogin: on });
    return;
  }
  const exe = process.env.APPIMAGE || process.execPath;
  try {
    if (on) {
      fs.mkdirSync(path.dirname(autostartFile()), { recursive: true });
      fs.writeFileSync(autostartFile(), [
        '[Desktop Entry]', 'Type=Application', 'Name=Twincxt',
        `Exec="${exe}" --autostart`, 'X-GNOME-Autostart-enabled=true', '',
      ].join('\n'));
    } else {
      fs.rmSync(autostartFile(), { force: true });
    }
  } catch (e) { log('autostart: ' + e.message); }
}

function autostartEnabled() {
  if (IS_MAC) return app.getLoginItemSettings().openAtLogin;
  return fs.existsSync(autostartFile());
}

// ---- menus and tray ---------------------------------------------------------------------------------

function buildMenu() {
  const zoomBy = (dir) => {
    const s = svcs[cfg.active];
    if (!s) return;
    const steps = [50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200];
    const i = Math.max(0, steps.indexOf(s.acc.zoom));
    setZoom(s.id, dir === 0 ? 100 : steps[Math.max(0, Math.min(steps.length - 1, i + dir))]);
    pushState();
  };
  if (!IS_MAC) {
    // Linux: no menu bar (the shell has every control); shortcuts are handled per page.
    Menu.setApplicationMenu(null);
    return;
  }
  // macOS: rebuilt when accounts change (accountsChanged), one item per account.
  const accountItems = cfg.accounts.map((a, i) => ({
    label: accLabel(a),
    ...(i < 9 ? { accelerator: `Cmd+${i + 1}` } : {}),
    click: () => selectService(a.id, 'menu'),
  }));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: 'Twincxt',
      submenu: [
        { label: 'About Twincxt', role: 'about' },
        { label: 'Check for Updates…', click: () => { toggleSettings(true); showWindow(); updater.check(true); } },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'Cmd+,', click: () => { toggleSettings(true); showWindow(); } },
        { type: 'separator' },
        { label: 'Hide Twincxt', role: 'hide' },
        { label: 'Hide Others', role: 'hideOthers' },
        { label: 'Show All', role: 'unhide' },
        { type: 'separator' },
        { label: 'Quit Twincxt', accelerator: 'Cmd+Q', click: () => { quitting = true; app.quit(); } },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { label: 'Undo', role: 'undo' },
        { label: 'Redo', role: 'redo' },
        { type: 'separator' },
        { label: 'Cut', role: 'cut' },
        { label: 'Copy', role: 'copy' },
        { label: 'Paste', role: 'paste' },
        { label: 'Paste and Match Style', role: 'pasteAndMatchStyle' },
        { label: 'Select All', role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        ...accountItems,
        ...(accountItems.length ? [{ type: 'separator' }] : []),
        { label: 'Next Account', accelerator: 'Ctrl+Tab', enabled: cfg.accounts.length > 1, click: () => selectStep(1, 'menu') },
        { label: 'Previous Account', accelerator: 'Ctrl+Shift+Tab', enabled: cfg.accounts.length > 1, click: () => selectStep(-1, 'menu') },
        { type: 'separator' },
        { label: 'Zoom In', accelerator: 'Cmd+=', click: () => zoomBy(1) },
        { label: 'Zoom Out', accelerator: 'Cmd+-', click: () => zoomBy(-1) },
        { label: 'Actual Size', accelerator: 'Cmd+0', click: () => zoomBy(0) },
        { type: 'separator' },
        { label: 'Reload', accelerator: 'Cmd+R', click: () => runAction('reload:' + cfg.active) },
        { label: 'Toggle Full Screen', role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { label: 'Minimize', role: 'minimize' },
        { label: 'Zoom', role: 'zoom' },
        { label: 'Close Window', accelerator: 'Cmd+W', click: () => win && win.close() },
        { type: 'separator' },
        { label: 'Bring All to Front', role: 'front' },
      ],
    },
    {
      label: 'Help',
      role: 'help',
      submenu: [
        { label: 'Release Notes', click: () => shell.openExternal('https://github.com/rashiiddsr/twincxt/releases') },
      ],
    },
  ]));
}

function buildTray() {
  if (IS_MAC) return; // macOS: the Dock icon (with its unread badge) is the way back.
  const img = nativeImage.createFromPath(path.join(UI, 'icons', 'app.png')).resize({ width: 24, height: 24 });
  tray = new Tray(img);
  tray.setToolTip('Twincxt');
  const label = (name, n) => (n > 0 ? `${name}  (${n})` : name);
  refreshTray = () => {
    if (!tray) return;
    const accounts = ordered().map((s) => ({
      label: label(accLabel(s.acc), s.unread),
      click: () => { selectService(s.id, 'tray'); showWindow(); },
    }));
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Twincxt', click: showWindow },
      { type: 'separator' },
      ...accounts,
      ...(accounts.length ? [{ type: 'separator' }] : []),
      ...(cfg.lockEnabled && !appLocked ? [{ label: 'Lock', click: lockNow }] : []),
      { label: 'Settings', click: () => { toggleSettings(true); showWindow(); } },
      { label: 'Quit', click: () => { quitting = true; app.quit(); } },
    ]));
  };
  refreshTray();
  updateBadge();
  setInterval(refreshTray, 5000);
  tray.on('click', () => (win && win.isVisible() && win.isFocused() ? hideToTray() : showWindow()));
}

// ---- downloads, permissions and storage -------------------------------------------------------------

// Where downloads go: the chosen folder if it still exists, else Downloads.
function downloadDir() {
  try { if (cfg.downloadDir && fs.statSync(cfg.downloadDir).isDirectory()) return cfg.downloadDir; } catch (_) { /* gone */ }
  return app.getPath('downloads');
}

async function chooseDownloadDir() {
  const r = await dialog.showOpenDialog(win, {
    title: 'Save downloads to', defaultPath: downloadDir(), buttonLabel: 'Choose',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return;
  cfg.downloadDir = path.resolve(r.filePaths[0]) === path.resolve(app.getPath('downloads')) ? '' : r.filePaths[0];
  saveConfig();
  pushState();
}

// Once per partition (the shared one and each account's own, also those added
// while Twincxt runs): user agent, permissions, downloads.
function setupSession(partition) {
  if (sessionsReady.has(partition)) return;
  sessionsReady.add(partition);
  const ses = session.fromPartition(partition);
  ses.setUserAgent(USER_AGENT);
  ses.setPermissionRequestHandler(async (wc, permission, callback, details) => {
    const url = details.requestingUrl || (wc && wc.getURL()) || '';
    if (!trusted(url) || permission === 'notifications') return callback(false); // notifications go through Twincxt
    if (IS_MAC && permission === 'media') {
      const types = details.mediaTypes || [];
      if (types.includes('video') && !(await systemPreferences.askForMediaAccess('camera'))) return callback(false);
      if (types.includes('audio') && !(await systemPreferences.askForMediaAccess('microphone'))) return callback(false);
    }
    callback(true);
  });
  ses.setPermissionCheckHandler((_wc, permission, origin) => permission !== 'notifications' && trusted(origin || ''));

  ses.on('will-download', (_e, item, wc) => {
    const v = wc && views.get(wc.id);
    const s = v ? svcs[v.svc] : null;
    const dir = downloadDir();
    const ext = path.extname(item.getFilename());
    const base = path.basename(item.getFilename(), ext) || 'download';
    let target = path.join(dir, base + ext);
    if (cfg.downloadAsk) {
      // No save path: Electron shows the Save dialog, starting here.
      item.setSaveDialogOptions({ title: 'Save ' + item.getFilename(), defaultPath: target });
    } else {
      for (let i = 1; fs.existsSync(target); i++) target = path.join(dir, `${base} (${i})${ext}`);
      item.setSavePath(target);
    }
    const title = s ? accLabel(s.acc) : 'Twincxt';
    const icon = s ? iconFor(s.type) : path.join(UI, 'icons', 'app.png');
    item.once('done', (_ev, state) => {
      if (state !== 'completed' || !Notification.isSupported()) return;
      target = item.getSavePath() || target;
      const n = new Notification({ title, body: 'Download complete: ' + path.basename(target), icon, silent: true });
      n.on('click', () => shell.showItemInFolder(target));
      n.show();
    });
  });
}

// Electron keeps 'persist:<name>' in userData/Partitions/<name>, so an
// account's own storage is Partitions/twincxt-<id>. Removing an account only
// empties it (a session can't be closed while Twincxt runs); the folder goes
// here, at the next start, before any session is opened. Only folders of that
// exact form are touched; the shared "twincxt" folder never.
function cleanPartitions() {
  const dir = path.join(app.getPath('userData'), 'Partitions');
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return; } // none yet
  const keep = new Set(cfg.accounts.map((a) => a.id));
  for (const name of names) {
    const m = /^twincxt-([a-z0-9]{1,16})$/.exec(name);
    if (!m || keep.has(m[1])) continue;
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      log(`storage: removed ${name} (account no longer there)`);
    } catch (e) { log(`storage: removing ${name}: ${e.message}`); }
  }
}

// ---- start -----------------------------------------------------------------------------------------

app.on('second-instance', () => showWindow());
app.on('activate', () => showWindow()); // Dock icon clicked (macOS)
app.on('before-quit', () => {
  quitting = true;
  saveBounds();
  // Write cookies and site data to disk before exiting, so logins are kept.
  for (const p of sessionsReady) session.fromPartition(p).flushStorageData();
});
app.on('window-all-closed', () => { if (!IS_MAC) app.quit(); });

app.whenReady().then(() => {
  nativeTheme.themeSource = cfg.theme;
  cfg.autostart = autostartEnabled();
  cleanPartitions();
  log(`accounts: ${cfg.accounts.map((a) => `${a.id}=${a.type}${a.profile ? ' (own storage)' : ''}`).join(', ') || 'none'}`);
  // Sessions are set up in createService, one per partition in use.
  buildMenu();
  createWindow();
  buildTray();
  nativeTheme.on('updated', () => { if (win) shellView.setBackgroundColor(isDark() ? '#1A1A1A' : '#EBEBEB'); });

  updater = new Updater({
    getConfig: () => cfg,
    saveConfig,
    onState: (st) => shellEval('twincxt.update(' + JSON.stringify(st) + ')'),
    onRequired: lockForUpdate,
    notify: notifyPlain,
    quit: () => { quitting = true; app.quit(); },
    log,
  });
  updater.start();

  // Test hook: TWINCXT_TEST_POPUP=1 opens a call-like window from a "Move to
  // new window" button in the first WhatsApp account, then closes it the way
  // the window's ✕ would.
  if (process.env.TWINCXT_TEST_POPUP) {
    const s = ordered().find((x) => x.type === 'wa' && x.view);
    if (!s) log('test: no WhatsApp account for the popup test');
    else {
      const wc = s.view.webContents;
      wc.once('did-finish-load', () => setTimeout(() => {
        wc.executeJavaScript(`(function(){
          var auto=window.open('','auto','width=400,height=300'); console.log('auto popup', !!auto);
          var b=document.createElement('button');b.setAttribute('aria-label','Move to new window');
          b.onclick=function(){var w=window.open('','twincxt-test','width=520,height=360');
            w.document.title='Popup click';w.document.body.innerHTML='<h1>POPUP OK</h1>';window.__tw=w;};
          var m=document.createElement('button');m.textContent='Move here';
          m.onclick=function(){window.__tw&&window.__tw.close();};
          document.body.append(b,m);b.click();
        })()`, true);
        setTimeout(() => {
          log(`test: popups open = ${popups.size} (account ${s.id})`);
          for (const child of popups.keys()) child.close();
          setTimeout(() => log('test: popups after close = ' + popups.size), 1500);
        }, 3000);
      }, 3000));
    }
  }

  // Test hook for CI: TWINCXT_SELFTEST=1 checks the PIN hash against a known value.
  if (process.env.TWINCXT_SELFTEST) {
    const h = hashPin('1234', '00112233445566778899aabbccddeeff');
    log('selftest: pbkdf2 ' + (h === '98cd56f19733a361768b76706415776c6f3e161aef907b7e88c5ea3fe5639ab7' ? 'ok' : 'FAILED ' + h));
  }

  // Test hook for CI: TWINCXT_SMOKE=<seconds> quits after that long.
  if (process.env.TWINCXT_SMOKE) setTimeout(() => { quitting = true; app.quit(); }, Number(process.env.TWINCXT_SMOKE) * 1000);
});
