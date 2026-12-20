#!/usr/bin/env node
/*
 * Playwright browser tests for the Playlist Suggestions plugin.
 *
 * Drives the REAL plugin code + REAL core page shell served by
 * plugins/playlist_suggestions/dev/harness.py using the Edge/Chromium already
 * installed on the machine (playwright-core only, no browser download).
 *
 * Standalone repository layout:
 *   - REPO_ROOT is this plugin repository; plugin source, harness, artifacts and the
 *     default `.qa-tools/` tooling folder all live under it.
 *   - Core modules/templates/static come from the companion AudioMuse-AI checkout at
 *     AUDIOMUSE_CORE (default: sibling checkout ../AudioMuse-AI next to this repo).
 *     The runner passes that root to the harness as AUDIOMUSE_CORE.
 *
 * Usage:
 *   node test/ui/run_ui_tests.js                  # spawn harness, run everything
 *   node test/ui/run_ui_tests.js --filter=add     # run tests whose name contains "add"
 *   node test/ui/run_ui_tests.js --headed         # watch it in a real window
 *   node test/ui/run_ui_tests.js --url=http://127.0.0.1:5177   # use a running harness
 *
 * Environment overrides:
 *   AUDIOMUSE_CORE (core checkout root; default ../AudioMuse-AI),
 *   PSI_EDGE_PATH, QA_PYTHON, PSI_HARNESS_PORT, PSI_ARTIFACTS_DIR,
 *   PLAYWRIGHT_CORE_PATH, PSI_HARNESS_URL
 */
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HARNESS_PATH = path.join(REPO_ROOT, 'plugins', 'playlist_suggestions', 'dev', 'harness.py');
const ARTIFACTS = process.env.PSI_ARTIFACTS_DIR || path.join(REPO_ROOT, 'plugins', 'playlist_suggestions', 'dev', 'artifacts');
const EDGE_PATH = process.env.PSI_EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const CORE_ENV_VAR = 'AUDIOMUSE_CORE';
const CORE_ROOT = path.resolve(process.env.AUDIOMUSE_CORE || path.join(REPO_ROOT, '..', 'AudioMuse-AI'));
const PLUGIN_PATH = '/plugins/playlist_suggestions/';

// Production files this browser run exercises, fingerprinted into the report so
// the committed report can be tied to the exact on-disk plugin and stock core.
const PLUGIN_PRODUCTION_FILES = [
  'plugins/playlist_suggestions/__init__.py',
  'plugins/playlist_suggestions/service.py',
  'plugins/playlist_suggestions/recommender.py',
  'plugins/playlist_suggestions/static/playlist_suggestions.js',
  'plugins/playlist_suggestions/static/playlist_suggestions.css',
  'plugins/playlist_suggestions/templates/playlist_suggestions.html',
];
const CORE_CONTRACT_FILES = [
  'config.py',
  'plugin/api.py',
  'templates/includes/layout.html',
  'templates/plugin_page.html',
  'static/server_selector.js',
  'tasks/mediaserver/navidrome.py',
  'tasks/mediaserver/jellyfin.py',
  'tasks/mediaserver/emby.py',
  'tasks/mediaserver/plex.py',
];

function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch (error) {
    return null;
  }
}

function productionFingerprint() {
  const plugin = {};
  for (const rel of PLUGIN_PRODUCTION_FILES) plugin[rel] = sha256File(path.join(REPO_ROOT, rel));
  const core = {};
  for (const rel of CORE_CONTRACT_FILES) core[rel] = sha256File(path.join(CORE_ROOT, rel));
  let coreVersion = null;
  try {
    const match = fs.readFileSync(path.join(CORE_ROOT, 'config.py'), 'utf8').match(/^APP_VERSION\s*=\s*["']([^"']+)["']/m);
    if (match) coreVersion = match[1];
  } catch (error) { /* leave null */ }
  return { coreVersion, pluginSha256: plugin, coreSha256: core };
}

const argv = process.argv.slice(2);
function opt(name, fallback) {
  const prefix = `--${name}=`;
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}
const FILTER = (opt('filter', '') || process.env.PSI_TEST_FILTER || '').toLowerCase();
const HEADED = argv.includes('--headed');
const RUN_URL = opt('url', process.env.PSI_HARNESS_URL || '');

const PW_PATH = process.env.PLAYWRIGHT_CORE_PATH || path.join(REPO_ROOT, '.qa-tools', 'node', 'node_modules', 'playwright-core');
const { chromium } = require(PW_PATH);

// ---------------------------------------------------------------------------
// Harness process + HTTP control
// ---------------------------------------------------------------------------

let HARNESS = RUN_URL || '';
let HARNESS_PORT = Number(process.env.PSI_HARNESS_PORT || 5199);
let harnessProc = null;
const harnessLog = [];
const savedShots = [];

function resolvePython() {
  const candidates = [
    process.env.QA_PYTHON,
    path.join(REPO_ROOT, '.qa-tools', 'venv', 'Scripts', 'python.exe'),
    path.join(os.tmpdir(), 'core-api-venv', 'Scripts', 'python.exe'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'python';
}

function checkCoreRoot() {
  const required = ['config.py', 'plugin/api.py', 'tasks', 'templates/plugin_page.html', 'static/style.css'];
  const missing = required.filter((rel) => !fs.existsSync(path.join(CORE_ROOT, rel)));
  if (missing.length) {
    throw new Error(
      `AudioMuse-AI core checkout not found or incomplete at ${CORE_ROOT}: missing ${missing.join(', ')}.\n` +
      `The harness loads the real core modules/templates/static from a companion AudioMuse-AI checkout; ` +
      `set ${CORE_ENV_VAR} to the core checkout root (the folder containing config.py, plugin/api.py, ` +
      `tasks/, templates/ and static/), or place it next to this repo at ${path.join(REPO_ROOT, '..', 'AudioMuse-AI')}.`
    );
  }
  return CORE_ROOT;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function health(timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${HARNESS}/__harness/health`, { signal: controller.signal });
    return res.ok ? await res.json() : null;
  } catch (error) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function startHarness() {
  HARNESS = `http://127.0.0.1:${HARNESS_PORT}`;
  checkCoreRoot();
  const python = resolvePython();
  if (!fs.existsSync(HARNESS_PATH)) throw new Error(`harness not found at ${HARNESS_PATH}`);
  const child = spawn(python, ['-u', HARNESS_PATH, '--port', String(HARNESS_PORT)], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONUNBUFFERED: '1', [CORE_ENV_VAR]: CORE_ROOT },
  });
  harnessProc = child;
  const collect = (chunk) => {
    const text = chunk.toString();
    harnessLog.push(text);
    if (harnessLog.length > 200) harnessLog.shift();
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  child.on('exit', (code) => {
    if (code !== 0 && code !== null) harnessLog.push(`\n[harness exited with code ${code}]\n`);
  });
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const info = await health();
    if (info && info.ok) return info;
    if (child.exitCode !== null) break;
    await sleep(400);
  }
  throw new Error(`harness did not become healthy at ${HARNESS}\n--- harness output ---\n${harnessLog.join('')}`);
}

function stopHarness() {
  if (harnessProc && harnessProc.exitCode === null) {
    try { harnessProc.kill(); } catch (error) { /* ignore */ }
  }
}

async function hReset(scenario = 'normal') {
  const res = await fetch(`${HARNESS}/__harness/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scenario }),
  });
  assert.equal(res.status, 200, `harness reset failed for scenario ${scenario}`);
  return res.json();
}

async function hScenario(name) {
  const res = await fetch(`${HARNESS}/__harness/scenario`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  assert.equal(res.status, 200, `harness scenario switch failed for ${name}`);
  return res.json();
}

async function hState() {
  const res = await fetch(`${HARNESS}/__harness/state`);
  assert.equal(res.status, 200, 'harness state failed');
  return res.json();
}

function reqs(state, method, includes) {
  return state.requests.filter((r) => r.method === method && r.path.includes(includes));
}

// ---------------------------------------------------------------------------
// Browser helpers
// ---------------------------------------------------------------------------

let browser = null;
const activeContexts = [];
const results = [];

async function openPage(contextOptions = {}) {
  const { initScript, ...options } = contextOptions;
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    colorScheme: 'light',
    locale: 'en-US',
    ...options,
  });
  if (initScript) {
    await context.addInitScript(initScript);
  }
  const page = await context.newPage();
  const diag = { consoleErrors: [], pageErrors: [], failed: [], http: [] };
  page.on('console', (message) => {
    if (message.type() === 'error') diag.consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => diag.pageErrors.push(String((error && error.message) || error)));
  page.on('requestfailed', (request) => {
    const failure = request.failure();
    diag.failed.push({ method: request.method(), url: request.url(), error: failure ? failure.errorText : 'unknown' });
  });
  page.on('response', (response) => {
    if (response.status() >= 400) {
      diag.http.push({ method: response.request().method(), url: response.url(), status: response.status() });
    }
  });
  activeContexts.push(context);
  return { context, page, diag };
}

function assertClean(diag, { http = [], failed = [], console: consoleAllow = [] } = {}) {
  const badHttp = diag.http.filter((entry) => !http.some((allow) => (
    entry.status === allow.status && entry.url.includes(allow.pathIncludes || '')
  )));
  assert.deepEqual(badHttp, [], 'unexpected HTTP error responses: ' + JSON.stringify(badHttp));
  const badFailed = diag.failed.filter((entry) => !failed.some((allow) => (
    entry.url.includes(allow.pathIncludes || '')
    && (!allow.errorIncludes || entry.error.includes(allow.errorIncludes))
  )));
  assert.deepEqual(badFailed, [], 'unexpected failed requests: ' + JSON.stringify(badFailed));
  const badConsole = diag.consoleErrors.filter((text) => !consoleAllow.some((pattern) => pattern.test(text)));
  assert.deepEqual(badConsole, [], 'unexpected console errors: ' + JSON.stringify(badConsole));
  assert.deepEqual(diag.pageErrors, [], 'uncaught page errors: ' + JSON.stringify(diag.pageErrors));
}

async function waitReady(page) {
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    return !!app && app.dataset.psiReady === 'true';
  }, null, { timeout: 20000 });
}

async function gotoPlugin(page) {
  await page.goto(`${HARNESS}${PLUGIN_PATH}`, { waitUntil: 'domcontentloaded' });
  await waitReady(page);
}

async function waitOptions(page, count) {
  await page.waitForFunction((n) => document.querySelectorAll('#psi-playlist-select option').length === n, count, { timeout: 20000 });
}

async function waitQueue(page, state, timeout = 20000) {
  await page.waitForFunction((wanted) => document.querySelector('#psi-app').dataset.queueState === wanted, state, { timeout });
}

async function waitRows(page, count, timeout = 20000) {
  await page.waitForFunction((n) => document.querySelectorAll('.psi-row').length === n, count, { timeout });
}

async function waitPlay(page, state, timeout = 20000) {
  await page.waitForFunction((wanted) => document.querySelector('#psi-app').dataset.playState === wanted, state, { timeout });
}

async function waitRowAdd(page, itemId, state, timeout = 15000) {
  await page.waitForFunction(({ id, wanted }) => {
    const li = document.querySelector(`.psi-row[data-item-id="${id}"]`);
    return !!li && li.dataset.addState === wanted;
  }, { id: itemId, wanted: state }, { timeout });
}

async function shot(page, name, { fullPage = false } = {}) {
  const target = path.join(ARTIFACTS, name);
  await page.screenshot({ path: target, fullPage, animations: 'disabled' });
  savedShots.push(name);
  return target;
}

async function selectPlaylist(page, playlistId) {
  await page.selectOption('#psi-playlist-select', playlistId);
}

function rowSelector(itemId) {
  return `.psi-row[data-item-id="${itemId}"]`;
}

async function playRow(page, itemId) {
  await page.click(`${rowSelector(itemId)} .psi-row-main`);
}

async function addRow(page, itemId) {
  await page.click(`${rowSelector(itemId)} .psi-add`);
}

// Shared flow for the `providers` scenario: open the plugin on one of the
// non-Navidrome provider servers via ?server=, confirm the server and its only
// playlist are listed/selected, then press + on the first suggestion and check
// that the append reached that provider's own fake backend and mutated only
// that provider's in-memory playlist.
async function runProviderFlow({
  serverId, serverName, playlistId, playlistName, itemId, itemTitle, backend, screenshot,
}) {
  await hReset('providers');
  const { page, diag } = await openPage();
  await page.goto(`${HARNESS}${PLUGIN_PATH}?server=${encodeURIComponent(serverId)}`, { waitUntil: 'domcontentloaded' });
  await waitReady(page);
  await waitQueue(page, 'ready');
  await waitRows(page, 5);
  await waitOptions(page, 2);
  await page.waitForTimeout(250);

  const shell = await page.evaluate(() => ({
    pillHidden: document.querySelector('#psi-server-pill').hidden,
    pillName: document.querySelector('#psi-server-name').textContent.trim(),
    options: Array.from(document.querySelector('#psi-playlist-select').options).map((o) => ({ value: o.value, text: o.textContent })),
  }));
  assert.equal(shell.pillHidden, false, `${serverName} pill should be visible`);
  assert.equal(shell.pillName, serverName);
  assert.deepEqual(shell.options, [
    { value: '', text: 'Choose a playlist...' },
    { value: playlistId, text: playlistName },
  ]);

  const initial = await snapshotApp(page);
  assert.equal(initial.serverId, serverId, 'the ?server= choice selects the provider server');
  assert.equal(initial.queueState, 'ready');
  assert.equal(initial.selected, playlistId, 'the only playlist on this server auto-selects');
  assert.equal(initial.playlistId, playlistId);
  assert.equal(initial.summaryHidden, false);
  assert.equal(initial.summaryName, playlistName);
  assert.equal(initial.statTracks, '6', 'the provider playlist starts with 6 analyzed seeds');
  assert.equal(initial.statAnalyzed, '6');
  assert.equal(initial.rowCount, 5, 'all 5 provider candidates are suggested');
  assert.equal(initial.rowIds[0], itemId, 'the closest-fitting provider candidate ranks first');
  const firstRow = await rowInfo(page, itemId);
  assert.equal(firstRow.title, itemTitle);
  assert.equal(firstRow.addState, 'idle');
  assert.equal(firstRow.addDisabled, false);

  let state = await hState();
  assert.deepEqual(reqs(state, 'GET', '/api/playlists')[0].query, { server: serverId });
  assert.deepEqual(reqs(state, 'GET', '/api/suggestions')[0].query, { playlist: playlistId, limit: '12', server: serverId });
  assert.deepEqual(state.appends, [], 'listing and suggesting must not append');
  assert.deepEqual(state.backend_calls, [], 'no provider append backend is called before +');

  await addRow(page, itemId);
  await waitRowAdd(page, itemId, 'added');
  await page.waitForTimeout(400);

  const added = await snapshotApp(page);
  assert.equal(added.playState, 'idle', 'adding must not start playback');
  assert.equal(added.playerHidden, true);
  assert.equal(added.statTracks, '7', 'the track count increments after the provider append');
  assert.equal(added.statAnalyzed, '6', 'the analyzed count does not change until refresh');
  const addedRow = await rowInfo(page, itemId);
  assert.equal(addedRow.addState, 'added');
  assert.ok(addedRow.className.includes('is-added'));
  assert.equal(addedRow.addDisabled, true);
  assert.equal(addedRow.flagHidden, false);
  assert.equal(addedRow.flagText, 'Added');
  const successToast = added.toasts.find((t) => t.kind === 'success');
  assert.ok(successToast, 'success toast expected');
  assert.ok(successToast.text.includes(`Added “${itemTitle}” to “${playlistName}”`), `toast: ${successToast.text}`);
  await shot(page, screenshot);

  state = await hState();
  const adds = reqs(state, 'POST', '/api/add');
  assert.equal(adds.length, 1);
  assert.deepEqual(adds[0].json, { playlist_id: playlistId, item_id: itemId, server: serverId });
  assert.deepEqual(state.appends, [{ server: serverId, playlist_id: playlistId, item_ids: [itemId] }]);
  assert.deepEqual(state.backend_calls, [{ backend, playlist_id: playlistId, item_ids: [itemId] }], `append should be routed through the ${backend} backend stub`);
  const tracks = state.playlists[serverId].find((p) => p.id === playlistId).track_ids;
  assert.equal(tracks.length, 7, `${serverId} playlist should be mutated in memory`);
  assert.ok(tracks.includes(itemId), `${serverId} playlist should contain the appended provider song id`);
  assert.equal(reqs(state, 'POST', '/api/demo').length, 0, '+ must not trigger a demo lookup');
  assert.equal(reqs(state, 'GET', '/api/recording_search/play/').length, 0, '+ must not request audio');
  const untouched = {
    'pl-focus': ['srv-home', 42],
    'pl-jellyfin': ['srv-jellyfin', 6],
    'pl-emby': ['srv-emby', 6],
    'pl-plex': ['srv-plex', 6],
  };
  for (const [otherPlaylistId, [otherServerId, count]] of Object.entries(untouched)) {
    if (otherPlaylistId === playlistId) continue;
    const other = state.playlists[otherServerId].find((p) => p.id === otherPlaylistId);
    assert.equal(other.track_ids.length, count, `${otherPlaylistId} on ${otherServerId} must stay untouched`);
  }
  assertClean(diag);
}

async function snapshotApp(page) {
  return page.evaluate(() => {
    const q = (selector) => document.querySelector(selector);
    const app = q('#psi-app');
    const audio = q('#psi-audio');
    const player = q('#psi-player');
    return {
      title: document.title,
      queueState: app.dataset.queueState,
      queueReason: app.dataset.queueReason,
      playlistId: app.dataset.playlistId,
      serverId: app.dataset.serverId,
      playState: app.dataset.playState,
      selected: q('#psi-playlist-select').value,
      summaryHidden: q('#psi-summary').hidden,
      idleHidden: q('#psi-idle').hidden,
      summaryName: q('#psi-summary-name').textContent.trim(),
      statTracks: q('#psi-stat-tracks').textContent.trim(),
      statAnalyzed: q('#psi-stat-analyzed').textContent.trim(),
      queuePanelHidden: q('#psi-queue-panel').hidden,
      skeletonHidden: q('#psi-skeleton').hidden,
      queueErrorHidden: q('#psi-queue-error').hidden,
      queueErrorText: q('#psi-queue-error-text').textContent.trim(),
      queueEmptyHidden: q('#psi-queue-empty').hidden,
      emptyTitle: q('#psi-empty-title').textContent.trim(),
      emptyText: q('#psi-empty-text').textContent.trim(),
      emptyDetail: q('#psi-empty-detail').textContent.trim(),
      listHidden: q('#psi-suggestions-list').hidden,
      rowCount: document.querySelectorAll('.psi-row').length,
      rowIds: Array.from(document.querySelectorAll('.psi-row')).map((li) => li.dataset.itemId),
      queueCount: q('#psi-queue-count').textContent.trim(),
      queueCountHidden: q('#psi-queue-count').hidden,
      footHidden: q('#psi-queue-foot').hidden,
      footNote: q('#psi-queue-foot-note').textContent.trim(),
      showMoreHidden: q('#psi-show-more').hidden,
      showMoreDisabled: q('#psi-show-more').disabled,
      refreshSuggestionsDisabled: q('#psi-refresh-suggestions').disabled,
      refreshSuggestionsBusy: q('#psi-refresh-suggestions').getAttribute('aria-busy'),
      refreshPlaylistsDisabled: q('#psi-refresh-playlists').disabled,
      refreshPlaylistsBusy: q('#psi-refresh-playlists').getAttribute('aria-busy'),
      playerHidden: player.hidden,
      playerPhase: player.dataset.phase,
      playerKind: player.dataset.kind,
      playerKindText: q('#psi-player-kind').textContent.trim(),
      playerTitle: q('#psi-player-title').textContent.trim(),
      playerArtist: q('#psi-player-artist').textContent.trim(),
      playerToggleDisabled: q('#psi-player-toggle').disabled,
      playerToggleLabel: q('#psi-player-toggle').getAttribute('aria-label'),
      playerStopLabel: q('#psi-player-stop').getAttribute('aria-label'),
      elapsed: q('#psi-player-elapsed').textContent.trim(),
      total: q('#psi-player-total').textContent.trim(),
      progressNow: q('#psi-player-progress').getAttribute('aria-valuenow'),
      audioSrc: audio.getAttribute('src') || '',
      audioPaused: audio.paused,
      audioCurrentTime: audio.currentTime,
      audioEnded: audio.ended,
      playerActiveClass: app.classList.contains('psi-player-active'),
      srStatus: q('#psi-sr-status').textContent.trim(),
      toasts: Array.from(document.querySelectorAll('#psi-toast-region .psi-toast')).map((node) => ({
        kind: node.dataset.kind,
        text: node.querySelector('.psi-toast-text').textContent.trim(),
      })),
    };
  });
}

async function rowInfo(page, itemId) {
  return page.evaluate((id) => {
    const li = document.querySelector(`.psi-row[data-item-id="${id}"]`);
    if (!li) return null;
    const add = li.querySelector('.psi-add');
    const main = li.querySelector('.psi-row-main');
    const content = ['.psi-row-title', '.psi-row-artist', '.psi-row-album'].map((sel) => li.querySelector(sel));
    return {
      itemId: li.dataset.itemId,
      rank: li.querySelector('.psi-rank').textContent,
      rankData: li.dataset.rank,
      playState: li.dataset.playState,
      addState: li.dataset.addState,
      className: li.className,
      title: li.querySelector('.psi-row-title').textContent,
      artist: li.querySelector('.psi-row-artist').textContent,
      album: li.querySelector('.psi-row-album').textContent,
      albumHidden: li.querySelector('.psi-row-album').hidden,
      chips: Array.from(li.querySelectorAll('.psi-row-chips .psi-chip')).map((chip) => chip.textContent.trim()),
      fitNum: li.querySelector('.psi-fit-num').textContent,
      fitTier: li.querySelector('.psi-fit').dataset.fitTier,
      fitTooltip: li.querySelector('.psi-fit').title,
      mainAriaLabel: main.getAttribute('aria-label'),
      addAriaLabel: add.getAttribute('aria-label'),
      addDisabled: add.disabled,
      addBusy: add.getAttribute('aria-busy'),
      addTitle: add.title,
      flagHidden: li.querySelector('.psi-added-flag').hidden,
      flagText: li.querySelector('.psi-added-flag').textContent.trim(),
      mainTag: main.tagName,
      addTag: add.tagName,
      addNestedInMain: main.contains(add) || add.closest('.psi-row-main') !== null,
      injectedNodesInText: content.reduce((sum, node) => sum + node.querySelectorAll('img,script,svg,b,i').length, 0),
    };
  }, itemId);
}

async function geometry(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const rows = Array.from(document.querySelectorAll('.psi-row')).map((li) => {
      const main = li.querySelector('.psi-row-main').getBoundingClientRect();
      const add = li.querySelector('.psi-add').getBoundingClientRect();
      const title = li.querySelector('.psi-row-title');
      const titleBox = title.getBoundingClientRect();
      return {
        id: li.dataset.itemId,
        rowLeft: li.getBoundingClientRect().left,
        rowRight: li.getBoundingClientRect().right,
        mainLeft: main.left,
        mainRight: main.right,
        addLeft: add.left,
        addRight: add.right,
        addTop: add.top,
        addWidth: add.width,
        addHeight: add.height,
        titleClientWidth: title.clientWidth,
        titleScrollWidth: title.scrollWidth,
        titleHeight: titleBox.height,
        titleRight: titleBox.right,
      };
    });
    return {
      innerWidth: vw,
      innerHeight: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      bodyScrollWidth: document.body.scrollWidth,
      rows,
    };
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test('01 shell: real core layout + plugin page loads with no console errors', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await page.waitForTimeout(250);
  const info = await page.evaluate(() => {
    const q = (selector) => document.querySelector(selector);
    const style = (selector) => getComputedStyle(q(selector));
    const sheets = Array.from(document.styleSheets).map((sheet) => sheet.href || '');
    return {
      title: document.title,
      h1s: Array.from(document.querySelectorAll('h1')).map((node) => node.textContent.replace(/\s+/g, ' ').trim()),
      appReady: q('#psi-app').dataset.psiReady,
      pluginCssLoaded: sheets.some((href) => href.includes('/plugins/playlist_suggestions/assets/playlist_suggestions.css')),
      coreCssLoaded: sheets.some((href) => href.includes('/static/style.css')),
      menuCssLoaded: sheets.some((href) => href.includes('/static/menu.css')),
      heroGradient: style('.psi-hero').backgroundImage,
      heroRadius: style('.psi-hero').borderRadius,
      activeNav: Array.from(document.querySelectorAll('.sidebar-nav a.active')).map((a) => ({ text: a.textContent.trim(), href: a.getAttribute('href') })),
      pluginsSubmenu: Array.from(document.querySelectorAll('#plugins-submenu a')).map((a) => ({ text: a.textContent.trim(), href: a.getAttribute('href'), cls: a.className })),
      pluginsSubmenuVisible: (() => { const a = q('#plugins-submenu a'); return !!(a && a.offsetParent !== null); })(),
      htmlClass: document.documentElement.className,
      appServerId: q('#psi-app').dataset.serverId,
      serverPillHidden: q('#psi-server-pill').hidden,
      serverPillName: q('#psi-server-name').textContent.trim(),
      selectOptions: Array.from(q('#psi-playlist-select').options).map((o) => ({ value: o.value, text: o.textContent })),
      queueState: q('#psi-app').dataset.queueState,
      idleVisible: !q('#psi-idle').hidden,
      summaryHidden: q('#psi-summary').hidden,
      queuePanelHidden: q('#psi-queue-panel').hidden,
      rows: document.querySelectorAll('.psi-row').length,
      overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    };
  });
  assert.equal(info.title, 'Playlist Suggestions - AudioMuse-AI');
  assert.deepEqual(info.h1s, ['Playlist Suggestions'], 'exactly one hero h1 on the page');
  assert.equal(info.appReady, 'true');
  assert.equal(info.pluginCssLoaded, true, 'real plugin CSS must be loaded');
  assert.equal(info.coreCssLoaded, true, 'real core style.css must be loaded');
  assert.equal(info.menuCssLoaded, true, 'real core menu.css must be loaded');
  assert.ok(info.heroGradient.includes('gradient'), `hero should paint the plugin gradient, got ${info.heroGradient}`);
  assert.ok(parseFloat(info.heroRadius) > 8, 'hero should be a rounded panel');
  assert.deepEqual(info.activeNav.map((a) => a.text), ['Playlist Suggestions']);
  assert.equal(info.activeNav[0].href, '/plugins/playlist_suggestions/');
  assert.ok(info.pluginsSubmenu.some((a) => a.text === 'Playlist Suggestions' && a.cls === 'active'));
  assert.ok(info.pluginsSubmenu.some((a) => a.text === 'Manage Plugins'));
  assert.equal(info.pluginsSubmenuVisible, true, 'Plugins submenu should be expanded on the plugin page');
  assert.equal(info.htmlClass.includes('dark-mode'), false);
  // The plugin page is rendered by the stock core shell under the plugin's
  // `active='plugins'` key. Any core-owned sidebar picker / catalogue scope
  // chrome is intentionally NOT asserted here: the plugin's own server
  // contract is the localStorage/`?server=` choice reflected in #psi-app and
  // the plugin's own server pill, and it must work on stock cores with or
  // without that chrome.
  assert.equal(info.appServerId, 'srv-home', 'default Navidrome server is active');
  assert.equal(info.serverPillHidden, false);
  assert.equal(info.serverPillName, 'Living Room');
  assert.deepEqual(info.selectOptions, [
    { value: '', text: 'Choose a playlist...' },
    { value: 'pl-focus', text: 'Deep Focus Flow' },
    { value: 'pl-full', text: 'Everything Already In Here' },
    { value: 'pl-empty', text: 'Sunday Morning Coffee' },
    { value: 'pl-unanalysed', text: 'Unanalysed Roadtrip' },
  ]);
  assert.equal(info.queueState, 'idle');
  assert.equal(info.idleVisible, true);
  assert.equal(info.summaryHidden, true);
  assert.equal(info.queuePanelHidden, true);
  assert.equal(info.rows, 0);
  assert.equal(info.overflow, 0, 'no horizontal overflow at 1440px');
  await shot(page, 'desktop-light-01-idle.png');
  assertClean(diag);
});

test('02 rain check: theme toggle + sidebar open work through the real core menu.js', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  const before = await page.evaluate(() => ({
    dark: document.documentElement.classList.contains('dark-mode'),
    sidebarOpen: document.documentElement.classList.contains('sidebar-open'),
  }));
  assert.equal(before.dark, false);
  await page.click('.menu-toggle');
  await page.waitForFunction(() => document.documentElement.classList.contains('sidebar-open'), null, { timeout: 5000 });
  await page.waitForTimeout(350);
  const openInfo = await page.evaluate(() => {
    const sidebar = document.querySelector('#sidebar');
    const box = sidebar.getBoundingClientRect();
    return {
      sidebarLeft: box.left,
      sidebarWidth: box.width,
      toggleLabel: document.querySelector('#dark-mode-toggle').getAttribute('aria-label'),
      toggleVisible: document.querySelector('#dark-mode-toggle').offsetParent !== null,
    };
  });
  assert.ok(openInfo.sidebarWidth > 160 && openInfo.sidebarLeft >= -1, `sidebar should slide in, got ${JSON.stringify(openInfo)}`);
  assert.equal(openInfo.toggleVisible, true);
  assert.equal(openInfo.toggleLabel, 'Switch to dark mode');
  await page.click('#dark-mode-toggle');
  await page.waitForFunction(() => document.documentElement.classList.contains('dark-mode') && document.body.classList.contains('dark-mode'), null, { timeout: 5000 });
  await page.waitForTimeout(500); // let the theme colour transition settle before sampling
  const themed = await page.evaluate(() => ({
    theme: localStorage.getItem('theme'),
    darkHtml: document.documentElement.classList.contains('dark-mode'),
    darkBody: document.body.classList.contains('dark-mode'),
    toggleLabel: document.querySelector('#dark-mode-toggle').getAttribute('aria-label'),
    bg: getComputedStyle(document.body).backgroundColor,
  }));
  assert.equal(themed.theme, 'dark');
  assert.equal(themed.darkHtml, true);
  assert.equal(themed.darkBody, true);
  assert.equal(themed.toggleLabel, 'Switch to light mode');
  assert.notEqual(themed.bg, 'rgb(255, 255, 255)');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitReady(page);
  const afterReload = await page.evaluate(() => ({
    darkHtml: document.documentElement.classList.contains('dark-mode'),
    darkBody: document.body.classList.contains('dark-mode'),
    theme: localStorage.getItem('theme'),
    bg: getComputedStyle(document.body).backgroundColor,
  }));
  assert.equal(afterReload.darkHtml, true, 'dark theme should persist across reload');
  assert.equal(afterReload.darkBody, true);
  assert.equal(afterReload.theme, 'dark');
  assert.equal(afterReload.bg, themed.bg);
  assertClean(diag);
});

test('03 playlists: error state, then Try again recovers', async () => {
  await hReset('playlists_error_once');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await page.waitForFunction(() => {
    const box = document.querySelector('#psi-playlist-error');
    return !!box && !box.hidden;
  }, null, { timeout: 15000 });
  await page.waitForTimeout(200);
  const errorState = await page.evaluate(() => {
    const q = (selector) => document.querySelector(selector);
    return {
      errorText: q('#psi-playlist-error-text').textContent.trim(),
      retryVisible: q('#psi-playlist-retry').offsetParent !== null,
      retryDisabled: q('#psi-playlist-retry').disabled,
      selectDisabled: q('#psi-playlist-select').disabled,
      refreshDisabled: q('#psi-refresh-playlists').disabled,
      refreshBusy: q('#psi-refresh-playlists').getAttribute('aria-busy'),
      emptyHidden: q('#psi-playlist-empty').hidden,
      idleVisible: !q('#psi-idle').hidden,
      rows: document.querySelectorAll('.psi-row').length,
    };
  });
  assert.ok(errorState.errorText.includes('Could not load playlists from the music server'), `error text: ${errorState.errorText}`);
  assert.equal(errorState.retryVisible, true);
  assert.equal(errorState.retryDisabled, false);
  assert.equal(errorState.selectDisabled, true, 'empty select should be disabled while playlists are unavailable');
  assert.equal(errorState.refreshDisabled, false);
  assert.equal(errorState.refreshBusy, 'false');
  assert.equal(errorState.emptyHidden, true);
  assert.equal(errorState.idleVisible, true);
  assert.equal(errorState.rows, 0);
  await shot(page, 'error-01-playlists.png');
  let state = await hState();
  assert.equal(reqs(state, 'GET', '/api/playlists').length, 1);

  await page.click('#psi-playlist-retry');
  await waitOptions(page, 5);
  await page.waitForTimeout(250);
  const recovered = await page.evaluate(() => {
    const q = (selector) => document.querySelector(selector);
    return {
      errorHidden: q('#psi-playlist-error').hidden,
      selectDisabled: q('#psi-playlist-select').disabled,
      options: Array.from(q('#psi-playlist-select').options).map((o) => o.textContent),
      idleVisible: !q('#psi-idle').hidden,
    };
  });
  assert.equal(recovered.errorHidden, true);
  assert.equal(recovered.selectDisabled, false);
  assert.equal(recovered.options.length, 5);
  assert.equal(recovered.idleVisible, true, 'no playlist is auto-selected after recovering a list of four');
  state = await hState();
  assert.equal(reqs(state, 'GET', '/api/playlists').length, 2);
  assertClean(diag, {
    http: [{ status: 502, pathIncludes: '/api/playlists' }],
    console: [/Failed to load resource/],
  });
});

test('04 playlists: empty list shows helpful empty state', async () => {
  await hReset('playlists_empty');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await page.waitForFunction(() => {
    const box = document.querySelector('#psi-playlist-empty');
    return !!box && !box.hidden;
  }, null, { timeout: 15000 });
  await page.waitForTimeout(200);
  const info = await page.evaluate(() => {
    const q = (selector) => document.querySelector(selector);
    return {
      emptyVisible: q('#psi-playlist-empty').offsetParent !== null,
      emptyText: q('#psi-playlist-empty').textContent.replace(/\s+/g, ' ').trim(),
      errorHidden: q('#psi-playlist-error').hidden,
      selectDisabled: q('#psi-playlist-select').disabled,
      refreshDisabled: q('#psi-refresh-playlists').disabled,
      optionCount: q('#psi-playlist-select').options.length,
      idleVisible: !q('#psi-idle').hidden,
      queueState: q('#psi-app').dataset.queueState,
    };
  });
  assert.equal(info.emptyVisible, true);
  assert.ok(info.emptyText.includes('No playlists found'), `empty copy: ${info.emptyText}`);
  assert.equal(info.errorHidden, true);
  assert.equal(info.selectDisabled, true);
  assert.equal(info.refreshDisabled, false);
  assert.equal(info.optionCount, 1, 'only the placeholder option remains');
  assert.equal(info.idleVisible, true);
  assert.equal(info.queueState, 'idle');
  await shot(page, 'empty-00-no-playlists.png');
  assertClean(diag);
});

test('05 single_playlist: the only playlist auto-selects and loads suggestions', async () => {
  await hReset('single_playlist');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(250);
  const info = await snapshotApp(page);
  assert.equal(info.selected, 'pl-focus');
  assert.equal(info.playlistId, 'pl-focus');
  assert.equal(info.summaryHidden, false);
  assert.equal(info.idleHidden, true);
  assert.equal(info.summaryName, 'Deep Focus Flow');
  assert.equal(info.statTracks, '42');
  assert.equal(info.statAnalyzed, '38');
  assert.equal(info.rowCount, 12);
  const stored = await page.evaluate(() => localStorage.getItem('audiomuse_psi_selected_playlist::srv-home'));
  assert.equal(stored, 'pl-focus', 'auto-selection should be remembered');
  const state = await hState();
  assert.equal(reqs(state, 'GET', '/api/suggestions').length, 1, 'auto-selection loads suggestions once');
  assert.deepEqual(reqs(state, 'GET', '/api/suggestions')[0].query, { playlist: 'pl-focus', limit: '12', server: 'srv-home' });
  await shot(page, 'desktop-light-02-suggestions.png', { fullPage: true });
  assertClean(diag);
});

test('06 suggestions: ranked rows, summary, fit scores, metadata chips and footer', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(300);
  const info = await snapshotApp(page);
  assert.equal(info.queueState, 'ready');
  assert.equal(info.queueReason, 'ok');
  assert.equal(info.playlistId, 'pl-focus');
  assert.equal(info.serverId, 'srv-home');
  assert.equal(info.idleHidden, true);
  assert.equal(info.summaryHidden, false);
  assert.equal(info.summaryName, 'Deep Focus Flow');
  assert.equal(info.statTracks, '42');
  assert.equal(info.statAnalyzed, '38');
  assert.equal(info.queueCount, '12 picks');
  assert.equal(info.queueCountHidden, false);
  assert.equal(info.footHidden, false);
  assert.ok(info.footNote.includes('Showing 12 suggestions'), `footer: ${info.footNote}`);
  assert.ok(info.footNote.includes('more available'), `footer: ${info.footNote}`);
  assert.equal(info.showMoreHidden, false);
  assert.equal(info.refreshSuggestionsDisabled, false);
  assert.deepEqual(info.rowIds, [
    'nav-1001', 'nav-1002', 'nav-1003', 'nav-1004', 'nav-1005', 'nav-1006',
    'nav-1007', 'nav-1008', 'nav-1009', 'nav-1010', 'nav-1011', 'nav-1012',
  ]);

  const first = await rowInfo(page, 'nav-1001');
  assert.equal(first.rank, '01');
  assert.equal(first.title, 'Midnight City Lights');
  assert.equal(first.artist, 'The Neon Harbour');
  assert.equal(first.album, 'After Hours');
  assert.equal(first.albumHidden, false);
  assert.deepEqual(first.chips, ['112 BPM', 'Energy 0.74', 'C major']);
  assert.equal(first.fitNum, '100');
  assert.equal(first.fitTier, 'high');
  assert.ok(first.fitTooltip.includes('100% fit') && first.fitTooltip.includes('0.9974'), `fit tooltip: ${first.fitTooltip}`);
  assert.equal(first.playState, 'idle');
  assert.equal(first.addState, 'idle');
  assert.equal(first.mainTag, 'BUTTON');
  assert.equal(first.addTag, 'BUTTON');
  assert.equal(first.addNestedInMain, false, 'the + button must be a separate button, not nested in the row button');
  assert.equal(first.mainAriaLabel, 'Play demo of Midnight City Lights by The Neon Harbour');
  assert.equal(first.addAriaLabel, 'Add Midnight City Lights by The Neon Harbour to playlist');
  assert.equal(first.flagHidden, true);

  const third = await rowInfo(page, 'nav-1003');
  assert.equal(third.title, 'The Extraordinarily Long Song Title That Keeps Going and Going Until It Tests Every Wrapping Rule in the Layout (Extended Midnight Reprise)');
  assert.equal(third.artist, 'The United Orchestra of Somewhere Very Far Away and Beyond');
  assert.deepEqual(third.chips, ['130 BPM', 'Energy 0.93', 'C# minor']);

  const fourth = await rowInfo(page, 'nav-1004');
  assert.equal(fourth.title, "Don't Stop the Music");
  assert.equal(fourth.artist, "O'Brien & The Band");
  assert.equal(fourth.album, 'A < B > C');
  assert.equal(fourth.injectedNodesInText, 0, 'angle brackets in metadata must stay text');

  const noMeta = await rowInfo(page, 'nav-1007');
  assert.equal(noMeta.title, 'No Fingerprint Waltz');
  assert.equal(noMeta.artist, 'The Analog Hearts');
  assert.equal(noMeta.album, 'Lost Tape Sessions');
  assert.deepEqual(noMeta.chips, [], 'missing tempo/energy/key/scale renders no chips');
  assert.equal(noMeta.fitNum, '89');
  assert.equal(noMeta.fitTier, 'high');

  const last = await rowInfo(page, 'nav-1012');
  assert.equal(last.fitNum, '67');
  assert.equal(last.fitTier, 'mid', 'fit tiers: >=75 high, >=50 mid');
  assert.deepEqual(last.chips, ['78 BPM', 'Energy 0.31', 'Bb major']);

  const boxes = await page.evaluate(() => {
    const row = document.querySelector('.psi-row[data-item-id="nav-1001"]');
    const main = row.querySelector('.psi-row-main').getBoundingClientRect();
    const add = row.querySelector('.psi-add').getBoundingClientRect();
    const fit = row.querySelector('.psi-fit').getBoundingClientRect();
    return { mainLeft: main.left, mainRight: main.right, addLeft: add.left, addRight: add.right, fitLeft: fit.left, fitRight: fit.right };
  });
  assert.ok(boxes.mainRight <= boxes.addLeft + 1, `row main and + must not overlap (${JSON.stringify(boxes)})`);
  assert.ok(boxes.addLeft >= boxes.fitRight - 1, '+ button should sit to the right of the fit score');
  assert.ok(boxes.addRight < 1440, '+ button inside viewport');

  const state = await hState();
  const playlistCalls = reqs(state, 'GET', '/api/playlists');
  assert.equal(playlistCalls.length, 1);
  assert.deepEqual(playlistCalls[0].query, { server: 'srv-home' });
  const suggestionCalls = reqs(state, 'GET', '/api/suggestions');
  assert.equal(suggestionCalls.length, 1);
  assert.deepEqual(suggestionCalls[0].query, { playlist: 'pl-focus', limit: '12', server: 'srv-home' });
  assert.equal(reqs(state, 'POST', '/api/demo').length, 0);
  assert.equal(reqs(state, 'GET', '/api/recording_search/play/').length, 0);

  await shot(page, 'desktop-light-03-suggestions.png', { fullPage: true });
  await page.click('.menu-toggle');
  await page.waitForFunction(() => document.documentElement.classList.contains('sidebar-open'), null, { timeout: 5000 });
  await page.waitForTimeout(450);
  await shot(page, 'desktop-light-04-sidebar-open.png');
  assertClean(diag);
});

test('07 show more: increases the limit, appends rows, then hides itself when exhausted', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.locator('#psi-show-more').scrollIntoViewIfNeeded();
  await page.click('#psi-show-more');
  await page.waitForFunction(() => document.querySelectorAll('.psi-row').length === 20, null, { timeout: 15000 });
  await waitQueue(page, 'ready');
  await page.waitForTimeout(300);
  const info = await snapshotApp(page);
  assert.equal(info.rowCount, 20);
  assert.deepEqual(info.rowIds, Array.from({ length: 20 }, (_, i) => `nav-${1001 + i}`));
  assert.equal(info.queueCount, '20 picks');
  assert.equal(info.showMoreHidden, true, 'Show more hides when fewer rows than requested came back');
  assert.equal(info.footHidden, false);
  assert.ok(info.footNote.includes('Showing 20 suggestions'), `footer: ${info.footNote}`);
  assert.equal(info.footNote.includes('more available'), false);
  assert.equal(info.statTracks, '42');
  assert.equal(info.statAnalyzed, '38');
  const last = await rowInfo(page, 'nav-1020');
  assert.equal(last.rank, '20');
  assert.equal(last.title, 'Last Train Home');
  assert.equal(last.fitNum, '13', 'cosine 0.1331 rounds to 13%');
  assert.equal(last.fitTier, 'low');
  const state = await hState();
  const calls = reqs(state, 'GET', '/api/suggestions');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].query, { playlist: 'pl-focus', limit: '12', server: 'srv-home' });
  assert.deepEqual(calls[1].query, { playlist: 'pl-focus', limit: '24', server: 'srv-home' });
  assert.equal(reqs(state, 'POST', '/api/demo').length, 0);
  await shot(page, 'desktop-light-05-all-20-suggestions.png', { fullPage: true });
  assertClean(diag);
});

test('08 suggestions: error state, then Retry recovers', async () => {
  await hReset('suggestions_error_once');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'error');
  await page.waitForTimeout(250);
  const err = await snapshotApp(page);
  assert.equal(err.queueState, 'error');
  assert.equal(err.skeletonHidden, true);
  assert.equal(err.queueErrorHidden, false);
  assert.equal(err.queueEmptyHidden, true);
  assert.equal(err.listHidden, true);
  assert.equal(err.rowCount, 0);
  assert.ok(err.queueErrorText.includes('Could not load playlists from the music server'), `error text: ${err.queueErrorText}`);
  assert.equal(err.summaryName, 'Deep Focus Flow');
  assert.equal(err.showMoreHidden, true);
  assert.equal(err.footHidden, true);
  await shot(page, 'error-02-suggestions.png', { fullPage: true });
  let state = await hState();
  assert.equal(reqs(state, 'GET', '/api/suggestions').length, 1);

  await page.click('#psi-queue-retry');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(250);
  const ok = await snapshotApp(page);
  assert.equal(ok.queueState, 'ready');
  assert.equal(ok.queueErrorHidden, true);
  assert.equal(ok.rowCount, 12);
  assert.equal(ok.rowIds[0], 'nav-1001');
  assert.equal(ok.statAnalyzed, '38');
  state = await hState();
  assert.equal(reqs(state, 'GET', '/api/suggestions').length, 2);
  assertClean(diag, {
    http: [{ status: 502, pathIncludes: '/api/suggestions' }],
    console: [/Failed to load resource/],
  });
});

test('09 empty reasons: empty_playlist, no_analysis and no_candidates each render helpful copy', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);

  await selectPlaylist(page, 'pl-empty');
  await page.waitForFunction(() => document.querySelector('#psi-app').dataset.queueState === 'empty' && document.querySelector('#psi-app').dataset.queueReason === 'empty_playlist', null, { timeout: 15000 });
  await page.waitForTimeout(250);
  let info = await snapshotApp(page);
  assert.equal(info.emptyTitle, 'This playlist is empty');
  assert.ok(info.emptyText.includes('Sunday Morning Coffee') && info.emptyText.includes('no songs'), `empty copy: ${info.emptyText}`);
  assert.equal(info.queueEmptyHidden, false);
  assert.equal(info.listHidden, true);
  assert.equal(info.rowCount, 0);
  assert.equal(info.summaryName, 'Sunday Morning Coffee');
  assert.equal(info.statTracks, '0');
  assert.equal(info.statAnalyzed, '0');
  assert.equal(info.queueCountHidden, true);
  assert.equal(info.showMoreHidden, true);
  assert.equal(info.footHidden, true);
  const emptyButtons = await page.evaluate(() => ({
    refreshVisible: document.querySelector('#psi-empty-refresh').offsetParent !== null,
    chooseVisible: document.querySelector('#psi-empty-choose').offsetParent !== null,
    refreshDisabled: document.querySelector('#psi-empty-refresh').disabled,
  }));
  assert.deepEqual(emptyButtons, { refreshVisible: true, chooseVisible: true, refreshDisabled: false });
  await shot(page, 'empty-01-playlist-empty.png', { fullPage: true });

  await selectPlaylist(page, 'pl-unanalysed');
  await page.waitForFunction(() => document.querySelector('#psi-app').dataset.queueState === 'empty' && document.querySelector('#psi-app').dataset.queueReason === 'no_analysis', null, { timeout: 15000 });
  await page.waitForTimeout(250);
  info = await snapshotApp(page);
  assert.equal(info.emptyTitle, 'No analyzed songs to blend from yet');
  assert.ok(info.emptyText.includes('Unanalysed Roadtrip') && info.emptyText.includes('analyzed songs'), `no_analysis copy: ${info.emptyText}`);
  assert.equal(info.summaryName, 'Unanalysed Roadtrip');
  assert.equal(info.statTracks, '12');
  assert.equal(info.statAnalyzed, '0');
  assert.equal(info.rowCount, 0);
  await shot(page, 'empty-02-no-analysis.png', { fullPage: true });

  await selectPlaylist(page, 'pl-full');
  await page.waitForFunction(() => document.querySelector('#psi-app').dataset.queueState === 'empty' && document.querySelector('#psi-app').dataset.queueReason === 'no_candidates', null, { timeout: 15000 });
  await page.waitForTimeout(250);
  info = await snapshotApp(page);
  assert.equal(info.emptyTitle, 'No new matches for this playlist');
  assert.ok(info.emptyText.includes('Everything Already In Here'), `no_candidates copy: ${info.emptyText}`);
  assert.equal(info.summaryName, 'Everything Already In Here');
  assert.equal(info.statTracks, '62');
  assert.equal(info.statAnalyzed, '58');
  assert.equal(info.rowCount, 0);
  await shot(page, 'empty-03-no-candidates.png', { fullPage: true });

  const state = await hState();
  const reasons = reqs(state, 'GET', '/api/suggestions').map((r) => r.query.playlist);
  assert.deepEqual(reasons, ['pl-empty', 'pl-unanalysed', 'pl-full']);
  assert.equal(reqs(state, 'POST', '/api/demo').length, 0);

  await page.click('#psi-empty-choose');
  await page.waitForTimeout(200);
  const focused = await page.evaluate(() => document.activeElement && document.activeElement.id);
  assert.equal(focused, 'psi-playlist-select', '"Choose another playlist" should focus the selector');
  assertClean(diag);
});

test('10 playback: clicking a row plays real audio, highlights the row and shows the mini-player', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(250);
  await playRow(page, 'nav-1001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => {
    const audio = document.querySelector('#psi-audio');
    return audio && !audio.paused && audio.currentTime > 0.15;
  }, null, { timeout: 10000 });
  const info = await snapshotApp(page);
  assert.equal(info.playState, 'playing');
  assert.equal(info.playerHidden, false);
  assert.equal(info.playerPhase, 'playing');
  assert.equal(info.playerActiveClass, true);
  assert.equal(info.playerTitle, 'Midnight City Lights');
  assert.equal(info.playerArtist, 'The Neon Harbour');
  assert.equal(info.playerKind, 'demo');
  assert.equal(info.playerKindText, 'Demo');
  assert.equal(info.playerToggleDisabled, false);
  assert.equal(info.playerToggleLabel, 'Pause preview');
  assert.equal(info.playerStopLabel, 'Stop preview playback');
  assert.equal(info.audioPaused, false);
  assert.ok(info.audioCurrentTime > 0.1, `audio should be advancing, currentTime=${info.audioCurrentTime}`);
  assert.ok(info.audioSrc.includes('/api/recording_search/play/nav-1001?start=42&seconds=30&server=srv-home'), `audio src: ${info.audioSrc}`);
  assert.ok(info.total === '0:03' || info.total === '0:30', `total time should be shown, got ${info.total}`);
  assert.ok(info.srStatus.includes('Playing demo of Midnight City Lights by The Neon Harbour'), `sr status: ${info.srStatus}`);

  const playingRow = await rowInfo(page, 'nav-1001');
  assert.equal(playingRow.playState, 'playing');
  assert.ok(playingRow.className.includes('is-playing'));
  assert.equal(playingRow.mainAriaLabel, 'Pause demo of Midnight City Lights by The Neon Harbour');
  for (const otherId of ['nav-1002', 'nav-1003', 'nav-1007']) {
    const other = await rowInfo(page, otherId);
    assert.equal(other.playState, 'idle', `${otherId} must stay idle while nav-1001 plays`);
    assert.equal(other.className.includes('is-playing'), false);
  }
  const styleInfo = await page.evaluate(() => {
    const li = document.querySelector('.psi-row[data-item-id="nav-1001"]');
    const play = li.querySelector('.psi-row-play');
    return {
      rowBg: getComputedStyle(li).backgroundColor,
      playBg: getComputedStyle(play).backgroundImage,
      eqVisible: Array.from(li.querySelectorAll('.psi-eq i, .psi-eq-bar, .psi-row-eq i')).some((node) => node.offsetParent !== null),
    };
  });
  assert.ok(styleInfo.playBg.includes('gradient') || styleInfo.rowBg !== 'rgba(0, 0, 0, 0)', 'playing row should carry a visual active style');
  await shot(page, 'desktop-light-06-playing.png');

  const state = await hState();
  const demoCalls = reqs(state, 'POST', '/api/demo');
  assert.equal(demoCalls.length, 1);
  assert.deepEqual(demoCalls[0].json, { item_ids: ['nav-1001'], server: 'srv-home' });
  const audioCalls = reqs(state, 'GET', '/api/recording_search/play/nav-1001');
  assert.equal(audioCalls.length, 1);
  assert.deepEqual(audioCalls[0].query, { start: '42', seconds: '30', server: 'srv-home' });
  assert.deepEqual(state.demo_calls[0].item_ids, ['nav-1001']);
  assertClean(diag);
});

test('11 playback: same row pauses/resumes, mini-player toggle and stop work', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await playRow(page, 'nav-1002');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.1, null, { timeout: 10000 });

  await playRow(page, 'nav-1002');
  await waitPlay(page, 'paused');
  let info = await snapshotApp(page);
  assert.equal(info.audioPaused, true);
  assert.equal(info.playerHidden, false);
  assert.equal(info.playerPhase, 'paused');
  assert.equal(info.playerToggleLabel, 'Resume preview');
  assert.ok(info.srStatus.includes('Paused Paper Planes Over Kyoto'), `sr: ${info.srStatus}`);
  let row = await rowInfo(page, 'nav-1002');
  assert.equal(row.playState, 'paused');
  assert.ok(row.className.includes('is-paused'));
  assert.equal(row.mainAriaLabel, 'Resume demo of Paper Planes Over Kyoto by Mira Solano');

  await playRow(page, 'nav-1002');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });
  info = await snapshotApp(page);
  assert.equal(info.audioPaused, false);
  assert.equal(info.playerToggleLabel, 'Pause preview');

  await page.click('#psi-player-toggle');
  await waitPlay(page, 'paused');
  info = await snapshotApp(page);
  assert.equal(info.audioPaused, true);
  assert.equal(info.playerToggleLabel, 'Resume preview');
  await page.click('#psi-player-toggle');
  await waitPlay(page, 'playing');
  info = await snapshotApp(page);
  assert.equal(info.audioPaused, false);
  assert.equal(info.playerToggleLabel, 'Pause preview');

  await page.click('#psi-player-stop');
  await waitPlay(page, 'idle');
  await page.waitForTimeout(200);
  info = await snapshotApp(page);
  assert.equal(info.playerHidden, true);
  assert.equal(info.playerPhase, 'idle');
  assert.equal(info.playerActiveClass, false);
  assert.equal(info.audioSrc, '', 'audio src should be cleared on stop');
  assert.equal(info.playerTitle, '');
  assert.equal(info.playerArtist, '');
  assert.equal(info.progressNow, '0');
  row = await rowInfo(page, 'nav-1002');
  assert.equal(row.playState, 'idle');
  assert.equal(row.className.includes('is-playing'), false);
  assert.equal(row.mainAriaLabel, 'Play demo of Paper Planes Over Kyoto by Mira Solano');
  const state = await hState();
  assert.equal(reqs(state, 'POST', '/api/demo').length, 1, 'resuming/pausing must not refetch the demo lookup');
  assertClean(diag);
});

test('12 playback: switching rows while playing moves playback and clears the old row', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await playRow(page, 'nav-1001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.1, null, { timeout: 10000 });

  await playRow(page, 'nav-1005');
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    const title = document.querySelector('#psi-player-title').textContent;
    const audio = document.querySelector('#psi-audio');
    return app.dataset.playState === 'playing' && title === 'Glass Elevator' && (audio.getAttribute('src') || '').includes('nav-1005');
  }, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.1, null, { timeout: 10000 });
  const info = await snapshotApp(page);
  assert.equal(info.playerTitle, 'Glass Elevator');
  assert.equal(info.playerArtist, 'Kite Parade');
  assert.equal(info.playerKindText, 'Demo');
  assert.ok(info.audioSrc.includes('nav-1005'));
  assert.equal(info.audioPaused, false);
  const oldRow = await rowInfo(page, 'nav-1001');
  const newRow = await rowInfo(page, 'nav-1005');
  assert.equal(oldRow.playState, 'idle');
  assert.equal(oldRow.className.includes('is-playing'), false);
  assert.equal(newRow.playState, 'playing');
  assert.ok(newRow.className.includes('is-playing'));
  const playingCount = await page.evaluate(() => document.querySelectorAll('.psi-row.is-playing').length);
  assert.equal(playingCount, 1, 'exactly one row may be marked playing');
  const state = await hState();
  const demoIds = reqs(state, 'POST', '/api/demo').map((r) => r.json.item_ids[0]);
  assert.deepEqual(demoIds, ['nav-1001', 'nav-1005']);
  assert.equal(reqs(state, 'GET', '/api/recording_search/play/nav-1001').length, 1);
  assert.equal(reqs(state, 'GET', '/api/recording_search/play/nav-1005').length, 1);
  assertClean(diag);
});

test('13 playback: the audio ended event hides the player and resets the row', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await playRow(page, 'nav-1003');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-app').dataset.playState === 'idle', null, { timeout: 12000 });
  await page.waitForTimeout(250);
  const info = await snapshotApp(page);
  assert.equal(info.playState, 'idle');
  assert.equal(info.playerHidden, true);
  assert.equal(info.audioSrc, '');
  assert.equal(info.playerTitle, '');
  assert.equal(info.toasts.filter((t) => t.kind === 'error').length, 0, 'natural end must not raise an error toast');
  assert.ok(info.srStatus.includes('Finished the demo of The Extraordinarily Long Song Title'), `sr status: ${info.srStatus}`);
  const row = await rowInfo(page, 'nav-1001');
  assert.equal(row.playState, 'idle');
  assert.equal(row.className.includes('is-playing'), false);
  assertClean(diag);
});

test('14 playback: audio stream failure shows a friendly error, resets the row and player', async () => {
  await hReset('audio_error');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await playRow(page, 'nav-1001');
  await page.waitForFunction(() => {
    return Array.from(document.querySelectorAll('#psi-toast-region .psi-toast')).some((node) => node.dataset.kind === 'error');
  }, null, { timeout: 12000 });
  await page.waitForTimeout(300);
  const info = await snapshotApp(page);
  assert.equal(info.playState, 'idle');
  assert.equal(info.playerHidden, true);
  assert.equal(info.audioSrc, '');
  const errorToast = info.toasts.find((t) => t.kind === 'error');
  assert.ok(errorToast, 'an error toast should be shown');
  assert.ok(errorToast.text.includes('We couldn’t play'), `toast: ${errorToast.text}`);
  assert.ok(errorToast.text.includes('Midnight City Lights'), `toast should name the track: ${errorToast.text}`);
  const row = await rowInfo(page, 'nav-1001');
  assert.equal(row.playState, 'idle');
  assert.equal(row.className.includes('is-playing'), false);
  assert.equal(row.mainAriaLabel, 'Play demo of Midnight City Lights by The Neon Harbour');
  await shot(page, 'error-04-audio-failure.png');
  assertClean(diag, {
    http: [{ status: 500, pathIncludes: '/api/recording_search/play/nav-1001' }],
    failed: [{ pathIncludes: '/api/recording_search/play/nav-1001' }],
    console: [/Failed to load resource/],
  });
});

test('15 fallback: missing/neutral demo times play a labelled Opening preview (start=0)', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);

  // nav-1007: demo lookup returns null start/end (no neural fingerprint)
  await playRow(page, 'nav-1007');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.1, null, { timeout: 10000 });
  let info = await snapshotApp(page);
  assert.equal(info.playerTitle, 'No Fingerprint Waltz');
  assert.equal(info.playerKind, 'preview');
  assert.equal(info.playerKindText, 'Opening preview');
  assert.ok(info.audioSrc.includes('/api/recording_search/play/nav-1007?start=0&seconds=30&server=srv-home'), `audio src: ${info.audioSrc}`);
  assert.ok(info.srStatus.includes('Playing opening preview of No Fingerprint Waltz'), `sr: ${info.srStatus}`);
  let row = await rowInfo(page, 'nav-1007');
  assert.equal(row.playState, 'playing');
  assert.equal(row.mainAriaLabel, 'Pause opening preview of No Fingerprint Waltz by The Analog Hearts');
  await shot(page, 'desktop-light-07-opening-preview.png');
  let state = await hState();
  let audio = reqs(state, 'GET', '/api/recording_search/play/nav-1007');
  assert.equal(audio.length, 1);
  assert.deepEqual(audio[0].query, { start: '0', seconds: '30', server: 'srv-home' });

  // nav-1008: demo lookup returns end < start (invalid timings) -> fallback preview
  await playRow(page, 'nav-1008');
  await page.waitForFunction(() => {
    const title = document.querySelector('#psi-player-title').textContent;
    const audio = document.querySelector('#psi-audio');
    return title === 'Bad Timing Boogie' && document.querySelector('#psi-app').dataset.playState === 'playing' && (audio.getAttribute('src') || '').includes('nav-1008');
  }, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.1, null, { timeout: 10000 });
  info = await snapshotApp(page);
  assert.equal(info.playerKind, 'preview');
  assert.equal(info.playerKindText, 'Opening preview');
  assert.ok(info.audioSrc.includes('/api/recording_search/play/nav-1008?start=0&seconds=30&server=srv-home'), `audio src: ${info.audioSrc}`);
  state = await hState();
  audio = reqs(state, 'GET', '/api/recording_search/play/nav-1008');
  assert.equal(audio.length, 1);
  assert.deepEqual(audio[0].query, { start: '0', seconds: '30', server: 'srv-home' });
  assert.equal(reqs(state, 'POST', '/api/demo').length, 2);
  assertClean(diag);
});

test('16 fallback: demo lookup 503 (neural disabled) plays Opening preview; lookup cached per song', async () => {
  await hReset('neural_off');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);

  await playRow(page, 'nav-1001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.1, null, { timeout: 10000 });
  let info = await snapshotApp(page);
  assert.equal(info.playerTitle, 'Midnight City Lights');
  assert.equal(info.playerKind, 'preview');
  assert.equal(info.playerKindText, 'Opening preview');
  assert.ok(info.audioSrc.includes('nav-1001?start=0&seconds=30&server=srv-home'), `audio src: ${info.audioSrc}`);
  let row = await rowInfo(page, 'nav-1001');
  assert.equal(row.mainAriaLabel, 'Pause opening preview of Midnight City Lights by The Neon Harbour');
  await shot(page, 'desktop-light-08-opening-preview-503.png');
  let state = await hState();
  assert.equal(state.demo_calls.length, 1);
  assert.equal(state.demo_calls[0].scenario, 'neural_off');

  // second song: new demo lookup (also 503), labelled preview
  await playRow(page, 'nav-1002');
  await page.waitForFunction(() => {
    const title = document.querySelector('#psi-player-title').textContent;
    return title === 'Paper Planes Over Kyoto' && document.querySelector('#psi-app').dataset.playState === 'playing';
  }, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });
  info = await snapshotApp(page);
  assert.equal(info.playerKind, 'preview');
  assert.equal(info.playerKindText, 'Opening preview');
  assert.ok(info.audioSrc.includes('nav-1002?start=0&seconds=30&server=srv-home'));

  // back to the first song: cached lookup, no third demo call
  await playRow(page, 'nav-1001');
  await page.waitForFunction(() => {
    const title = document.querySelector('#psi-player-title').textContent;
    const audio = document.querySelector('#psi-audio');
    return title === 'Midnight City Lights' && document.querySelector('#psi-app').dataset.playState === 'playing' && (audio.getAttribute('src') || '').includes('nav-1001');
  }, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });
  state = await hState();
  assert.equal(reqs(state, 'POST', '/api/demo').length, 2, 'demo lookup must be cached per song');
  assert.equal(state.demo_calls.length, 2);
  assertClean(diag, {
    http: [{ status: 503, pathIncludes: '/api/demo' }],
    console: [/Failed to load resource/],
  });
});

test('17 fallback: demo 500 and demo_null scenarios both fall back to Opening preview', async () => {
  await hReset('demo_error');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await playRow(page, 'nav-1001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });
  let info = await snapshotApp(page);
  assert.equal(info.playerKind, 'preview');
  assert.equal(info.playerKindText, 'Opening preview');
  assert.ok(info.audioSrc.includes('nav-1001?start=0&seconds=30&server=srv-home'));

  // every song answers null times -> still a labelled preview, audio plays
  await hScenario('demo_null');
  await playRow(page, 'nav-1002');
  await page.waitForFunction(() => {
    const title = document.querySelector('#psi-player-title').textContent;
    const audio = document.querySelector('#psi-audio');
    return title === 'Paper Planes Over Kyoto' && document.querySelector('#psi-app').dataset.playState === 'playing' && (audio.getAttribute('src') || '').includes('nav-1002');
  }, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });
  info = await snapshotApp(page);
  assert.equal(info.playerKind, 'preview');
  assert.equal(info.playerKindText, 'Opening preview');
  assert.ok(info.audioSrc.includes('nav-1002?start=0&seconds=30&server=srv-home'));
  assert.equal(info.audioPaused, false);
  assertClean(diag, {
    http: [{ status: 500, pathIncludes: '/api/demo' }],
    console: [/Failed to load resource/],
  });
});

test('18 add: + posts the exact payload, marks the row added, increments the count and never starts playback', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(200);
  await addRow(page, 'nav-1002');
  await waitRowAdd(page, 'nav-1002', 'added');
  await page.waitForTimeout(400);
  const info = await snapshotApp(page);
  assert.equal(info.playState, 'idle', 'adding must not start playback');
  assert.equal(info.playerHidden, true);
  assert.equal(info.audioSrc, '');
  assert.equal(info.audioPaused, true);
  assert.equal(info.statTracks, '43', 'track count should increment');
  assert.equal(info.statAnalyzed, '38', 'analyzed count does not change until refresh');
  assert.equal(info.summaryName, 'Deep Focus Flow');
  assert.equal(info.rowCount, 12);
  const row = await rowInfo(page, 'nav-1002');
  assert.equal(row.addState, 'added');
  assert.ok(row.className.includes('is-added'));
  assert.equal(row.addDisabled, true);
  assert.equal(row.addBusy, null);
  assert.equal(row.addAriaLabel, 'Added Paper Planes Over Kyoto by Mira Solano to playlist');
  assert.equal(row.addTitle, 'Added to playlist');
  assert.equal(row.flagHidden, false);
  assert.equal(row.flagText, 'Added');
  assert.equal(row.playState, 'idle');
  assert.equal(row.mainAriaLabel, 'Play demo of Paper Planes Over Kyoto by Mira Solano');
  const successToast = info.toasts.find((t) => t.kind === 'success');
  assert.ok(successToast, 'success toast expected');
  assert.ok(successToast.text.includes('Added “Paper Planes Over Kyoto” to “Deep Focus Flow”'), `toast: ${successToast.text}`);
  // The toast region itself is role=status aria-live=polite, so the success
  // text is the screen-reader announcement for adds (sr-status carries playback text).
  const otherRow = await rowInfo(page, 'nav-1001');
  assert.equal(otherRow.addState, 'idle', 'other rows stay addable');
  assert.equal(otherRow.addDisabled, false);
  await shot(page, 'desktop-light-09-added.png');

  const state = await hState();
  const adds = reqs(state, 'POST', '/api/add');
  assert.equal(adds.length, 1);
  assert.deepEqual(adds[0].json, { playlist_id: 'pl-focus', item_id: 'nav-1002', server: 'srv-home' });
  assert.deepEqual(state.appends, [{ server: 'srv-home', playlist_id: 'pl-focus', item_ids: ['nav-1002'] }]);
  assert.equal(reqs(state, 'POST', '/api/demo').length, 0);
  assert.equal(reqs(state, 'GET', '/api/recording_search/play/').length, 0, 'no audio stream is requested by +');
  assertClean(diag);
});

test('19 add while playing: + remains clickable, adds the row, and playback keeps going', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await playRow(page, 'nav-1001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.15, null, { timeout: 10000 });
  const before = await snapshotApp(page);
  const beforeTime = before.audioCurrentTime;

  await addRow(page, 'nav-1003');
  await waitRowAdd(page, 'nav-1003', 'added');
  await page.waitForFunction((start) => document.querySelector('#psi-audio').currentTime > start + 0.1, beforeTime, { timeout: 8000 });
  const after = await snapshotApp(page);
  assert.equal(after.playState, 'playing', 'playback must continue while adding');
  assert.equal(after.playerTitle, 'Midnight City Lights');
  assert.equal(after.audioSrc, before.audioSrc, 'the audio stream must not be reloaded by +');
  assert.equal(after.audioPaused, false);
  assert.ok(after.audioCurrentTime > beforeTime, 'playback position must keep advancing');
  assert.equal(after.statTracks, '43');
  const playingRow = await rowInfo(page, 'nav-1001');
  assert.equal(playingRow.playState, 'playing');
  const addedRow = await rowInfo(page, 'nav-1003');
  assert.equal(addedRow.addState, 'added');
  assert.equal(addedRow.playState, 'idle', 'the added row must not become the playing row');
  assert.equal(addedRow.mainAriaLabel, 'Play demo of The Extraordinarily Long Song Title That Keeps Going and Going Until It Tests Every Wrapping Rule in the Layout (Extended Midnight Reprise) by The United Orchestra of Somewhere Very Far Away and Beyond');
  const state = await hState();
  assert.equal(reqs(state, 'POST', '/api/demo').length, 1, '+ must not trigger a demo lookup');
  assert.equal(reqs(state, 'GET', '/api/recording_search/play/').length, 1, '+ must not trigger another audio request');
  assert.deepEqual(state.appends, [{ server: 'srv-home', playlist_id: 'pl-focus', item_ids: ['nav-1003'] }]);
  assertClean(diag);
});

test('20 add already_present: treated as added with an explanatory toast and no server append', async () => {
  await hReset('add_already');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await addRow(page, 'nav-1001');
  await waitRowAdd(page, 'nav-1001', 'added');
  await page.waitForTimeout(400);
  const info = await snapshotApp(page);
  assert.equal(info.playState, 'idle');
  assert.equal(info.playerHidden, true);
  assert.equal(info.statTracks, '43', 'server-authoritative track_count should be adopted');
  const row = await rowInfo(page, 'nav-1001');
  assert.equal(row.addState, 'added');
  assert.equal(row.addDisabled, true);
  assert.equal(row.flagText, 'Added');
  const successToast = info.toasts.find((t) => t.kind === 'success');
  assert.ok(successToast, 'already-present should still toast');
  assert.ok(successToast.text.includes('already in “Deep Focus Flow”'), `toast: ${successToast.text}`);
  assert.ok(successToast.text.includes('marked as added'), `toast: ${successToast.text}`);
  const state = await hState();
  assert.equal(reqs(state, 'POST', '/api/add').length, 1);
  assert.deepEqual(state.appends, [], 'the real service short-circuits before calling the Navidrome append helper');
  assert.equal(reqs(state, 'POST', '/api/demo').length, 0);
  assertClean(diag);
});

test('21 add error: + re-enables with an error toast and no added state; a retry succeeds', async () => {
  await hReset('add_error');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await addRow(page, 'nav-1002');
  await waitRowAdd(page, 'nav-1002', 'error');
  await page.waitForTimeout(400);
  let info = await snapshotApp(page);
  assert.equal(info.statTracks, '42', 'failed add must not change the count');
  assert.equal(info.playState, 'idle');
  let row = await rowInfo(page, 'nav-1002');
  assert.equal(row.addState, 'error');
  assert.equal(row.addDisabled, false, '+ must be re-enabled after a failure');
  assert.equal(row.addBusy, null);
  assert.equal(row.className.includes('is-added'), false);
  assert.equal(row.flagHidden, true);
  assert.equal(row.addAriaLabel, 'Add Paper Planes Over Kyoto by Mira Solano to playlist');
  const errorToast = info.toasts.find((t) => t.kind === 'error');
  assert.ok(errorToast, 'error toast expected');
  assert.ok(errorToast.text.includes('Couldn’t add “Paper Planes Over Kyoto” to “Deep Focus Flow”'), `toast: ${errorToast.text}`);
  assert.ok(errorToast.text.includes('did not accept the song'), `toast should carry the server error: ${errorToast.text}`);
  assert.equal(info.rowCount, 12, 'a failed add must not lose the list');
  await shot(page, 'error-03-add.png');
  let state = await hState();
  assert.equal(reqs(state, 'POST', '/api/add').length, 1);
  assert.deepEqual(state.appends, [{ server: 'srv-home', playlist_id: 'pl-focus', item_ids: ['nav-1002'] }]);

  await hScenario('normal');
  await addRow(page, 'nav-1002');
  await waitRowAdd(page, 'nav-1002', 'added');
  await page.waitForTimeout(350);
  info = await snapshotApp(page);
  assert.equal(info.statTracks, '43', 'retry should succeed and increment the count');
  row = await rowInfo(page, 'nav-1002');
  assert.equal(row.addState, 'added');
  assert.equal(row.addDisabled, true);
  state = await hState();
  assert.equal(reqs(state, 'POST', '/api/add').length, 1, 'retry sends a second add request');
  assert.deepEqual(state.appends, [{ server: 'srv-home', playlist_id: 'pl-focus', item_ids: ['nav-1002'] }]);
  assertClean(diag, {
    http: [{ status: 502, pathIncludes: '/api/add' }],
    console: [/Failed to load resource/],
  });
});

test('22 slow network: skeleton/loading chrome, disabled controls, concurrent adds and double-click guard', async () => {
  await hReset('slow');
  const { page, diag } = await openPage();
  await page.goto(`${HARNESS}${PLUGIN_PATH}`, { waitUntil: 'domcontentloaded' });
  await waitReady(page);
  await waitOptions(page, 5);

  // refresh playlists: button busy + disabled, select disabled while loading
  await page.click('#psi-refresh-playlists');
  await page.waitForFunction(() => document.querySelector('#psi-refresh-playlists').getAttribute('aria-busy') === 'true', null, { timeout: 3000 });
  const duringPlaylists = await page.evaluate(() => ({
    refreshDisabled: document.querySelector('#psi-refresh-playlists').disabled,
    refreshBusy: document.querySelector('#psi-refresh-playlists').getAttribute('aria-busy'),
    selectDisabled: document.querySelector('#psi-playlist-select').disabled,
    title: document.querySelector('#psi-refresh-playlists').title,
    loadingHidden: document.querySelector('#psi-playlist-loading').hidden,
  }));
  assert.equal(duringPlaylists.refreshDisabled, true);
  assert.equal(duringPlaylists.refreshBusy, 'true');
  assert.equal(duringPlaylists.selectDisabled, true);
  assert.ok(duringPlaylists.title.includes('Refreshing playlists'));
  assert.equal(duringPlaylists.loadingHidden, true, 'inline loading text only shows before any playlist is known');
  await page.waitForFunction(() => document.querySelector('#psi-refresh-playlists').getAttribute('aria-busy') === 'false', null, { timeout: 10000 });

  // selecting a playlist shows the skeleton and disables the suggestion actions
  await selectPlaylist(page, 'pl-focus');
  await page.waitForFunction(() => document.querySelector('#psi-app').dataset.queueState === 'loading', null, { timeout: 3000 });
  await page.waitForTimeout(150);
  const loadingInfo = await snapshotApp(page);
  assert.equal(loadingInfo.queueState, 'loading');
  assert.equal(loadingInfo.skeletonHidden, false, 'skeleton must be visible while loading');
  assert.equal(loadingInfo.listHidden, true);
  assert.equal(loadingInfo.footHidden, true);
  assert.equal(loadingInfo.refreshSuggestionsDisabled, true, 'Refresh suggestions disabled while loading');
  assert.equal(loadingInfo.refreshSuggestionsBusy, 'true');
  assert.equal(loadingInfo.showMoreDisabled, true);
  assert.equal(loadingInfo.summaryName, 'Deep Focus Flow');
  assert.equal(loadingInfo.statTracks, '42');
  assert.equal(loadingInfo.statAnalyzed, '…', 'analyzed count shows a pending ellipsis while loading');
  await shot(page, 'state-01-loading-skeleton.png');

  // first suggestions call is the slow one (1.5 s)
  await waitQueue(page, 'ready', 12000);
  await waitRows(page, 12);
  await page.waitForTimeout(200);

  // concurrent adds: both rows go pending, then both settle independently
  await addRow(page, 'nav-1002');
  await addRow(page, 'nav-1003');
  await page.waitForFunction(() => {
    const a = document.querySelector('.psi-row[data-item-id="nav-1002"]');
    const b = document.querySelector('.psi-row[data-item-id="nav-1003"]');
    return a.dataset.addState === 'pending' && b.dataset.addState === 'pending';
  }, null, { timeout: 3000 });
  const pendingInfo = await page.evaluate(() => ({
    aDisabled: document.querySelector('.psi-row[data-item-id="nav-1002"] .psi-add').disabled,
    bDisabled: document.querySelector('.psi-row[data-item-id="nav-1003"] .psi-add').disabled,
    aBusy: document.querySelector('.psi-row[data-item-id="nav-1002"] .psi-add').getAttribute('aria-busy'),
    bBusy: document.querySelector('.psi-row[data-item-id="nav-1003"] .psi-add').getAttribute('aria-busy'),
    aClass: document.querySelector('.psi-row[data-item-id="nav-1002"]').className,
    aLabel: document.querySelector('.psi-row[data-item-id="nav-1002"] .psi-add').getAttribute('aria-label'),
    aFlagHidden: document.querySelector('.psi-row[data-item-id="nav-1002"] .psi-added-flag').hidden,
  }));
  assert.equal(pendingInfo.aDisabled, true);
  assert.equal(pendingInfo.bDisabled, true);
  assert.equal(pendingInfo.aBusy, 'true');
  assert.equal(pendingInfo.bBusy, 'true');
  assert.ok(pendingInfo.aClass.includes('is-add-pending'));
  assert.equal(pendingInfo.aLabel, 'Add Paper Planes Over Kyoto by Mira Solano to playlist', 'aria-label stays stable while pending');
  assert.equal(pendingInfo.aFlagHidden, true);
  await shot(page, 'state-02-add-pending.png');
  // an extra programmatic click on a pending button must be ignored
  await page.evaluate(() => {
    document.querySelector('.psi-row[data-item-id="nav-1002"] .psi-add').click();
  });
  await waitRowAdd(page, 'nav-1002', 'added', 10000);
  await waitRowAdd(page, 'nav-1003', 'added', 10000);
  await page.waitForTimeout(350);
  const after = await snapshotApp(page);
  assert.equal(after.statTracks, '44', 'two concurrent adds increment the count twice');
  assert.equal(after.rowCount, 12);
  const state = await hState();
  assert.equal(reqs(state, 'POST', '/api/add').length, 2, 'double click on a pending add must not send a second request');
  assert.deepEqual(state.appends.map((entry) => entry.item_ids[0]).sort(), ['nav-1002', 'nav-1003']);
  const toastTexts = after.toasts.filter((t) => t.kind === 'success').map((t) => t.text);
  assert.ok(toastTexts.some((text) => text.includes('Paper Planes Over Kyoto')), `toasts: ${JSON.stringify(toastTexts)}`);
  assert.ok(toastTexts.some((text) => text.includes('The Extraordinarily Long Song Title')), `toasts: ${JSON.stringify(toastTexts)}`);
  assertClean(diag);
});

test('23 rapid row switching: a slow stale demo response never hijacks playback', async () => {
  await hReset('slow');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready', 12000);
  await waitRows(page, 12);

  await playRow(page, 'nav-1001');
  await page.waitForFunction(() => document.querySelector('#psi-player-title').textContent === 'Midnight City Lights', null, { timeout: 5000 });
  await page.waitForTimeout(120);
  let info = await snapshotApp(page);
  assert.equal(info.playState, 'loading', 'first row should still be waiting for its slow demo lookup');
  assert.equal(info.playerTitle, 'Midnight City Lights');

  await playRow(page, 'nav-1002');
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    const title = document.querySelector('#psi-player-title').textContent;
    const audio = document.querySelector('#psi-audio');
    return app.dataset.playState === 'playing' && title === 'Paper Planes Over Kyoto' && (audio.getAttribute('src') || '').includes('nav-1002');
  }, null, { timeout: 15000 });
  // wait past the moment the stale nav-1001 lookup (1.2 s) would have resolved
  await page.waitForTimeout(1600);
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.1, null, { timeout: 10000 });
  info = await snapshotApp(page);
  assert.equal(info.playState, 'playing');
  assert.equal(info.playerTitle, 'Paper Planes Over Kyoto', 'stale nav-1001 lookup must not replace the player title');
  assert.equal(info.playerArtist, 'Mira Solano');
  assert.equal(info.playerKindText, 'Demo');
  assert.ok(info.audioSrc.includes('/api/recording_search/play/nav-1002'), `audio src must stay nav-1002: ${info.audioSrc}`);
  assert.equal(info.audioPaused, false);
  let row1 = await rowInfo(page, 'nav-1001');
  let row2 = await rowInfo(page, 'nav-1002');
  assert.equal(row1.playState, 'idle', 'the abandoned row must not be marked playing');
  assert.equal(row1.className.includes('is-playing'), false);
  assert.equal(row2.playState, 'playing');
  assert.equal(await page.evaluate(() => document.querySelectorAll('.psi-row.is-playing').length), 1);
  let state = await hState();
  assert.deepEqual(state.demo_calls.map((call) => call.item_ids[0]), ['nav-1001', 'nav-1002']);
  assert.equal(reqs(state, 'GET', '/api/recording_search/play/nav-1001').length, 0, 'the cancelled row must never request audio');
  assert.equal(reqs(state, 'GET', '/api/recording_search/play/nav-1002').length, 1);

  // switching away from a playing row moves playback to the new row
  await playRow(page, 'nav-1003');
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    const title = document.querySelector('#psi-player-title').textContent;
    const audio = document.querySelector('#psi-audio');
    return app.dataset.playState === 'playing' && title.startsWith('The Extraordinarily Long Song Title') && (audio.getAttribute('src') || '').includes('nav-1003');
  }, null, { timeout: 15000 });
  await page.waitForTimeout(500);
  row2 = await rowInfo(page, 'nav-1002');
  const row3 = await rowInfo(page, 'nav-1003');
  assert.equal(row2.playState, 'idle');
  assert.equal(row2.className.includes('is-playing'), false);
  assert.equal(row3.playState, 'playing');
  assert.equal(await page.evaluate(() => document.querySelectorAll('.psi-row.is-playing').length), 1);
  state = await hState();
  assert.deepEqual(state.demo_calls.map((call) => call.item_ids[0]), ['nav-1001', 'nav-1002', 'nav-1003']);
  assert.deepEqual(reqs(state, 'GET', '/api/recording_search/play/').map((r) => r.path.split('/').pop()), ['nav-1002', 'nav-1003']);
  assertClean(diag, {
    failed: [
      { pathIncludes: '/api/demo' },
    ],
  });
});

test('24 rapid playlist switching: a slow stale suggestions response never overwrites the newer playlist', async () => {
  await hReset('slow');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await page.waitForFunction(() => document.querySelector('#psi-app').dataset.queueState === 'loading', null, { timeout: 3000 });
  await page.waitForTimeout(120);
  await selectPlaylist(page, 'pl-empty');
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    return app.dataset.queueState === 'empty' && app.dataset.playlistId === 'pl-empty' && app.dataset.queueReason === 'empty_playlist';
  }, null, { timeout: 12000 });
  await page.waitForTimeout(2200); // past the 1.5 s slow pl-focus response
  const info = await snapshotApp(page);
  assert.equal(info.selected, 'pl-empty');
  assert.equal(info.queueState, 'empty');
  assert.equal(info.queueReason, 'empty_playlist');
  assert.equal(info.queueEmptyHidden, false);
  assert.equal(info.emptyTitle, 'This playlist is empty');
  assert.ok(info.emptyText.includes('Sunday Morning Coffee'));
  assert.equal(info.rowCount, 0, 'stale suggestions for pl-focus must not appear');
  assert.equal(info.listHidden, true);
  assert.equal(info.summaryName, 'Sunday Morning Coffee');
  assert.equal(info.statTracks, '0');
  const state = await hState();
  assert.deepEqual(reqs(state, 'GET', '/api/suggestions').map((r) => r.query.playlist), ['pl-focus', 'pl-empty']);
  assert.equal(reqs(state, 'GET', '/api/suggestions')[1].query.server, 'srv-home');
  assertClean(diag, {
    failed: [{ pathIncludes: '/api/suggestions' }],
  });
});

test('25 refresh: Refresh suggestions re-reads the playlist and excludes the newly added song; Refresh playlists keeps context', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(200);

  await addRow(page, 'nav-1001');
  await waitRowAdd(page, 'nav-1001', 'added');
  await page.waitForTimeout(350);
  let info = await snapshotApp(page);
  assert.equal(info.statTracks, '43');
  assert.equal(info.statAnalyzed, '38');
  assert.equal(info.rowIds[0], 'nav-1001');

  await page.click('#psi-refresh-suggestions');
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    const first = document.querySelector('.psi-row');
    return app.dataset.queueState === 'ready' && first && first.dataset.itemId !== 'nav-1001' && document.querySelectorAll('.psi-row').length === 12;
  }, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#psi-stat-analyzed').textContent.trim() === '39', null, { timeout: 5000 });
  await page.waitForTimeout(300);
  info = await snapshotApp(page);
  assert.equal(info.summaryName, 'Deep Focus Flow');
  assert.equal(info.statTracks, '43', 'updated track count survives the refresh');
  assert.equal(info.statAnalyzed, '39', 'the added song is now analyzed seed material');
  assert.equal(info.rowCount, 12);
  assert.equal(info.rowIds.includes('nav-1001'), false, 'the added song must be excluded from fresh suggestions');
  assert.equal(info.rowIds[0], 'nav-1002');
  assert.equal(info.rowIds[1], 'nav-1003');
  assert.equal(info.queueCount, '12 picks');
  assert.ok(info.footNote.includes('Showing 12 suggestions') && info.footNote.includes('more available'), `footer: ${info.footNote}`);
  assert.equal(info.showMoreHidden, false);
  let state = await hState();
  let calls = reqs(state, 'GET', '/api/suggestions');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].query, { playlist: 'pl-focus', limit: '12', server: 'srv-home' });
  // the rows are rebuilt, so the previously added state is not displayed for nav-1002 which is still addable
  const second = await rowInfo(page, 'nav-1002');
  assert.equal(second.addState, 'idle');
  assert.equal(second.addDisabled, false);

  // refresh playlists: re-reads the server list and keeps the selection + rows
  const rowsBefore = (await snapshotApp(page)).rowIds;
  await page.click('#psi-refresh-playlists');
  await page.waitForFunction(() => document.querySelector('#psi-refresh-playlists').getAttribute('aria-busy') === 'true', null, { timeout: 3000 }).catch(() => {});
  await page.waitForFunction(() => document.querySelector('#psi-refresh-playlists').getAttribute('aria-busy') === 'false', null, { timeout: 10000 });
  await page.waitForTimeout(350);
  state = await hState();
  assert.equal(reqs(state, 'GET', '/api/playlists').length, 2);
  info = await snapshotApp(page);
  assert.equal(info.selected, 'pl-focus', 'refresh playlists must keep the selection');
  assert.equal(info.summaryName, 'Deep Focus Flow');
  assert.equal(info.statTracks, '43', 'refreshed playlist listing carries the updated track count');
  assert.equal(info.queueState, 'ready');
  assert.deepEqual(info.rowIds, rowsBefore, 'refreshing the playlist list alone must not re-rank rows');
  assert.equal(reqs(state, 'GET', '/api/suggestions').length, 2);
  assertClean(diag);
});

test('26 persistence: last playlist per server is auto-restored on reload; a stale saved id is ignored', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  const stored = await page.evaluate(() => localStorage.getItem('audiomuse_psi_selected_playlist::srv-home'));
  assert.equal(stored, 'pl-focus');

  await hReset('normal'); // fresh request log for the reload
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitReady(page);
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    return app.dataset.queueState === 'ready' && app.dataset.playlistId === 'pl-focus' && document.querySelectorAll('.psi-row').length === 12;
  }, null, { timeout: 15000 });
  await page.waitForTimeout(250);
  let info = await snapshotApp(page);
  assert.equal(info.selected, 'pl-focus');
  assert.equal(info.summaryHidden, false);
  assert.equal(info.idleHidden, true);
  assert.equal(info.summaryName, 'Deep Focus Flow');
  assert.equal(info.rowCount, 12);
  let state = await hState();
  assert.equal(reqs(state, 'GET', '/api/suggestions').length, 1, 'restoring the saved playlist loads suggestions automatically');

  // stale saved id: no such playlist any more -> stay on idle view, do not call suggestions for it
  await page.evaluate(() => localStorage.setItem('audiomuse_psi_selected_playlist::srv-home', 'pl-deleted'));
  await hReset('normal');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitReady(page);
  await waitOptions(page, 5);
  await page.waitForTimeout(400);
  info = await snapshotApp(page);
  assert.equal(info.selected, '', 'a stale saved id is not selected');
  assert.equal(info.queueState, 'idle');
  assert.equal(info.idleHidden, false);
  assert.equal(info.summaryHidden, true);
  assert.equal(info.rowCount, 0);
  state = await hState();
  assert.equal(reqs(state, 'GET', '/api/suggestions').length, 0, 'no suggestions should be requested for a stale playlist id');
  assertClean(diag);
});

test('27 servers: the localStorage-selected Office Navidrome server scopes playlists, suggestions, demo and add requests', async () => {
  await hReset('normal');
  const { page, diag } = await openPage({
    initScript: () => {
      try { localStorage.setItem('audiomuse_selected_server', 'srv-office'); } catch (error) { /* ignore */ }
    },
  });
  await gotoPlugin(page);
  await waitOptions(page, 3);
  await page.waitForTimeout(250);
  const initial = await page.evaluate(() => ({
    serverPillHidden: document.querySelector('#psi-server-pill').hidden,
    serverPillName: document.querySelector('#psi-server-name').textContent.trim(),
    options: Array.from(document.querySelector('#psi-playlist-select').options).map((o) => ({ value: o.value, text: o.textContent })),
    appServerId: document.querySelector('#psi-app').dataset.serverId,
    summaryHidden: document.querySelector('#psi-summary').hidden,
  }));
  assert.equal(initial.serverPillHidden, false);
  assert.equal(initial.serverPillName, 'Office Navidrome');
  assert.equal(initial.appServerId, 'srv-office');
  assert.equal(initial.summaryHidden, true, 'two Office playlists means no auto-selection');
  assert.deepEqual(initial.options, [
    { value: '', text: 'Choose a playlist...' },
    { value: 'pl-office-empty', text: 'Lunch Break Queue' },
    { value: 'pl-office', text: 'Office Ambience' },
  ]);
  let state = await hState();
  assert.deepEqual(reqs(state, 'GET', '/api/playlists')[0].query, { server: 'srv-office' });
  assert.equal((await page.evaluate(() => document.querySelectorAll('.psi-row').length)), 0);

  await selectPlaylist(page, 'pl-office');
  await waitQueue(page, 'ready');
  await waitRows(page, 6);
  await page.waitForTimeout(250);
  const info = await snapshotApp(page);
  assert.equal(info.serverId, 'srv-office');
  assert.equal(info.summaryName, 'Office Ambience');
  assert.equal(info.statTracks, '8');
  assert.equal(info.statAnalyzed, '8');
  assert.deepEqual(info.rowIds, ['off-2001', 'off-2002', 'off-2003', 'off-2004', 'off-2005', 'off-2006']);
  const first = await rowInfo(page, 'off-2001');
  assert.equal(first.title, 'Lobby Light');
  assert.equal(first.fitNum, '100');
  state = await hState();
  assert.deepEqual(reqs(state, 'GET', '/api/suggestions')[0].query, { playlist: 'pl-office', limit: '12', server: 'srv-office' });

  // playback of the Office track targets the Office server in demo + audio requests
  await playRow(page, 'off-2001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });
  const playing = await snapshotApp(page);
  assert.equal(playing.playerKindText, 'Demo');
  assert.ok(playing.audioSrc.includes('/api/recording_search/play/off-2001?start=42&seconds=30&server=srv-office'), `audio src: ${playing.audioSrc}`);
  state = await hState();
  assert.deepEqual(reqs(state, 'POST', '/api/demo')[0].json, { item_ids: ['off-2001'], server: 'srv-office' });

  await addRow(page, 'off-2004');
  await waitRowAdd(page, 'off-2004', 'added');
  await page.waitForTimeout(350);
  const after = await snapshotApp(page);
  assert.equal(after.statTracks, '9', 'Office playlist count increments');
  assert.equal(after.playState, 'playing', 'adding does not interrupt Office playback');
  assert.equal(after.audioSrc, playing.audioSrc);
  state = await hState();
  assert.deepEqual(reqs(state, 'POST', '/api/add')[0].json, { playlist_id: 'pl-office', item_id: 'off-2004', server: 'srv-office' });
  assert.deepEqual(state.appends, [{ server: 'srv-office', playlist_id: 'pl-office', item_ids: ['off-2004'] }]);
  const homePlaylists = state.playlists['srv-home'];
  const focus = homePlaylists.find((p) => p.id === 'pl-focus');
  assert.equal(focus.track_ids.length, 42, 'the other server must stay untouched');
  assert.equal(state.playlists['srv-office'].find((p) => p.id === 'pl-office').track_ids.length, 9);
  assertClean(diag);

  // The plugin's own `?server=` choice must also pick the Office Navidrome
  // server for a fresh browser with no stored selection. (This is the
  // plugin's localStorage/?server= contract, independent of any core-owned
  // sidebar picker chrome.)
  const deep = await openPage();
  await deep.page.goto(`${HARNESS}${PLUGIN_PATH}?server=srv-office`, { waitUntil: 'domcontentloaded' });
  await waitReady(deep.page);
  await waitOptions(deep.page, 3);
  await deep.page.waitForTimeout(250);
  const linked = await deep.page.evaluate(() => ({
    serverPillHidden: document.querySelector('#psi-server-pill').hidden,
    serverPillName: document.querySelector('#psi-server-name').textContent.trim(),
    appServerId: document.querySelector('#psi-app').dataset.serverId,
    options: Array.from(document.querySelector('#psi-playlist-select').options).map((o) => ({ value: o.value, text: o.textContent })),
    stored: localStorage.getItem('audiomuse_selected_server'),
  }));
  assert.equal(linked.stored, null, 'the deep link must not depend on a stored selection');
  assert.equal(linked.serverPillHidden, false);
  assert.equal(linked.serverPillName, 'Office Navidrome');
  assert.equal(linked.appServerId, 'srv-office');
  assert.deepEqual(linked.options, initial.options);
  const linkedState = await hState();
  const linkedPlaylistCalls = reqs(linkedState, 'GET', '/api/playlists');
  assert.equal(linkedPlaylistCalls.length, 2, 'the fresh page loads the Office playlists once');
  assert.deepEqual(linkedPlaylistCalls[1].query, { server: 'srv-office' });
  assertClean(deep.diag);
});

test('28 single server: no multi-server pill, yet requests still carry the selected server', async () => {
  await hReset('single_server');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await page.waitForTimeout(200);
  const shell = await page.evaluate(() => ({
    pillHidden: document.querySelector('#psi-server-pill').hidden,
    appServerId: document.querySelector('#psi-app').dataset.serverId,
    options: document.querySelectorAll('#psi-playlist-select option').length,
  }));
  // Only the plugin-owned multi-server affordance is asserted here; core
  // shell chrome (if any) is owned by the stock core version, not this plugin.
  assert.equal(shell.pillHidden, true, 'server pill is hidden on single-server installs');
  assert.equal(shell.appServerId, 'srv-home', 'the default server id is still part of config');
  assert.equal(shell.options, 5);

  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await playRow(page, 'nav-1001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });
  const playing = await snapshotApp(page);
  assert.ok(playing.audioSrc.includes('server=srv-home'), `audio src: ${playing.audioSrc}`);
  let state = await hState();
  assert.deepEqual(reqs(state, 'GET', '/api/playlists')[0].query, { server: 'srv-home' });
  assert.deepEqual(reqs(state, 'GET', '/api/suggestions')[0].query, { playlist: 'pl-focus', limit: '12', server: 'srv-home' });
  assert.deepEqual(reqs(state, 'POST', '/api/demo')[0].json, { item_ids: ['nav-1001'], server: 'srv-home' });

  await addRow(page, 'nav-1002');
  await waitRowAdd(page, 'nav-1002', 'added');
  await page.waitForTimeout(300);
  state = await hState();
  assert.deepEqual(reqs(state, 'POST', '/api/add')[0].json, { playlist_id: 'pl-focus', item_id: 'nav-1002', server: 'srv-home' });
  assert.equal((await snapshotApp(page)).statTracks, '43');
  await shot(page, 'desktop-light-10-single-server.png', { fullPage: true });
  assertClean(diag);
});

test('29 xss: hostile song metadata renders literally, creates no nodes and never executes', async () => {
  await hReset('xss');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(300);
  const info = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.psi-row')).slice(0, 2);
    return {
      xss: window.__psiXss === undefined ? 'undefined' : String(window.__psiXss),
      playlistOption: document.querySelector('#psi-playlist-select option[value="pl-focus"]').textContent,
      summaryName: document.querySelector('#psi-summary-name').textContent,
      summaryInjected: document.querySelectorAll('#psi-summary img, #psi-summary script, #psi-summary svg[onload]').length,
      rowIds: Array.from(document.querySelectorAll('.psi-row')).map((li) => li.dataset.itemId),
      first: {
        title: rows[0].querySelector('.psi-row-title').textContent,
        artist: rows[0].querySelector('.psi-row-artist').textContent,
        album: rows[0].querySelector('.psi-row-album').textContent,
        injected: rows[0].querySelectorAll('.psi-row-title img, .psi-row-title script, .psi-row-title svg, .psi-row-artist img, .psi-row-artist script, .psi-row-artist svg, .psi-row-album img, .psi-row-album script, .psi-row-album svg').length,
        addLabel: rows[0].querySelector('.psi-add').getAttribute('aria-label'),
      },
      second: {
        title: rows[1].querySelector('.psi-row-title').textContent,
        artist: rows[1].querySelector('.psi-row-artist').textContent,
        injected: rows[1].querySelectorAll('.psi-row-title img, .psi-row-title script, .psi-row-title svg, .psi-row-title b, .psi-row-title i, .psi-row-artist b, .psi-row-artist i, .psi-row-artist script').length,
      },
      docImages: document.querySelectorAll('img[src="x"]').length,
      inlineHandlers: document.querySelectorAll('[onerror],[onload]').length,
    };
  });
  assert.equal(info.xss, 'undefined', 'no hostile attribute/handler may execute');
  const hostilePlaylistName = '"><img src=x onerror="window.__psiXss=4"> Focus & Flow';
  assert.equal(info.playlistOption, hostilePlaylistName, 'hostile playlist name must render literally in the <option>');
  assert.equal(info.summaryName, hostilePlaylistName, 'hostile playlist name must render literally in the summary');
  assert.equal(info.summaryInjected, 0, 'hostile playlist name must not create nodes in the summary');
  assert.equal(info.rowIds[0], 'nav-9001');
  assert.equal(info.rowIds[1], 'nav-9002');
  assert.equal(info.first.title, '<img src=x onerror="window.__psiXss=1">');
  assert.equal(info.first.artist, '<script>window.__psiXss=2</script> & Co');
  assert.equal(info.first.album, '"><svg onload="window.__psiXss=3">');
  assert.equal(info.first.injected, 0);
  assert.equal(info.first.addLabel, 'Add <img src=x onerror="window.__psiXss=1"> by <script>window.__psiXss=2</script> & Co to playlist');
  assert.equal(info.second.title, '<b>Bold Move</b> & "Quotes"');
  assert.equal(info.second.artist, "O'Brien <i>and</i> The Band");
  assert.equal(info.second.injected, 0);
  assert.equal(info.docImages, 0);
  assert.equal(info.inlineHandlers, 0, 'no attribute handler nodes may be injected from API strings');
  await shot(page, 'xss-01-escaped-list.png');

  await addRow(page, 'nav-9001');
  await waitRowAdd(page, 'nav-9001', 'added');
  await page.waitForTimeout(400);
  const after = await page.evaluate(() => ({
    xss: window.__psiXss === undefined ? 'undefined' : String(window.__psiXss),
    toasts: Array.from(document.querySelectorAll('#psi-toast-region .psi-toast')).map((node) => ({
      kind: node.dataset.kind,
      text: node.querySelector('.psi-toast-text').textContent,
      injected: node.querySelectorAll('img,script,svg[onload]').length,
    })),
    sr: document.querySelector('#psi-sr-status').textContent,
    playerTitle: document.querySelector('#psi-player-title').textContent,
    playState: document.querySelector('#psi-app').dataset.playState,
    statTracks: document.querySelector('#psi-stat-tracks').textContent.trim(),
  }));
  assert.equal(after.xss, 'undefined', 'no hostile string may execute after adding/toasting');
  assert.equal(after.playState, 'idle', 'adding a hostile-title row must not start playback');
  assert.equal(after.statTracks, '43');
  const toast = after.toasts.find((t) => t.kind === 'success');
  assert.ok(toast, 'success toast expected');
  assert.ok(toast.text.includes('<img src=x onerror="window.__psiXss=1">'), `toast text: ${toast.text}`);
  assert.ok(toast.text.includes('to “' + hostilePlaylistName + '”.'), `toast should name the literal hostile playlist: ${toast.text}`);
  assert.equal(toast.injected, 0, 'toast is built with textContent, not innerHTML');
  await shot(page, 'xss-02-escaped-toast.png');
  assertClean(diag);
});

test('30 long titles: desktop rows wrap long titles/artists without overflow or overlap', async () => {
  await hReset('long_titles');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  const options = await page.evaluate(() => Array.from(document.querySelectorAll('#psi-playlist-select option')).map((o) => o.textContent));
  assert.ok(options[1].length > 100, 'long playlist name should be present in the chooser');
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(350);
  const g = await geometry(page);
  assert.equal(g.innerWidth, 1440);
  assert.ok(g.docScrollWidth <= g.docClientWidth + 1, `no horizontal page scroll, scrollWidth=${g.docScrollWidth}, clientWidth=${g.docClientWidth}`);
  for (const row of g.rows) {
    assert.ok(row.rowRight <= g.innerWidth + 1, `${row.id} row must stay inside the viewport`);
    assert.ok(row.addRight <= g.innerWidth + 1, `${row.id} + button must stay inside the viewport`);
    assert.ok(row.mainRight <= row.addLeft + 1, `${row.id} row main overlaps the + button`);
    assert.ok(row.titleScrollWidth <= row.titleClientWidth + 1, `${row.id} title must wrap, not clip (${row.titleScrollWidth} > ${row.titleClientWidth})`);
    assert.ok(row.addWidth >= 32 && row.addHeight >= 32, `${row.id} + button too small: ${row.addWidth}x${row.addHeight}`);
  }
  const first = await rowInfo(page, 'nav-1001');
  assert.ok(first.title.length > 100, `long title variant active, length=${first.title.length}`);
  assert.ok(first.title.endsWith('(The Never Ending Extended Club Mix with Reprise, Interlude and Hidden Bonus Track)'));
  assert.ok(first.artist.endsWith('Friends of the Late Night Session'));
  assert.ok(first.artist.length > 100, `long artist variant active, length=${first.artist.length}`);
  const heights = g.rows.slice(0, 4).map((row) => row.titleHeight);
  assert.ok(Math.max(...heights) > 40, `long titles should take multiple lines, heights=${JSON.stringify(heights)}`);
  const summary = await page.evaluate(() => ({
    name: document.querySelector('#psi-summary-name').textContent.trim(),
    summaryOverflow: document.querySelector('#psi-summary').scrollWidth - document.querySelector('#psi-summary').clientWidth,
  }));
  assert.ok(summary.name.length > 100, 'long playlist name shown in summary');
  assert.ok(summary.summaryOverflow <= 1, `summary card must not overflow horizontally: ${summary.summaryOverflow}`);
  await shot(page, 'long-01-desktop-long-titles.png', { fullPage: true });
  assertClean(diag);
});

test('31 long titles: mobile 390px rows wrap long titles/artists without overflow or overlap', async () => {
  await hReset('long_titles');
  const { page, diag } = await openPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(400);
  const g = await geometry(page);
  assert.equal(g.innerWidth, 390);
  assert.ok(g.docScrollWidth <= g.innerWidth + 1, `no horizontal page scroll on mobile, scrollWidth=${g.docScrollWidth}, body=${g.bodyScrollWidth}`);
  for (const row of g.rows) {
    assert.ok(row.rowLeft >= -1 && row.rowRight <= g.innerWidth + 1, `${row.id} row must stay inside the 390px viewport: ${row.rowLeft}..${row.rowRight}`);
    assert.ok(row.addLeft >= 0 && row.addRight <= g.innerWidth + 1, `${row.id} + button must stay inside the viewport: ${row.addLeft}..${row.addRight}`);
    assert.ok(row.addWidth >= 38 && row.addHeight >= 38, `${row.id} + touch target too small: ${row.addWidth}x${row.addHeight}`);
    assert.ok(row.mainRight <= row.addLeft + 1, `${row.id} row main overlaps + on mobile: mainRight=${row.mainRight}, addLeft=${row.addLeft}`);
    assert.ok(row.titleScrollWidth <= row.titleClientWidth + 1, `${row.id} title clipped on mobile (${row.titleScrollWidth} > ${row.titleClientWidth})`);
  }
  const summary = await page.evaluate(() => ({
    name: document.querySelector('#psi-summary-name').textContent.trim(),
    summaryOverflow: document.querySelector('#psi-summary').scrollWidth - document.querySelector('#psi-summary').clientWidth,
  }));
  assert.ok(summary.name.length > 100, 'long playlist name shown in summary on mobile');
  assert.ok(summary.summaryOverflow <= 1, `summary card overflows on mobile: ${summary.summaryOverflow}`);
  await shot(page, 'mobile-05-long-titles.png', { fullPage: true });
  assertClean(diag);
});

test('32 mobile 390x844: no overflow, usable rows and + targets, playback player and add state', async () => {
  await hReset('normal');
  const { page, diag } = await openPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  });
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await page.waitForTimeout(300);
  let m = await page.evaluate(() => {
    const q = (selector) => document.querySelector(selector);
    const toggle = q('.menu-toggle').getBoundingClientRect();
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      menuToggle: { left: toggle.left, top: toggle.top, width: toggle.width, height: toggle.height },
      h1: q('#psi-title').textContent.replace(/\s+/g, ' ').trim(),
      heroBox: (() => { const b = q('.psi-hero').getBoundingClientRect(); return { left: b.left, right: b.right, width: b.width }; })(),
      selectBox: (() => { const b = q('#psi-playlist-select').getBoundingClientRect(); return { left: b.left, right: b.right, width: b.width, height: b.height }; })(),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  assert.equal(m.innerWidth, 390);
  assert.equal(m.overflow, 0, `idle mobile page must not scroll horizontally (scrollWidth=${m.scrollWidth})`);
  assert.equal(m.h1, 'Playlist Suggestions');
  assert.ok(m.heroBox.left >= -1 && m.heroBox.right <= 391, `hero must fit viewport: ${JSON.stringify(m.heroBox)}`);
  assert.ok(m.selectBox.left >= 0 && m.selectBox.right <= 390, `select must fit viewport: ${JSON.stringify(m.selectBox)}`);
  assert.ok(m.selectBox.height >= 38, `select should stay tappable, height=${m.selectBox.height}`);
  assert.ok(m.menuToggle.width >= 32 && m.menuToggle.height >= 32, 'mobile menu toggle should be tappable');
  await shot(page, 'mobile-01-idle.png', { fullPage: true });

  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(350);
  const g = await geometry(page);
  assert.equal(g.innerWidth, 390);
  assert.ok(g.docScrollWidth <= g.innerWidth + 1, `suggestions page must not scroll horizontally: ${g.docScrollWidth}`);
  for (const row of g.rows) {
    assert.ok(row.rowLeft >= -1 && row.rowRight <= g.innerWidth + 1, `${row.id} row outside viewport: ${row.rowLeft}..${row.rowRight}`);
    assert.ok(row.addLeft >= 0 && row.addRight <= g.innerWidth + 1, `${row.id} + outside viewport: ${row.addLeft}..${row.addRight}`);
    assert.ok(row.addWidth >= 38 && row.addHeight >= 38, `${row.id} + too small to tap: ${row.addWidth}x${row.addHeight}`);
    assert.ok(row.mainRight <= row.addLeft + 1, `${row.id} row main overlaps +: mainRight=${row.mainRight}, addLeft=${row.addLeft}`);
  }
  const firstBox = g.rows[0];
  assert.ok(firstBox.titleHeight >= 18, 'row title visible');
  const metaHidden = await page.evaluate(() => ({
    heroArt: (() => { const art = document.querySelector('.psi-hero-art'); return art ? getComputedStyle(art).display : 'missing'; })(),
    heroSvg: (() => { const svg = document.querySelector('.psi-hero-svg'); return svg ? svg.getBoundingClientRect().width : 0; })(),
    stepsVisible: (() => { const el = document.querySelector('.psi-hero-steps'); return el ? el.offsetParent !== null : false; })(),
  }));
  await shot(page, 'mobile-02-suggestions.png', { fullPage: true });

  // playback on mobile: fixed mini-player fits the viewport, controls are usable
  await playRow(page, 'nav-1001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.1, null, { timeout: 10000 });
  await page.waitForTimeout(250);
  const player = await page.evaluate(() => {
    const box = (selector) => { const b = document.querySelector(selector).getBoundingClientRect(); return { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height }; };
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      player: box('#psi-player'),
      toggle: box('#psi-player-toggle'),
      stop: box('#psi-player-stop'),
      title: document.querySelector('#psi-player-title').textContent.trim(),
      kind: document.querySelector('#psi-player-kind').textContent.trim(),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      playState: document.querySelector('#psi-app').dataset.playState,
      total: document.querySelector('#psi-player-total').textContent.trim(),
    };
  });
  assert.equal(player.playState, 'playing');
  assert.equal(player.title, 'Midnight City Lights');
  assert.equal(player.kind, 'Demo');
  assert.ok(player.player.left >= -1 && player.player.right <= player.viewport.width + 1, `mini-player must fit horizontally: ${JSON.stringify(player.player)}`);
  assert.ok(player.player.bottom <= player.viewport.height + 1 && player.player.top < player.viewport.height, `mini-player must be visible at the bottom: ${JSON.stringify(player.player)}`);
  assert.ok(player.player.height >= 60, `mini-player should remain usable on mobile, height=${player.player.height}`);
  assert.ok(player.toggle.width >= 36 && player.toggle.height >= 36, `play/pause target too small: ${player.toggle.width}x${player.toggle.height}`);
  assert.ok(player.stop.width >= 36 && player.stop.height >= 36, `stop target too small: ${player.stop.width}x${player.stop.height}`);
  assert.ok(player.toggle.right <= player.viewport.width && player.stop.right <= player.viewport.width, 'player controls must stay inside the viewport');
  assert.equal(player.overflow, 0, 'playing state must not introduce horizontal scroll');
  await shot(page, 'mobile-03-playing.png');

  // pause + resume on mobile via the mini-player
  await page.tap('#psi-player-toggle');
  await waitPlay(page, 'paused');
  let info = await snapshotApp(page);
  assert.equal(info.audioPaused, true);
  await page.tap('#psi-player-toggle');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });
  info = await snapshotApp(page);
  assert.equal(info.audioPaused, false);
  await page.tap('#psi-player-stop');
  await waitPlay(page, 'idle');
  await page.waitForTimeout(250);

  // add on mobile: + visible, marks added, toast stays within the viewport
  await addRow(page, 'nav-1002');
  await waitRowAdd(page, 'nav-1002', 'added');
  await page.waitForTimeout(450);
  info = await snapshotApp(page);
  assert.equal(info.statTracks, '43');
  assert.equal(info.playState, 'idle');
  const added = await page.evaluate(() => {
    const row = document.querySelector('.psi-row[data-item-id="nav-1002"]');
    const add = row.querySelector('.psi-add').getBoundingClientRect();
    const toast = document.querySelector('#psi-toast-region .psi-toast');
    const toastBox = toast ? toast.getBoundingClientRect() : null;
    return {
      addState: row.dataset.addState,
      addRight: add.right,
      addLeft: add.left,
      innerWidth: window.innerWidth,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      toast: toastBox ? { left: toastBox.left, right: toastBox.right, top: toastBox.top, bottom: toastBox.bottom } : null,
    };
  });
  assert.equal(added.addState, 'added');
  assert.ok(added.addLeft >= 0 && added.addRight <= added.innerWidth + 1, '+ button must remain inside the mobile viewport');
  assert.equal(added.overflow, 0, 'added state must not introduce horizontal scroll');
  if (added.toast) {
    assert.ok(added.toast.left >= -1 && added.toast.right <= added.innerWidth + 1, `toast must stay inside the mobile viewport: ${JSON.stringify(added.toast)}`);
  }
  await shot(page, 'mobile-04-added.png');
  assertClean(diag);
});

test('33 dark theme: prefers-color-scheme dark paints a coherent dark page, list and player', async () => {
  await hReset('normal');
  const { page, diag } = await openPage({ colorScheme: 'dark' });
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await page.waitForTimeout(300);
  const shell = await page.evaluate(() => {
    const parse = (value) => (value.match(/[\d.]+/g) || []).map(Number);
    const lum = (rgb) => {
      const [r, g, b] = rgb.slice(0, 3).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    return {
      darkHtml: document.documentElement.classList.contains('dark-mode'),
      darkBody: document.body.classList.contains('dark-mode'),
      bodyBg: getComputedStyle(document.body).backgroundColor,
      bodyLum: lum(parse(getComputedStyle(document.body).backgroundColor)),
      heroTitleColor: getComputedStyle(document.querySelector('.psi-hero-title')).color,
      idleTextColor: getComputedStyle(document.querySelector('.psi-guide')).color,
      idleBg: getComputedStyle(document.querySelector('.psi-guide')).backgroundColor,
      toggleLabel: document.querySelector('#dark-mode-toggle').getAttribute('aria-label'),
      theme: localStorage.getItem('theme'),
    };
  });
  assert.equal(shell.darkHtml, true);
  assert.equal(shell.darkBody, true);
  assert.ok(shell.bodyLum < 0.08, `dark body should have low luminance, got ${shell.bodyBg} (${shell.bodyLum})`);
  assert.equal(shell.theme, null, 'system dark preference should not be pinned into localStorage before user toggles');
  await shot(page, 'desktop-dark-01-idle.png');

  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(350);
  const list = await page.evaluate(() => {
    const parse = (value) => (value.match(/[\d.]+/g) || []).map(Number);
    const lum = (rgb) => {
      const [r, g, b] = rgb.slice(0, 3).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); });
      return 0.2126 * r + 7152 / 10000 * g + 0.0722 * b;
    };
    const row = document.querySelector('.psi-row');
    const title = document.querySelector('.psi-row-title');
    const muted = document.querySelector('.psi-row-artist');
    return {
      rowBg: getComputedStyle(row).backgroundColor,
      rowLum: lum(parse(getComputedStyle(row).backgroundColor)),
      titleColor: getComputedStyle(title).color,
      titleLum: lum(parse(getComputedStyle(title).color)),
      mutedColor: getComputedStyle(muted).color,
      panelBg: getComputedStyle(document.querySelector('#psi-queue-panel')).backgroundColor,
      panelLum: lum(parse(getComputedStyle(document.querySelector('#psi-queue-panel')).backgroundColor)),
      darkHtml: document.documentElement.classList.contains('dark-mode'),
      overflow: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    };
  });
  assert.equal(list.darkHtml, true);
  assert.ok(list.titleLum > 0.45, `dark row title should be light text, got ${list.titleColor}`);
  assert.ok(list.titleLum - list.rowLum > 0.3, `dark row title must contrast with row background (${list.titleColor} on ${list.rowBg})`);
  assert.ok(list.mutedColor !== list.titleColor, 'artist text should be visibly secondary to the title');
  assert.equal(list.overflow, 0);
  await shot(page, 'desktop-dark-02-suggestions.png', { fullPage: true });

  await playRow(page, 'nav-1001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.1, null, { timeout: 10000 });
  await page.waitForTimeout(300);
  const playing = await snapshotApp(page);
  assert.equal(playing.playerHidden, false);
  assert.equal(playing.playerKindText, 'Demo');
  assert.equal(playing.playState, 'playing');
  await shot(page, 'desktop-dark-03-playing.png');

  await addRow(page, 'nav-1002');
  await waitRowAdd(page, 'nav-1002', 'added');
  await page.waitForTimeout(500);
  await shot(page, 'desktop-dark-04-added.png');
  assertClean(diag);
});

test('34 dark theme: sidebar open + toggling back to light works and re-themes the plugin', async () => {
  await hReset('normal');
  const { page, diag } = await openPage({ colorScheme: 'dark' });
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await page.click('.menu-toggle');
  await page.waitForFunction(() => document.documentElement.classList.contains('sidebar-open'), null, { timeout: 5000 });
  await page.waitForTimeout(450);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(350);
  await shot(page, 'desktop-dark-05-sidebar-open.png');
  const before = await page.evaluate(() => ({
    dark: document.documentElement.classList.contains('dark-mode'),
    bg: getComputedStyle(document.body).backgroundColor,
  }));
  assert.equal(before.dark, true);
  await page.click('#dark-mode-toggle');
  await page.waitForFunction(() => !document.documentElement.classList.contains('dark-mode') && !document.body.classList.contains('dark-mode'), null, { timeout: 5000 });
  await page.waitForTimeout(350);
  const after = await page.evaluate(() => ({
    darkHtml: document.documentElement.classList.contains('dark-mode'),
    darkBody: document.body.classList.contains('dark-mode'),
    bg: getComputedStyle(document.body).backgroundColor,
    theme: localStorage.getItem('theme'),
    rowTitle: getComputedStyle(document.querySelector('.psi-row-title')).color,
    toggleLabel: document.querySelector('#dark-mode-toggle').getAttribute('aria-label'),
  }));
  assert.equal(after.darkHtml, false);
  assert.equal(after.darkBody, false);
  assert.equal(after.theme, 'light');
  assert.notEqual(after.bg, before.bg);
  assert.equal(after.toggleLabel, 'Switch to dark mode');
  await shot(page, 'desktop-light-11-sidebar-open.png');
  assertClean(diag);
});

test('35 keyboard + ARIA: Tab to row, Enter/Space playback, add via keyboard, focus-visible outline and live regions', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(300);

  // aria-live regions exist and are polite
  const live = await page.evaluate(() => ({
    toastRole: document.querySelector('#psi-toast-region').getAttribute('role'),
    toastLive: document.querySelector('#psi-toast-region').getAttribute('aria-live'),
    srRole: document.querySelector('#psi-sr-status').getAttribute('role'),
    srLive: document.querySelector('#psi-sr-status').getAttribute('aria-live'),
    srHidden: document.querySelector('#psi-sr-status').hidden,
    toastHidden: document.querySelector('#psi-toast-region').hidden,
  }));
  assert.equal(live.toastRole, 'status');
  assert.equal(live.toastLive, 'polite');
  assert.equal(live.srRole, 'status');
  assert.equal(live.srLive, 'polite');
  assert.equal(live.toastHidden, false);
  assert.equal(live.srHidden, false);

  // Tab from the Refresh suggestions button lands on the first row's main button with a visible focus ring
  await page.locator('#psi-refresh-suggestions').focus();
  await page.keyboard.press('Tab');
  const focused = await page.evaluate(() => {
    const active = document.activeElement;
    const style = getComputedStyle(active);
    return {
      tag: active.tagName,
      cls: active.className,
      itemId: active.closest('.psi-row') ? active.closest('.psi-row').dataset.itemId : null,
      ariaLabel: active.getAttribute('aria-label'),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      matchesFocusVisible: active.matches(':focus-visible'),
    };
  });
  assert.equal(focused.tag, 'BUTTON');
  assert.ok(focused.cls.includes('psi-row-main'), `Tab should land on the first row main button, got ${focused.cls}`);
  assert.equal(focused.itemId, 'nav-1001');
  assert.equal(focused.ariaLabel, 'Play demo of Midnight City Lights by The Neon Harbour');
  assert.equal(focused.matchesFocusVisible, true, ':focus-visible should match after keyboard Tab');
  assert.notEqual(focused.outlineStyle, 'none', 'focus-visible outline must be painted');
  assert.ok(parseFloat(focused.outlineWidth) >= 2, `outline width: ${focused.outlineWidth}`);
  await shot(page, 'a11y-01-keyboard-focus.png');

  // Enter plays
  await page.keyboard.press('Enter');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.1, null, { timeout: 10000 });
  let info = await snapshotApp(page);
  assert.equal(info.playerTitle, 'Midnight City Lights');
  assert.equal(info.audioPaused, false);
  let row = await rowInfo(page, 'nav-1001');
  assert.equal(row.mainAriaLabel, 'Pause demo of Midnight City Lights by The Neon Harbour');

  // Space pauses, Space resumes
  await page.keyboard.press('Space');
  await waitPlay(page, 'paused');
  info = await snapshotApp(page);
  assert.equal(info.audioPaused, true);
  assert.ok(info.srStatus.includes('Paused Midnight City Lights'));
  await page.keyboard.press('Space');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });

  // Tab moves to the + of the same row (separate sibling button); Enter adds without stopping playback
  await page.keyboard.press('Tab');
  const focusedAdd = await page.evaluate(() => {
    const active = document.activeElement;
    return {
      cls: active.className,
      itemId: active.closest('.psi-row') ? active.closest('.psi-row').dataset.itemId : null,
      ariaLabel: active.getAttribute('aria-label'),
      matchesFocusVisible: active.matches(':focus-visible'),
      outlineWidth: getComputedStyle(active).outlineWidth,
    };
  });
  assert.ok(focusedAdd.cls.includes('psi-add'), `Tab should move from row main to its + button, got ${focusedAdd.cls}`);
  assert.equal(focusedAdd.itemId, 'nav-1001');
  assert.equal(focusedAdd.ariaLabel, 'Add Midnight City Lights by The Neon Harbour to playlist');
  assert.equal(focusedAdd.matchesFocusVisible, true);
  assert.ok(parseFloat(focusedAdd.outlineWidth) >= 2);
  await page.keyboard.press('Enter');
  await waitRowAdd(page, 'nav-1001', 'added');
  await page.waitForTimeout(350);
  info = await snapshotApp(page);
  assert.equal(info.playState, 'playing', 'keyboard add must not stop or start playback');
  assert.equal(info.playerTitle, 'Midnight City Lights');
  assert.equal(info.audioPaused, false);
  assert.equal(info.statTracks, '43');
  row = await rowInfo(page, 'nav-1001');
  assert.equal(row.addState, 'added');
  assert.equal(row.playState, 'playing');
  assert.equal(row.addDisabled, true);
  const toasts = info.toasts.filter((t) => t.kind === 'success').map((t) => t.text);
  assert.ok(toasts.some((text) => text.includes('Added “Midnight City Lights” to “Deep Focus Flow”')), `toasts: ${JSON.stringify(toasts)}`);

  // Stop from the mini-player by keyboard; focus returns to the row button
  await page.locator('#psi-player-stop').focus();
  await page.keyboard.press('Enter');
  await waitPlay(page, 'idle');
  await page.waitForTimeout(300);
  info = await snapshotApp(page);
  assert.equal(info.playerHidden, true);
  assert.equal(info.audioSrc, '');
  const afterStop = await page.evaluate(() => ({
    tag: document.activeElement.tagName,
    cls: document.activeElement.className,
    itemId: document.activeElement.closest('.psi-row') ? document.activeElement.closest('.psi-row').dataset.itemId : null,
  }));
  assert.ok(afterStop.cls.includes('psi-row-main'), `focus should return to the played row on stop, got ${JSON.stringify(afterStop)}`);
  assert.equal(afterStop.itemId, 'nav-1001');
  assertClean(diag);
});

test('36 axe-style sanity: buttons have accessible names, images/SVGs are hidden, single h1 per state', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await page.waitForTimeout(300);
  const audit = await page.evaluate(() => {
    const visible = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const name = (el) => (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
    const buttons = Array.from(document.querySelectorAll('#psi-app button')).filter(visible).map((el) => ({ cls: el.className, name: name(el), type: el.getAttribute('type') }));
    const unnamed = buttons.filter((b) => !b.name);
    const iconSvgs = Array.from(document.querySelectorAll('#psi-app svg')).filter(visible);
    const unhiddenSvgs = iconSvgs.filter((svg) => svg.getAttribute('aria-hidden') !== 'true' && !svg.closest('[aria-hidden="true"]'));
    const headingLevels = Array.from(document.querySelectorAll('.container h1, .container h2, .container h3, .container h4')).filter(visible).map((el) => el.tagName + ':' + el.textContent.replace(/\s+/g, ' ').trim().slice(0, 44));
    return {
      buttons,
      unnamed,
      svgCount: iconSvgs.length,
      unhiddenSvgCount: unhiddenSvgs.length,
      h1Count: document.querySelectorAll('h1').length,
      headingLevels,
      lang: document.documentElement.getAttribute('lang'),
      regions: {
        chooser: !!document.querySelector('.psi-chooser'),
        summary: !!document.querySelector('#psi-summary'),
        queue: !!document.querySelector('#psi-queue-panel'),
      },
      addLabels: Array.from(document.querySelectorAll('.psi-row .psi-add')).map((el) => el.getAttribute('aria-label')),
      rowButtons: Array.from(document.querySelectorAll('.psi-row .psi-row-main')).map((el) => el.getAttribute('aria-label')),
    };
  });
  assert.equal(audit.lang, 'en');
  assert.equal(audit.h1Count, 1, 'exactly one h1 in the document');
  assert.deepEqual(audit.unnamed, [], `every visible button needs an accessible name: ${JSON.stringify(audit.unnamed)}`);
  assert.equal(audit.unhiddenSvgCount, 0, `decorative SVGs should be aria-hidden: ${audit.unhiddenSvgCount}/${audit.svgCount}`);
  assert.ok(audit.buttons.every((b) => b.type === 'button'), 'non-submit buttons must declare type=button');
  assert.ok(audit.headingLevels.some((h) => h.startsWith('H2:Suggested tracks')), `section headings: ${JSON.stringify(audit.headingLevels)}`);
  assert.ok(audit.headingLevels.some((h) => h.startsWith('H2:Pick a playlist')), `section headings: ${JSON.stringify(audit.headingLevels)}`);
  assert.equal(audit.addLabels[0], 'Add Midnight City Lights by The Neon Harbour to playlist');
  assert.ok(audit.rowButtons[0].startsWith('Play demo of Midnight City Lights'));
  assertClean(diag);
});

test('37 slow: clicking the same row while its demo lookup is pending cancels playback and never fetches audio', async () => {
  await hReset('slow');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready', 12000);
  await waitRows(page, 12);

  await playRow(page, 'nav-1001');
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    const title = document.querySelector('#psi-player-title').textContent;
    return app.dataset.playState === 'loading' && title === 'Midnight City Lights';
  }, null, { timeout: 5000 });
  const loadingRow = await rowInfo(page, 'nav-1001');
  assert.equal(loadingRow.playState, 'loading');
  assert.ok(loadingRow.className.includes('is-loading'));
  assert.equal(loadingRow.mainAriaLabel, 'Cancel loading demo for Midnight City Lights by The Neon Harbour');

  await page.waitForTimeout(120);
  await playRow(page, 'nav-1001'); // second click on the same row cancels the pending lookup
  await waitPlay(page, 'idle');
  await page.waitForTimeout(1800); // past the 1.2 s slow demo lookup + audio window
  const info = await snapshotApp(page);
  assert.equal(info.playState, 'idle');
  assert.equal(info.playerHidden, true);
  assert.equal(info.audioSrc, '', 'a cancelled lookup must never attach an audio source');
  assert.equal(info.playerTitle, '');
  assert.equal(info.playerArtist, '');
  assert.ok(info.srStatus.includes('Playback cancelled.'), `sr status: ${info.srStatus}`);
  const row = await rowInfo(page, 'nav-1001');
  assert.equal(row.playState, 'idle');
  assert.equal(row.className.includes('is-loading'), false);
  assert.equal(row.mainAriaLabel, 'Play demo of Midnight City Lights by The Neon Harbour');
  const state = await hState();
  assert.equal(state.demo_calls.length, 1, 'the lookup was started once and then aborted');
  assert.equal(reqs(state, 'GET', '/api/recording_search/play/').length, 0, 'no audio stream may be requested for the cancelled row');
  assertClean(diag, {
    failed: [{ pathIncludes: '/api/demo' }],
  });
});

test('38 slow: an add that completes after switching playlists names the playlist it really appended to', async () => {
  await hReset('slow');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready', 12000);
  await waitRows(page, 12);

  await addRow(page, 'nav-1002');
  await page.waitForFunction(() => {
    const li = document.querySelector('.psi-row[data-item-id="nav-1002"]');
    return li && li.dataset.addState === 'pending';
  }, null, { timeout: 3000 });
  // switch playlists while the add is still in flight
  await selectPlaylist(page, 'pl-empty');
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    return app.dataset.queueState === 'empty' && app.dataset.playlistId === 'pl-empty';
  }, null, { timeout: 12000 });
  await page.waitForFunction(() => {
    return Array.from(document.querySelectorAll('#psi-toast-region .psi-toast')).some((node) => node.dataset.kind === 'success');
  }, null, { timeout: 8000 });
  await page.waitForTimeout(500);
  const info = await snapshotApp(page);
  assert.equal(info.selected, 'pl-empty');
  assert.equal(info.queueState, 'empty');
  assert.equal(info.summaryName, 'Sunday Morning Coffee');
  assert.equal(info.statTracks, '0', 'the newly viewed playlist count must stay untouched');
  assert.equal(info.rowCount, 0);
  const successToast = info.toasts.find((t) => t.kind === 'success');
  assert.ok(successToast, 'the in-flight add should still report success');
  assert.ok(successToast.text.includes('Added “Paper Planes Over Kyoto” to “Deep Focus Flow”'), `toast must name the playlist the song went to (Deep Focus Flow), got: ${successToast.text}`);
  assert.equal(successToast.text.includes('Sunday Morning Coffee'), false, 'toast must not name the playlist the user switched to');
  let state = await hState();
  assert.deepEqual(state.appends, [{ server: 'srv-home', playlist_id: 'pl-focus', item_ids: ['nav-1002'] }]);
  assert.equal(state.playlists['srv-home'].find((p) => p.id === 'pl-focus').track_ids.length, 43);
  assert.equal(state.playlists['srv-home'].find((p) => p.id === 'pl-empty').track_ids.length, 0);

  // switching back shows the real state: added song excluded, count/analyzed reflect the append
  await selectPlaylist(page, 'pl-focus');
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    return app.dataset.queueState === 'ready' && app.dataset.playlistId === 'pl-focus' && document.querySelectorAll('.psi-row').length === 12;
  }, null, { timeout: 15000 });
  await page.waitForTimeout(400);
  const back = await snapshotApp(page);
  assert.equal(back.summaryName, 'Deep Focus Flow');
  assert.equal(back.statTracks, '43');
  assert.equal(back.statAnalyzed, '39');
  assert.equal(back.rowIds.includes('nav-1002'), false, 'the song added while away is now a seed and excluded from suggestions');
  assert.equal(back.rowIds[0], 'nav-1001');
  state = await hState();
  assert.equal(state.appends.length, 1, 'switching back must not resend the add');
  assertClean(diag);
});

test('39 reduced motion: prefers-reduced-motion disables equalizer, toast, player and row animations', async () => {
  await hReset('normal');
  const { page, diag } = await openPage({ reducedMotion: 'reduce' });
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await playRow(page, 'nav-1001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });
  await addRow(page, 'nav-1002');
  await waitRowAdd(page, 'nav-1002', 'added');
  await page.waitForTimeout(450);
  const motion = await page.evaluate(() => {
    const pick = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return { selector, animationName: cs.animationName, animationDuration: cs.animationDuration };
    };
    return {
      mediaMatches: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      samples: [
        pick('#psi-player .psi-player-eq i'),
        pick('.psi-row[data-item-id="nav-1001"] .psi-eq i'),
        pick('.psi-row[data-item-id="nav-1001"]'),
        pick('.psi-player'),
        pick('#psi-toast-region .psi-toast'),
      ],
      playing: document.querySelector('#psi-app').dataset.playState,
      audioPaused: document.querySelector('#psi-audio').paused,
    };
  });
  assert.equal(motion.mediaMatches, true, 'emulation of prefers-reduced-motion: reduce must be active');
  for (const sample of motion.samples) {
    assert.ok(sample, 'expected motion sample element to exist');
    assert.equal(sample.animationName, 'none', `${sample.selector} must not animate under prefers-reduced-motion (got ${sample.animationName} ${sample.animationDuration})`);
  }
  assert.equal(motion.playing, 'playing', 'playback itself still works with reduced motion');
  assert.equal(motion.audioPaused, false);
  await shot(page, 'a11y-02-reduced-motion.png');
  assertClean(diag);
});

test('40 show more while playing: appended rows keep the playing row and playback, and a newly appended row can take over', async () => {
  await hReset('normal');
  const { page, diag } = await openPage();
  await gotoPlugin(page);
  await waitOptions(page, 5);
  await selectPlaylist(page, 'pl-focus');
  await waitQueue(page, 'ready');
  await waitRows(page, 12);
  await playRow(page, 'nav-1001');
  await waitPlay(page, 'playing');
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.15, null, { timeout: 10000 });
  const before = await snapshotApp(page);

  await page.locator('#psi-show-more').scrollIntoViewIfNeeded();
  await page.click('#psi-show-more');
  await page.waitForFunction(() => document.querySelectorAll('.psi-row').length === 20, null, { timeout: 15000 });
  await waitQueue(page, 'ready');
  await page.waitForTimeout(500);
  let info = await snapshotApp(page);
  assert.equal(info.rowCount, 20);
  assert.equal(info.playState, 'playing', 'appending more rows must not stop playback');
  assert.equal(info.playerTitle, 'Midnight City Lights');
  assert.equal(info.audioSrc, before.audioSrc, 'appending more rows must not reload the audio stream');
  assert.equal(info.audioPaused, false);
  assert.ok(info.audioCurrentTime > before.audioCurrentTime, 'playback position must keep advancing');
  let row = await rowInfo(page, 'nav-1001');
  assert.equal(row.playState, 'playing');
  assert.ok(row.className.includes('is-playing'));
  assert.equal(await page.evaluate(() => document.querySelectorAll('.psi-row.is-playing').length), 1, 'only the playing row is highlighted after appending');
  const appended = await rowInfo(page, 'nav-1020');
  assert.equal(appended.rank, '20');
  assert.equal(appended.playState, 'idle');
  assert.equal(appended.addState, 'idle');
  assert.equal(appended.addDisabled, false);
  let state = await hState();
  assert.equal(reqs(state, 'POST', '/api/demo').length, 1);
  assert.equal(reqs(state, 'GET', '/api/recording_search/play/').length, 1);

  // a row that only exists because of Show more can take over playback
  await playRow(page, 'nav-1020');
  await page.waitForFunction(() => {
    const app = document.querySelector('#psi-app');
    const title = document.querySelector('#psi-player-title').textContent;
    const audio = document.querySelector('#psi-audio');
    return app.dataset.playState === 'playing' && title === 'Last Train Home' && (audio.getAttribute('src') || '').includes('nav-1020');
  }, null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#psi-audio').currentTime > 0.05, null, { timeout: 10000 });
  row = await rowInfo(page, 'nav-1001');
  const newRow = await rowInfo(page, 'nav-1020');
  assert.equal(row.playState, 'idle');
  assert.equal(row.className.includes('is-playing'), false);
  assert.equal(newRow.playState, 'playing');
  assert.equal(newRow.mainAriaLabel, 'Pause demo of Last Train Home by The Lantern Society');
  assert.equal(await page.evaluate(() => document.querySelectorAll('.psi-row.is-playing').length), 1);
  info = await snapshotApp(page);
  assert.equal(info.playerArtist, 'The Lantern Society');
  state = await hState();
  assert.deepEqual(state.demo_calls.map((call) => call.item_ids[0]), ['nav-1001', 'nav-1020']);
  assertClean(diag);
});

test('41 providers: Jellyfin server lists its playlist, suggests and + appends through the Jellyfin backend', async () => {
  await runProviderFlow({
    serverId: 'srv-jellyfin',
    serverName: 'Cinema Jellyfin',
    playlistId: 'pl-jellyfin',
    playlistName: 'Cinema Favourites',
    itemId: 'jf-3001',
    itemTitle: 'Cinema Lights',
    backend: 'jellyfin',
    screenshot: 'provider-01-jellyfin-added.png',
  });
});

test('42 providers: Emby server lists its playlist, suggests and + appends through the Emby backend', async () => {
  await runProviderFlow({
    serverId: 'srv-emby',
    serverName: 'Studio Emby',
    playlistId: 'pl-emby',
    playlistName: 'Studio Sessions',
    itemId: 'em-4001',
    itemTitle: 'Studio Floor',
    backend: 'emby',
    screenshot: 'provider-02-emby-added.png',
  });
});

test('43 providers: Plex server lists its playlist, suggests and + appends through the Plex backend; Lyrion is rejected', async () => {
  await runProviderFlow({
    serverId: 'srv-plex',
    serverName: 'Attic Plex',
    playlistId: 'pl-plex',
    playlistName: 'Attic After Hours',
    itemId: 'px-5001',
    itemTitle: 'Attic Static',
    backend: 'plex',
    screenshot: 'provider-03-plex-added.png',
  });

  // The `providers` scenario also has an unsupported Lyrion row. The plugin API
  // must reject an explicit Lyrion selection with 400 unsupported_server.
  const rejected = await fetch(`${HARNESS}${PLUGIN_PATH}api/playlists?server=srv-lyrion`);
  assert.equal(rejected.status, 400, 'explicit Lyrion selection must be rejected');
  const rejection = await rejected.json();
  assert.equal(rejection.code, 'unsupported_server');
  assert.ok(String(rejection.error).includes('Lyrion is not supported'), `error: ${rejection.error}`);

  // And the page opened with ?server=srv-lyrion must not show or query Lyrion:
  // it falls back to the default supported server (Living Room, srv-home).
  const requestsBeforeFallback = (await hState()).requests.length;
  const fallback = await openPage();
  await fallback.page.goto(`${HARNESS}${PLUGIN_PATH}?server=srv-lyrion`, { waitUntil: 'domcontentloaded' });
  await waitReady(fallback.page);
  await waitOptions(fallback.page, 5);
  await fallback.page.waitForTimeout(250);
  const info = await fallback.page.evaluate(() => ({
    pillHidden: document.querySelector('#psi-server-pill').hidden,
    pillName: document.querySelector('#psi-server-name').textContent.trim(),
    appServerId: document.querySelector('#psi-app').dataset.serverId,
    options: Array.from(document.querySelector('#psi-playlist-select').options).map((o) => ({ value: o.value, text: o.textContent })),
    stored: localStorage.getItem('audiomuse_selected_server'),
  }));
  assert.equal(info.pillHidden, false);
  assert.equal(info.pillName, 'Living Room', 'unsupported Lyrion falls back to the default supported server');
  assert.equal(info.appServerId, 'srv-home');
  assert.equal(info.options.length, 5, 'only the default Navidrome playlists are listed, never Lyrion');
  assert.equal(info.options.some((o) => o.text.includes('Lyrion')), false);
  assert.equal(info.stored, null);
  const fallbackState = await hState();
  const fallbackPlaylistCalls = reqs(fallbackState, 'GET', '/api/playlists');
  assert.deepEqual(fallbackPlaylistCalls[fallbackPlaylistCalls.length - 1].query, { server: 'srv-home' });
  const fallbackPageRequests = fallbackState.requests.slice(requestsBeforeFallback);
  const fallbackApiRequests = fallbackPageRequests.filter((r) => r.path.includes('/plugins/playlist_suggestions/api/'));
  assert.equal(fallbackApiRequests.some((r) => JSON.stringify(r).includes('srv-lyrion')), false, 'the fallback page must not query the plugin API with srv-lyrion');
  assert.deepEqual(fallbackApiRequests.map((r) => r.query), [{ server: 'srv-home' }]);
  assertClean(fallback.diag);
});

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  if (!RUN_URL) {
    const info = await startHarness();
    console.log(`[harness] ${HARNESS} (real_plugin=${info.real_plugin}, scenario=${info.scenario})`);
    console.log(`[harness] plugin source -> ${info.plugin_file || 'unknown'}`);
    console.log(`[harness] core root -> ${info.core_root || CORE_ROOT}`);
  } else {
    const info = await health();
    if (!info || !info.ok) throw new Error(`--url given but ${HARNESS}/__harness/health is not answering`);
    console.log(`[harness] using running harness at ${HARNESS}`);
  }
  const selected = tests.filter((entry) => !FILTER || entry.name.toLowerCase().includes(FILTER));
  console.log(`[setup] running ${selected.length}/${tests.length} browser tests with Edge at ${EDGE_PATH}`);
  console.log(`[setup] artifacts -> ${ARTIFACTS}`);
  console.log(`[setup] python -> ${RUN_URL ? 'n/a (external harness)' : resolvePython()}`);
  console.log(`[setup] plugin repo -> ${REPO_ROOT}`);
  console.log(`[setup] core root -> ${CORE_ROOT}${RUN_URL ? ' (external harness; not spawned)' : ''}`);
  browser = await chromium.launch({
    executablePath: EDGE_PATH,
    headless: !HEADED,
    // No autoplay override: every play in the suite is triggered by a real
    // click / Enter / Space keypress, exactly like a user, and must succeed
    // under the browser's default autoplay policy.
    args: ['--disable-background-timer-throttling'],
  });
  const started = Date.now();
  let failed = 0;
  for (const entry of selected) {
    const t0 = Date.now();
    try {
      await entry.fn();
      const ms = Date.now() - t0;
      results.push({ name: entry.name, status: 'passed', ms });
      console.log(`  PASS  ${entry.name}  (${ms} ms)`);
    } catch (error) {
      failed += 1;
      const ms = Date.now() - t0;
      const message = error && error.message ? error.message : String(error);
      results.push({ name: entry.name, status: 'failed', ms, error: message, stack: error && error.stack ? String(error.stack).split('\n').slice(0, 8).join('\n') : '' });
      console.log(`  FAIL  ${entry.name}  (${ms} ms)`);
      console.log(`        ${message.split('\n').join('\n        ')}`);
      for (const context of activeContexts.splice(0)) {
        try {
          const pages = context.pages();
          if (pages[0]) {
            const failShot = path.join(ARTIFACTS, `_fail-${results.length}-${entry.name.split(':')[0].replace(/[^a-z0-9-]/gi, '_')}.png`);
            await pages[0].screenshot({ path: failShot, fullPage: false }).catch(() => {});
            console.log(`        screenshot: ${failShot}`);
          }
        } catch (err) { /* ignore */ }
        await context.close().catch(() => {});
      }
    } finally {
      for (const context of activeContexts.splice(0)) {
        await context.close().catch(() => {});
      }
    }
  }
  await browser.close().catch(() => {});
  browser = null;
  const totalMs = Date.now() - started;
  if (!RUN_URL) stopHarness();
  const report = {
    at: new Date().toISOString(),
    harness: HARNESS,
    pluginRepo: REPO_ROOT,
    harnessPath: HARNESS_PATH,
    coreRoot: CORE_ROOT,
    edge: EDGE_PATH,
    artifacts: ARTIFACTS,
    durationMs: totalMs,
    durationSeconds: Number((totalMs / 1000).toFixed(1)),
    total: selected.length,
    passed: selected.length - failed,
    failed,
    ...productionFingerprint(),
    results,
    screenshots: savedShots,
  };
  fs.writeFileSync(path.join(ARTIFACTS, 'ui-test-report.json'), JSON.stringify(report, null, 2));
  console.log(`\n${selected.length - failed}/${selected.length} passed in ${(totalMs / 1000).toFixed(1)} s; report: ${path.join(ARTIFACTS, 'ui-test-report.json')}`);
  if (failed > 0 && harnessLog.length) {
    console.log('\n--- last harness output ---\n' + harnessLog.join('').split('\n').slice(-25).join('\n'));
  }
  process.exitCode = failed > 0 ? 1 : 0;
}

process.on('SIGINT', () => {
  stopHarness();
  process.exit(130);
});

main().catch((error) => {
  console.error('RUNNER ERROR:', error && error.stack ? error.stack : error);
  if (harnessLog.length) console.error('--- harness output ---\n' + harnessLog.join(''));
  stopHarness();
  process.exit(2);
});
