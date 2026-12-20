/* AudioMuse-AI - Playlist Suggestions plugin front-end.
 *
 * Vanilla, strict-mode IIFE. No external libraries, no innerHTML: every dynamic
 * string from the backend is written with textContent, rows/toasts are cloned
 * from inert <template> elements in playlist_suggestions.html.
 *
 * Responsibilities:
 *   - playlist chooser (load, refresh, restore, auto-select, server scoping)
 *   - ranked suggestion queue (skeleton, error, empty states, show more, refresh)
 *   - audition player over one shared <audio> (demo lookup, opening-preview
 *     fallback, pause/resume/stop, autoplay rejection, stale-response guards)
 *   - idempotent add-to-playlist with independent pending/added/error per row
 *   - polite live announcements + dismissible toasts
 */
(function () {
    'use strict';

    var root = document.getElementById('psi-app');
    if (!root) {
        return;
    }

    var PLAYER_ACTIVE_CLASS = 'psi-player-active';
    var STORAGE_PREFIX = 'audiomuse_psi_selected_playlist::';
    var SERVER_STORAGE_KEY = 'audiomuse_selected_server';
    var EMPTY_REASONS = ['empty_playlist', 'no_analysis', 'no_candidates'];

    /* ------------------------------------------------------------------ */
    /* Small utilities                                                     */
    /* ------------------------------------------------------------------ */

    function byId(id) {
        return document.getElementById(id);
    }

    function finiteNumber(value) {
        if (typeof value === 'number') {
            return Number.isFinite(value) ? value : null;
        }
        if (typeof value === 'string' && value.trim() !== '') {
            var parsed = Number(value);
            return Number.isFinite(parsed) ? parsed : null;
        }
        return null;
    }

    function countOrNull(value) {
        var number = finiteNumber(value);
        if (number === null) {
            return null;
        }
        return Math.max(0, Math.round(number));
    }

    function clampInt(value, fallback, minimum, maximum) {
        var number = finiteNumber(value);
        if (number === null) {
            return fallback;
        }
        return Math.max(minimum, Math.min(maximum, Math.round(number)));
    }

    function roundTo(value, digits) {
        var factor = Math.pow(10, digits);
        return Math.round(value * factor) / factor;
    }

    function textOr(value, fallback) {
        if (typeof value === 'string') {
            var trimmed = value.trim();
            return trimmed || fallback;
        }
        if (typeof value === 'number' && Number.isFinite(value)) {
            return String(value);
        }
        return fallback;
    }

    function pad2(number) {
        return String(number).padStart(2, '0');
    }

    function capitalizeFirst(value) {
        if (!value) {
            return value;
        }
        return value.charAt(0).toUpperCase() + value.slice(1);
    }

    function cloneTemplate(template) {
        if (!template || !template.content || !template.content.firstElementChild) {
            return null;
        }
        return template.content.firstElementChild.cloneNode(true);
    }

    function prefersReducedMotion() {
        try {
            return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
        } catch (error) {
            return false;
        }
    }

    function readStorage(key) {
        try {
            return window.localStorage.getItem(key);
        } catch (error) {
            return null;
        }
    }

    function writeStorage(key, value) {
        try {
            if (value === null || value === undefined) {
                window.localStorage.removeItem(key);
            } else {
                window.localStorage.setItem(key, String(value));
            }
        } catch (error) {
            /* Storage can be unavailable (private mode); persistence is optional. */
        }
    }

    /* ------------------------------------------------------------------ */
    /* DOM references                                                      */
    /* ------------------------------------------------------------------ */

    var els = {
        app: root,
        select: byId('psi-playlist-select'),
        refreshPlaylists: byId('psi-refresh-playlists'),
        playlistLoading: byId('psi-playlist-loading'),
        playlistEmpty: byId('psi-playlist-empty'),
        playlistError: byId('psi-playlist-error'),
        playlistErrorText: byId('psi-playlist-error-text'),
        playlistRetry: byId('psi-playlist-retry'),
        serverPill: byId('psi-server-pill'),
        serverName: byId('psi-server-name'),
        idle: byId('psi-idle'),
        summary: byId('psi-summary'),
        summaryName: byId('psi-summary-name'),
        statTracks: byId('psi-stat-tracks'),
        statAnalyzed: byId('psi-stat-analyzed'),
        refreshSuggestions: byId('psi-refresh-suggestions'),
        queuePanel: byId('psi-queue-panel'),
        queueCount: byId('psi-queue-count'),
        skeleton: byId('psi-skeleton'),
        queueError: byId('psi-queue-error'),
        queueErrorText: byId('psi-queue-error-text'),
        queueRetry: byId('psi-queue-retry'),
        queueEmpty: byId('psi-queue-empty'),
        emptyTitle: byId('psi-empty-title'),
        emptyText: byId('psi-empty-text'),
        emptyDetail: byId('psi-empty-detail'),
        emptyRefresh: byId('psi-empty-refresh'),
        emptyChoose: byId('psi-empty-choose'),
        list: byId('psi-suggestions-list'),
        queueFoot: byId('psi-queue-foot'),
        queueFootNote: byId('psi-queue-foot-note'),
        showMore: byId('psi-show-more'),
        audio: byId('psi-audio'),
        player: byId('psi-player'),
        playerTitle: byId('psi-player-title'),
        playerArtist: byId('psi-player-artist'),
        playerKind: byId('psi-player-kind'),
        playerToggle: byId('psi-player-toggle'),
        playerStop: byId('psi-player-stop'),
        playerElapsed: byId('psi-player-elapsed'),
        playerTotal: byId('psi-player-total'),
        playerProgress: byId('psi-player-progress'),
        playerFill: byId('psi-player-fill'),
        toastRegion: byId('psi-toast-region'),
        srStatus: byId('psi-sr-status'),
        tplRow: byId('psi-tpl-row'),
        tplToast: byId('psi-tpl-toast'),
        tplChipTempo: byId('psi-tpl-chip-tempo'),
        tplChipEnergy: byId('psi-tpl-chip-energy'),
        tplChipKey: byId('psi-tpl-chip-key')
    };

    if (!els.select || !els.audio || !els.player || !els.tplRow || !els.tplToast) {
        return;
    }

    /* ------------------------------------------------------------------ */
    /* Config, server context, state                                       */
    /* ------------------------------------------------------------------ */

    function readConfig() {
        var raw = {};
        var node = byId('psi-config');
        if (node) {
            try {
                raw = JSON.parse(node.textContent || '{}');
            } catch (error) {
                raw = {};
            }
        }
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            raw = {};
        }
        var pluginBase = typeof raw.pluginBase === 'string' && raw.pluginBase.trim()
            ? raw.pluginBase.trim().replace(/\/+$/, '')
            : '/plugins/playlist_suggestions';
        var maxLimit = clampInt(raw.maxLimit, 50, 1, 200);
        var defaultLimit = clampInt(raw.defaultLimit, 12, 1, maxLimit);
        var fallbackRaw = finiteNumber(raw.fallbackSeconds);
        var fallbackSeconds = fallbackRaw !== null && fallbackRaw > 0 ? Math.min(600, fallbackRaw) : 30;
        return {
            pluginBase: pluginBase,
            playlistsUrl: typeof raw.playlistsUrl === 'string' && raw.playlistsUrl ? raw.playlistsUrl : pluginBase + '/api/playlists',
            suggestionsUrl: typeof raw.suggestionsUrl === 'string' && raw.suggestionsUrl ? raw.suggestionsUrl : pluginBase + '/api/suggestions',
            addUrl: typeof raw.addUrl === 'string' && raw.addUrl ? raw.addUrl : pluginBase + '/api/add',
            audioPlayUrl: typeof raw.audioPlayUrl === 'string' && raw.audioPlayUrl ? raw.audioPlayUrl : '/api/recording_search/play/',
            demoUrl: typeof raw.demoUrl === 'string' && raw.demoUrl ? raw.demoUrl : '/api/demo',
            serverId: raw.serverId === undefined ? null : raw.serverId,
            serverName: typeof raw.serverName === 'string' ? raw.serverName : '',
            multiServer: raw.multiServer === true,
            servers: Array.isArray(raw.servers) ? raw.servers : [],
            neuralEnabled: raw.neuralEnabled === true,
            fallbackSeconds: fallbackSeconds,
            defaultLimit: defaultLimit,
            maxLimit: maxLimit,
            step: Math.max(1, defaultLimit)
        };
    }

    /* The sidebar picker stores its choice in localStorage and reloads, so the
       server-rendered `serverId` may not be the one the user picked. Prefer the
       stored server when it matches an entry in psi_config.servers. */
    function resolveServerContext(config) {
        var servers = [];
        if (Array.isArray(config.servers)) {
            config.servers.forEach(function (entry) {
                if (entry && entry.id !== null && entry.id !== undefined && entry.id !== '') {
                    servers.push(entry);
                }
            });
        }
        var storedId = readStorage(SERVER_STORAGE_KEY);
        var chosen = null;
        if (storedId !== null && storedId !== '') {
            for (var i = 0; i < servers.length; i += 1) {
                if (String(servers[i].id) === String(storedId)) {
                    chosen = servers[i];
                    break;
                }
            }
        }
        var id = null;
        var name = '';
        if (chosen) {
            id = chosen.id;
            name = textOr(chosen.name, '');
        } else if (config.serverId !== null && config.serverId !== undefined && config.serverId !== '') {
            id = config.serverId;
            for (var j = 0; j < servers.length; j += 1) {
                if (String(servers[j].id) === String(id)) {
                    name = textOr(servers[j].name, '');
                    break;
                }
            }
        }
        if (!name) {
            name = textOr(config.serverName, '');
        }
        if (id === null || id === undefined || id === '') {
            id = null;
        }
        return { id: id, name: name || 'your Navidrome server' };
    }

    var config = readConfig();
    var context = resolveServerContext(config);

    var state = {
        cfg: config,
        serverId: context.id,
        serverName: context.name,
        serverKey: context.id === null ? 'default' : String(context.id),
        playlists: [],
        playlistsLoaded: false,
        playlistsLoading: false,
        playlistsError: '',
        playlistsAbort: null,
        playlistsSeq: 0,
        selectedValue: '',
        selectedPlaylist: null,
        limit: config.defaultLimit,
        suggestionsRequestedLimit: config.defaultLimit,
        suggestions: [],
        hasMore: false,
        suggestionsBusy: false,
        suggestionsMode: null,
        suggestionsAbort: null,
        suggestionsSeq: 0,
        queueState: 'idle',
        queueReason: '',
        queueError: '',
        trackCount: null,
        analyzedCount: null,
        playlistData: null,
        addStates: new Map(),
        addEpoch: 0
    };

    var play = {
        token: 0,
        itemId: null,
        current: null,
        phase: 'idle',
        kind: null,
        start: 0,
        seconds: 0,
        startedOnce: false,
        controller: null,
        lookup: new Map(),
        audioReady: false
    };

    var rows = new Map();
    var toastTimers = new Map();

    function hasServer() {
        return state.serverId !== null && state.serverId !== undefined && state.serverId !== '';
    }

    function storageKey() {
        return STORAGE_PREFIX + state.serverKey;
    }

    function addKey(playlistKey, itemId) {
        return playlistKey + '\u0000' + itemId;
    }

    function hasPendingAdds(playlistKey) {
        var prefix = playlistKey + '\u0000';
        var pending = false;
        state.addStates.forEach(function (value, key) {
            if (value === 'pending' && key.indexOf(prefix) === 0) {
                pending = true;
            }
        });
        return pending;
    }

    /* Merge a server-reported playlist size with the locally tracked one.
       Two backend shapes are supported:
       - track_count_confirmed === true: serverCount is an authoritative
         post-append re-read, so it already includes this append (and any
         concurrent ones that landed before the re-read). Take max(base, server)
         and never add a local +1 on top.
       - unconfirmed / old backends: the response carries "size before this
         append + 1", so concurrent adds can both report 43 for a 42-track
         playlist even though both landed. Count our own confirmed append
         first, then let a larger server count win. */
    function mergeTrackCount(current, serverCount, addedNow, confirmed) {
        var base = current === null || current === undefined ? null : Number(current);
        if (base !== null && !Number.isFinite(base)) {
            base = null;
        }
        if (serverCount !== null && serverCount !== undefined) {
            if (base === null) {
                return serverCount;
            }
            if (confirmed === true) {
                return Math.max(base, serverCount);
            }
            return Math.max(base + (addedNow ? 1 : 0), serverCount);
        }
        if (addedNow) {
            return (base === null ? 0 : base) + 1;
        }
        return base;
    }

    /* ------------------------------------------------------------------ */
    /* Requests & errors                                                   */
    /* ------------------------------------------------------------------ */

    function buildUrl(base, params) {
        var url;
        try {
            url = new URL(base, window.location.href);
        } catch (error) {
            return null;
        }
        if (params) {
            Object.keys(params).forEach(function (key) {
                var value = params[key];
                if (value !== null && value !== undefined && value !== '') {
                    url.searchParams.set(key, String(value));
                }
            });
        }
        return url.toString();
    }

    async function readJson(response) {
        if (!response || typeof response.json !== 'function') {
            return null;
        }
        try {
            return await response.json();
        } catch (error) {
            return null;
        }
    }

    function apiErrorText(data, status) {
        if (data && typeof data === 'object') {
            if (typeof data.error === 'string' && data.error.trim()) {
                return data.error.trim();
            }
            if (typeof data.message === 'string' && data.message.trim()) {
                return data.message.trim();
            }
        }
        if (status === 0) {
            return 'We couldn’t reach the server. Check your connection and try again.';
        }
        return 'The server returned an error (HTTP ' + status + '). Please try again.';
    }

    function networkErrorText() {
        return 'We couldn’t reach the server. Check your connection and try again.';
    }

    /* ------------------------------------------------------------------ */
    /* Live region, toasts & root data attributes                          */
    /* ------------------------------------------------------------------ */

    function announce(message) {
        if (!els.srStatus || !message) {
            return;
        }
        els.srStatus.textContent = message;
    }

    function clearToastTimer(node) {
        var timer = toastTimers.get(node);
        if (timer) {
            window.clearTimeout(timer);
            toastTimers.delete(node);
        }
    }

    function removeToast(node) {
        clearToastTimer(node);
        if (!node || !node.parentNode || node.classList.contains('is-leaving')) {
            return;
        }
        node.classList.add('is-leaving');
        window.setTimeout(function () {
            if (node.parentNode) {
                node.parentNode.removeChild(node);
            }
        }, 200);
    }

    function showToast(kind, message) {
        if (!els.toastRegion) {
            return null;
        }
        while (els.toastRegion.children.length >= 4) {
            var oldest = els.toastRegion.firstElementChild;
            clearToastTimer(oldest);
            els.toastRegion.removeChild(oldest);
        }
        var node = cloneTemplate(els.tplToast);
        if (!node) {
            return null;
        }
        node.setAttribute('data-kind', kind === 'error' ? 'error' : 'success');
        var textNode = node.querySelector('.psi-toast-text');
        if (textNode) {
            textNode.textContent = message;
        }
        var closeBtn = node.querySelector('.psi-toast-close');
        if (closeBtn) {
            closeBtn.addEventListener('click', function () {
                removeToast(node);
            });
        }
        els.toastRegion.appendChild(node);
        var timer = window.setTimeout(function () {
            removeToast(node);
        }, kind === 'error' ? 9000 : 5200);
        toastTimers.set(node, timer);
        return node;
    }

    function syncRoot() {
        root.dataset.queueState = state.queueState;
        root.dataset.queueReason = state.queueReason || '';
        root.dataset.playState = play.phase;
        root.dataset.playlistId = state.selectedValue || '';
        root.dataset.serverId = hasServer() ? String(state.serverId) : '';
        root.classList.toggle(PLAYER_ACTIVE_CLASS, play.phase !== 'idle');
        if (els.queuePanel) {
            els.queuePanel.dataset.state = state.queueState;
        }
    }

    function renderServerPill() {
        if (!els.serverPill) {
            return;
        }
        if (config.multiServer) {
            els.serverPill.hidden = false;
            if (els.serverName) {
                els.serverName.textContent = state.serverName || 'Selected server';
            }
            els.serverPill.title = 'Playlists and suggestions are scoped to ' + (state.serverName || 'the selected Navidrome server');
        } else {
            els.serverPill.hidden = true;
        }
    }

    /* ------------------------------------------------------------------ */
    /* Playlist chooser                                                    */
    /* ------------------------------------------------------------------ */

    function renderPlaylistChrome() {
        var loading = state.playlistsLoading;
        var hasOptions = state.playlists.length > 0;
        var showError = !loading && !!state.playlistsError && !hasOptions;
        var showEmpty = !loading && !state.playlistsError && state.playlistsLoaded && !hasOptions;

        els.refreshPlaylists.disabled = loading;
        els.refreshPlaylists.setAttribute('aria-busy', loading ? 'true' : 'false');
        els.refreshPlaylists.title = loading ? 'Refreshing playlists…' : 'Reload the playlist list from your Navidrome server';
        els.select.disabled = loading || !hasOptions;
        els.playlistLoading.hidden = !(loading && !hasOptions);
        els.playlistEmpty.hidden = !showEmpty;
        els.playlistError.hidden = !showError;
        if (showError) {
            els.playlistErrorText.textContent = state.playlistsError;
        }
        els.select.classList.toggle('is-placeholder', els.select.value === '');
    }

    function normalizePlaylists(list) {
        var out = [];
        var seen = new Set();
        (Array.isArray(list) ? list : []).forEach(function (raw) {
            if (!raw || typeof raw !== 'object') {
                return;
            }
            var id = raw.id;
            if (id === null || id === undefined || id === '') {
                return;
            }
            var key = String(id);
            if (seen.has(key)) {
                return;
            }
            seen.add(key);
            out.push({
                id: id,
                name: textOr(raw.name, 'Untitled playlist'),
                track_count: countOrNull(raw.track_count)
            });
        });
        return out;
    }

    function populatePlaylistOptions() {
        var select = els.select;
        var previous = select.value || state.selectedValue;
        select.textContent = '';
        var placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = 'Choose a playlist...';
        select.appendChild(placeholder);
        state.playlists.forEach(function (playlist) {
            var option = document.createElement('option');
            option.value = String(playlist.id);
            option.textContent = playlist.name;
            select.appendChild(option);
        });
        var keep = previous && state.playlists.some(function (playlist) {
            return String(playlist.id) === String(previous);
        });
        select.value = keep ? String(previous) : '';
        select.classList.toggle('is-placeholder', select.value === '');
    }

    function applyServerFromResponse(server) {
        if (!server || typeof server !== 'object') {
            return;
        }
        var matches = state.serverId === null
            || server.id === undefined
            || server.id === null
            || String(server.id) === String(state.serverId);
        if (!matches) {
            return;
        }
        var name = textOr(server.name, '');
        if (name && name !== state.serverName) {
            state.serverName = name;
            renderServerPill();
        }
    }

    function pickAutoPlaylist() {
        var raw = readStorage(storageKey());
        if (raw !== null && raw !== '') {
            var saved = null;
            state.playlists.forEach(function (playlist) {
                if (!saved && String(playlist.id) === String(raw)) {
                    saved = playlist;
                }
            });
            if (saved) {
                return saved;
            }
        }
        if (state.playlists.length === 1) {
            return state.playlists[0];
        }
        return null;
    }

    async function loadPlaylists(reason) {
        if (state.playlistsLoading) {
            return;
        }
        state.playlistsLoading = true;
        state.playlistsError = '';
        if (state.playlistsAbort) {
            var previousController = state.playlistsAbort;
            state.playlistsAbort = null;
            try {
                previousController.abort();
            } catch (error) { /* already aborted */ }
        }
        var controller = new AbortController();
        state.playlistsAbort = controller;
        var seq = ++state.playlistsSeq;
        renderPlaylistChrome();

        var url = buildUrl(state.cfg.playlistsUrl, { server: hasServer() ? state.serverId : null });
        var response = null;
        var data = null;
        var failure = '';
        try {
            response = await fetch(url, {
                method: 'GET',
                headers: { 'Accept': 'application/json' },
                signal: controller.signal
            });
            data = await readJson(response);
        } catch (error) {
            if (error && error.name === 'AbortError') {
                return;
            }
            if (seq !== state.playlistsSeq) {
                return;
            }
            failure = networkErrorText();
        }
        if (seq !== state.playlistsSeq) {
            return;
        }
        state.playlistsAbort = null;
        state.playlistsLoading = false;
        if (!failure) {
            if (!response || !response.ok) {
                failure = apiErrorText(data, response ? response.status : 0);
            } else if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.playlists)) {
                failure = 'The server sent an unexpected playlist list. Please try again.';
            }
        }
        if (failure) {
            if (state.playlists.length > 0) {
                /* Keep the list the user already has; surface the failure as a toast. */
                state.playlistsError = '';
                renderPlaylistChrome();
                showToast('error', 'Couldn’t refresh playlists. ' + failure);
            } else {
                state.playlistsError = failure;
                renderPlaylistChrome();
            }
            return;
        }
        state.playlists = normalizePlaylists(data.playlists);
        state.playlistsLoaded = true;
        state.playlistsError = '';
        applyServerFromResponse(data.server);
        populatePlaylistOptions();
        renderPlaylistChrome();
        reconcileAfterPlaylists(reason);
    }

    async function reconcileAfterPlaylists() {
        var wanted = state.selectedValue;
        if (wanted) {
            var existing = null;
            state.playlists.forEach(function (playlist) {
                if (!existing && String(playlist.id) === wanted) {
                    existing = playlist;
                }
            });
            if (existing) {
                state.selectedPlaylist = existing;
                if (existing.track_count !== null && !hasPendingAdds(wanted)) {
                    state.trackCount = existing.track_count;
                }
                if (state.playlistData) {
                    state.playlistData.name = existing.name;
                }
                els.select.value = wanted;
                els.select.classList.toggle('is-placeholder', false);
                renderSummary();
                renderPlaylistChrome();
                syncRoot();
                return;
            }
            /* The previously selected playlist no longer exists. */
            resetWorkspaceToIdle();
            writeStorage(storageKey(), null);
        }
        var auto = pickAutoPlaylist();
        if (auto) {
            selectPlaylist(auto, { persist: true });
            return;
        }
        els.select.value = '';
        els.select.classList.toggle('is-placeholder', true);
        renderPlaylistChrome();
        syncRoot();
    }

    function resetWorkspaceToIdle() {
        stopPlayback('');
        cancelSuggestions();
        state.selectedValue = '';
        state.selectedPlaylist = null;
        state.suggestions = [];
        state.hasMore = false;
        state.limit = state.cfg.defaultLimit;
        state.suggestionsRequestedLimit = state.cfg.defaultLimit;
        state.queueState = 'idle';
        state.queueReason = '';
        state.queueError = '';
        state.analyzedCount = null;
        state.trackCount = null;
        state.playlistData = null;
        state.suggestionsBusy = false;
        state.suggestionsMode = null;
        if (els.select) {
            els.select.value = '';
            els.select.classList.add('is-placeholder');
        }
        showIdleView();
        syncRoot();
    }

    function onSelectChange() {
        var value = els.select.value;
        if (!value) {
            writeStorage(storageKey(), null);
            resetWorkspaceToIdle();
            els.select.classList.add('is-placeholder');
            return;
        }
        var playlist = null;
        state.playlists.forEach(function (entry) {
            if (!playlist && String(entry.id) === value) {
                playlist = entry;
            }
        });
        if (!playlist) {
            resetWorkspaceToIdle();
            return;
        }
        selectPlaylist(playlist, { persist: true });
    }

    function onRefreshPlaylists() {
        loadPlaylists('refresh');
    }

    function selectPlaylist(playlist, options) {
        var opts = options || {};
        var value = String(playlist.id);
        var changed = state.selectedValue !== value;
        if (changed) {
            stopPlayback('');
            cancelSuggestions();
            state.suggestions = [];
            state.hasMore = false;
            state.limit = state.cfg.defaultLimit;
            state.suggestionsRequestedLimit = state.cfg.defaultLimit;
            state.queueError = '';
            state.analyzedCount = null;
            state.playlistData = null;
            state.trackCount = countOrNull(playlist.track_count);
            state.queueReason = '';
        }
        state.selectedValue = value;
        state.selectedPlaylist = playlist;
        if (opts.persist !== false) {
            writeStorage(storageKey(), value);
        }
        els.select.value = value;
        els.select.classList.toggle('is-placeholder', false);
        showWorkspace();
        renderPlaylistChrome();
        syncRoot();
        loadSuggestions({ mode: 'initial' });
    }

    function showWorkspace() {
        els.idle.hidden = true;
        els.summary.hidden = false;
        els.queuePanel.hidden = false;
        els.queueErrorText.textContent = '';
        renderSummary();
    }

    function showIdleView() {
        clearRowRefs();
        els.list.textContent = '';
        els.idle.hidden = false;
        els.summary.hidden = true;
        els.queuePanel.hidden = true;
        els.queuePanel.dataset.state = 'idle';
        els.skeleton.hidden = true;
        els.queueError.hidden = true;
        els.queueEmpty.hidden = true;
        els.list.hidden = true;
        els.queueFoot.hidden = true;
        els.queueCount.hidden = true;
        els.showMore.hidden = true;
        els.refreshSuggestions.disabled = false;
        els.refreshSuggestions.setAttribute('aria-busy', 'false');
        els.showMore.disabled = false;
        els.showMore.setAttribute('aria-busy', 'false');
        els.queueFootNote.textContent = '';
    }

    /* ------------------------------------------------------------------ */
    /* Summary                                                             */
    /* ------------------------------------------------------------------ */

    function renderSummary() {
        var playlist = state.selectedPlaylist;
        if (!playlist) {
            return;
        }
        var name = state.playlistData && state.playlistData.name
            ? state.playlistData.name
            : (playlist.name || 'Untitled playlist');
        els.summaryName.textContent = name;
        els.statTracks.textContent = state.trackCount === null || state.trackCount === undefined
            ? '—'
            : String(state.trackCount);
        var analyzed = state.analyzedCount;
        var analyzedText;
        if (analyzed === null || analyzed === undefined) {
            analyzedText = state.queueState === 'loading' ? '…' : '—';
        } else {
            analyzedText = String(analyzed);
        }
        els.statAnalyzed.textContent = analyzedText;
    }

    /* ------------------------------------------------------------------ */
    /* Suggestion rows                                                     */
    /* ------------------------------------------------------------------ */

    function fitPercent(raw) {
        var number = finiteNumber(raw);
        if (number === null) {
            return null;
        }
        var percent;
        if (number >= -1 && number <= 1) {
            percent = number * 100;
        } else if (number > 1) {
            /* Tolerate a backend that already sends 0-100 percentages. */
            percent = number;
        } else {
            percent = 0;
        }
        return Math.max(0, Math.min(100, Math.round(percent)));
    }

    function fitTier(percent) {
        if (percent === null) {
            return 'unknown';
        }
        if (percent >= 75) {
            return 'high';
        }
        if (percent >= 50) {
            return 'mid';
        }
        return 'low';
    }

    function formatFitTooltip(raw, percent) {
        if (percent === null) {
            return 'Fit score unavailable';
        }
        if (raw !== null && raw >= -1 && raw <= 1) {
            return percent + '% fit · average cosine similarity ' + String(roundTo(raw, 4));
        }
        return percent + '% fit';
    }

    function normalizeSuggestion(raw, id) {
        return {
            item_id: id,
            title: textOr(raw.title, 'Unknown title'),
            artist: textOr(raw.artist !== undefined && raw.artist !== null ? raw.artist : raw.author, 'Unknown artist'),
            album: textOr(raw.album, ''),
            tempo: raw.tempo,
            energy: raw.energy,
            key: raw.key,
            scale: raw.scale,
            fit: raw.fit
        };
    }

    function buildChips(item, container) {
        container.textContent = '';

        var tempo = finiteNumber(item.tempo);
        if (tempo !== null && tempo > 0) {
            var tempoNode = cloneTemplate(els.tplChipTempo);
            if (tempoNode) {
                tempoNode.querySelector('.psi-chip-text').textContent = Math.round(tempo) + ' BPM';
                tempoNode.title = 'Tempo: ' + Math.round(tempo) + ' BPM';
                container.appendChild(tempoNode);
            }
        }

        var energy = finiteNumber(item.energy);
        if (energy !== null && energy >= 0) {
            var energyNode = cloneTemplate(els.tplChipEnergy);
            if (energyNode) {
                var energyText;
                var energyTitle;
                if (energy <= 1) {
                    var fixed = (Math.round(energy * 100) / 100).toFixed(2);
                    energyText = 'Energy ' + fixed;
                    energyTitle = 'Energy ' + fixed + ' (0–1 scale)';
                } else {
                    energyText = 'Energy ' + Math.round(energy);
                    energyTitle = 'Energy ' + Math.round(energy);
                }
                energyNode.querySelector('.psi-chip-text').textContent = energyText;
                energyNode.title = energyTitle;
                container.appendChild(energyNode);
            }
        }

        var keyRaw = textOr(item.key, '');
        var scaleRaw = textOr(item.scale, '');
        var keyText = '';
        if (keyRaw && scaleRaw) {
            keyText = keyRaw.toLowerCase().indexOf(scaleRaw.toLowerCase()) !== -1
                ? keyRaw
                : keyRaw + ' ' + scaleRaw;
        } else if (keyRaw) {
            keyText = keyRaw;
        } else if (scaleRaw) {
            keyText = capitalizeFirst(scaleRaw);
        }
        if (keyText) {
            var keyNode = cloneTemplate(els.tplChipKey);
            if (keyNode) {
                keyNode.querySelector('.psi-chip-text').textContent = keyText;
                keyNode.title = 'Musical key: ' + keyText;
                container.appendChild(keyNode);
            }
        }
    }

    function playNoun(itemId) {
        var cached = play.lookup.get(String(itemId));
        return cached && cached.kind === 'preview' ? 'opening preview' : 'demo';
    }

    function playAriaLabel(item, phase) {
        var noun = playNoun(item.item_id);
        var subject = item.title + ' by ' + item.artist;
        if (phase === 'playing') {
            return 'Pause ' + noun + ' of ' + subject;
        }
        if (phase === 'paused') {
            return 'Resume ' + noun + ' of ' + subject;
        }
        if (phase === 'loading') {
            return 'Cancel loading ' + noun + ' for ' + subject;
        }
        return 'Play ' + noun + ' of ' + subject;
    }

    function refreshRowPlayUi(itemId, phase) {
        var ref = rows.get(String(itemId));
        if (!ref) {
            return;
        }
        var li = ref.li;
        li.dataset.playState = phase;
        li.classList.toggle('is-playing', phase === 'playing');
        li.classList.toggle('is-loading', phase === 'loading');
        li.classList.toggle('is-paused', phase === 'paused');
        ref.main.setAttribute('aria-label', playAriaLabel(ref.item, phase));
    }

    function resetAllRowPlayStates() {
        rows.forEach(function (ref, id) {
            refreshRowPlayUi(id, 'idle');
        });
    }

    function setRowPlayState(itemId, phase) {
        refreshRowPlayUi(itemId, phase);
    }

    function setRowAddState(itemId, addState) {
        var ref = rows.get(String(itemId));
        if (!ref) {
            return;
        }
        var li = ref.li;
        var button = ref.addBtn;
        var item = ref.item;
        var pending = addState === 'pending';
        var added = addState === 'added';
        li.dataset.addState = addState;
        li.classList.toggle('is-added', added);
        li.classList.toggle('is-add-pending', pending);
        button.disabled = pending || added;
        if (pending) {
            button.setAttribute('aria-busy', 'true');
        } else {
            button.removeAttribute('aria-busy');
        }
        var baseLabel = 'Add ' + item.title + ' by ' + item.artist + ' to playlist';
        if (added) {
            button.setAttribute('aria-label', 'Added ' + item.title + ' by ' + item.artist + ' to playlist');
            button.title = 'Added to playlist';
            ref.flag.hidden = false;
        } else {
            ref.flag.hidden = true;
            button.setAttribute('aria-label', baseLabel);
            if (pending) {
                button.title = 'Adding to playlist…';
            } else if (addState === 'error') {
                button.title = 'Add to playlist — the last attempt failed, try again';
            } else {
                button.title = 'Add to playlist';
            }
        }
    }

    function buildRow(item, index) {
        var li = cloneTemplate(els.tplRow);
        if (!li) {
            return null;
        }
        var itemId = String(item.item_id);
        var rank = index + 1;
        li.dataset.itemId = itemId;
        li.dataset.rank = String(rank);
        li.dataset.playState = 'idle';
        li.dataset.addState = 'idle';

        var main = li.querySelector('.psi-row-main');
        var addBtn = li.querySelector('.psi-add');
        var rankEl = li.querySelector('.psi-rank');
        var titleEl = li.querySelector('.psi-row-title');
        var artistEl = li.querySelector('.psi-row-artist');
        var sepEl = li.querySelector('.psi-row-sep');
        var albumEl = li.querySelector('.psi-row-album');
        var chipsEl = li.querySelector('.psi-row-chips');
        var flagEl = li.querySelector('.psi-added-flag');
        var fitEl = li.querySelector('.psi-fit');
        var fitNum = li.querySelector('.psi-fit-num');
        var fitFill = li.querySelector('.psi-fit-fill');

        if (rankEl) {
            rankEl.textContent = pad2(rank);
        }
        if (titleEl) {
            titleEl.textContent = item.title;
        }
        if (artistEl) {
            artistEl.textContent = item.artist;
        }
        if (albumEl && sepEl) {
            if (item.album) {
                albumEl.textContent = item.album;
                albumEl.hidden = false;
                sepEl.hidden = false;
            } else {
                albumEl.textContent = '';
                albumEl.hidden = true;
                sepEl.hidden = true;
            }
        }
        if (chipsEl) {
            buildChips(item, chipsEl);
        }

        var rawFit = finiteNumber(item.fit);
        var percent = fitPercent(item.fit);
        if (fitEl) {
            fitEl.dataset.fitTier = fitTier(percent);
            fitEl.title = formatFitTooltip(rawFit, percent);
        }
        if (fitNum) {
            fitNum.textContent = percent === null ? '—' : String(percent);
        }
        if (fitFill) {
            fitFill.style.width = (percent === null ? 0 : percent) + '%';
        }

        var ref = {
            li: li,
            main: main,
            addBtn: addBtn,
            flag: flagEl,
            item: item
        };
        rows.set(itemId, ref);

        if (main) {
            main.addEventListener('click', function () {
                onRowMainActivate(itemId);
            });
        }
        if (addBtn) {
            addBtn.addEventListener('click', function () {
                onAddClick(itemId);
            });
        }

        refreshRowPlayUi(itemId, 'idle');

        var storedAdd = state.addStates.get(addKey(state.selectedValue, itemId));
        if (storedAdd === 'pending' || storedAdd === 'added' || storedAdd === 'error') {
            setRowAddState(itemId, storedAdd);
        } else {
            setRowAddState(itemId, 'idle');
        }
        return ref;
    }

    function appendRows(list, startIndex) {
        if (!list || !list.length) {
            return;
        }
        var fragment = document.createDocumentFragment();
        list.forEach(function (item, offset) {
            var ref = buildRow(item, startIndex + offset);
            if (ref) {
                fragment.appendChild(ref.li);
            }
        });
        els.list.appendChild(fragment);
        if (play.phase !== 'idle' && play.itemId && rows.has(play.itemId)) {
            refreshRowPlayUi(play.itemId, play.phase);
        }
    }

    function renderRows(list) {
        clearRowRefs();
        els.list.textContent = '';
        appendRows(list, 0);
    }

    function clearRowRefs() {
        rows.clear();
    }

    /* ------------------------------------------------------------------ */
    /* Queue state, empty copies, chrome                                   */
    /* ------------------------------------------------------------------ */

    function normalizeReason(reason) {
        return EMPTY_REASONS.indexOf(reason) !== -1 ? reason : 'generic';
    }

    var EMPTY_COPY = {
        empty_playlist: {
            title: 'This playlist is empty',
            text: function (name) {
                return 'There are no songs in “' + name + '” yet. Add a few tracks in your music app, then refresh to blend suggestions from them.';
            }
        },
        no_analysis: {
            title: 'No analyzed songs to blend from yet',
            text: function (name) {
                return 'Suggestions are built from the analyzed songs already in “' + name + '”. Run an analysis for this server, then refresh — or pick a playlist whose songs are already analyzed.';
            }
        },
        no_candidates: {
            title: 'No new matches for this playlist',
            text: function (name) {
                return 'Every song that fits “' + name + '” closely is already in it, or nothing in your library is close enough yet. Add more music or refresh after adding songs.';
            }
        },
        generic: {
            title: 'No suggestions yet',
            text: function (name) {
                return 'We couldn’t find a close match for “' + name + '” right now. Refresh to look again, or try another playlist.';
            }
        }
    };

    function renderEmptyState(reason, message) {
        var playlist = state.selectedPlaylist;
        var name = state.playlistData && state.playlistData.name
            ? state.playlistData.name
            : (playlist && playlist.name ? playlist.name : 'this playlist');
        var normalized = normalizeReason(reason);
        var copy = EMPTY_COPY[normalized] || EMPTY_COPY.generic;
        els.emptyTitle.textContent = copy.title;
        els.emptyText.textContent = copy.text(name);
        if (typeof message === 'string' && message.trim()) {
            els.emptyDetail.textContent = message.trim();
            els.emptyDetail.hidden = false;
        } else {
            els.emptyDetail.textContent = '';
            els.emptyDetail.hidden = true;
        }
        state.emptyReason = normalized;
    }

    function setQueueState(nextState) {
        state.queueState = nextState;
        syncRoot();
        renderQueueChrome();
    }

    function renderQueueChrome() {
        var queueState = state.queueState;
        var count = state.suggestions.length;
        els.queuePanel.dataset.state = queueState;
        els.skeleton.hidden = queueState !== 'loading';
        els.queueError.hidden = queueState !== 'error';
        els.queueEmpty.hidden = queueState !== 'empty';
        els.list.hidden = queueState !== 'ready';

        var showFoot = queueState === 'ready' && count > 0;
        els.queueFoot.hidden = !showFoot;
        els.queueCount.hidden = !(queueState === 'ready' && count > 0);
        if (queueState === 'ready' && count > 0) {
            els.queueCount.textContent = count + ' pick' + (count === 1 ? '' : 's');
            var note = 'Showing ' + count + ' suggestion' + (count === 1 ? '' : 's');
            if (state.hasMore) {
                note += ' · more available';
            } else if (state.suggestionsRequestedLimit >= state.cfg.maxLimit && count >= state.cfg.maxLimit) {
                note += ' · limit reached';
            }
            els.queueFootNote.textContent = note;
        } else {
            els.queueFootNote.textContent = '';
        }

        var busy = state.suggestionsBusy;
        var mode = state.suggestionsMode;
        var fullBusy = busy && mode !== 'more';
        els.refreshSuggestions.disabled = busy || queueState === 'loading';
        els.refreshSuggestions.setAttribute('aria-busy', fullBusy ? 'true' : 'false');
        els.refreshSuggestions.title = fullBusy
            ? 'Refreshing suggestions…'
            : 'Re-read the playlist and re-rank the suggestions';
        els.showMore.disabled = busy;
        els.showMore.setAttribute('aria-busy', busy && mode === 'more' ? 'true' : 'false');
        els.showMore.title = busy && mode === 'more' ? 'Finding more suggestions…' : 'Find more songs that fit this playlist';
        els.showMore.hidden = !(queueState === 'ready' && state.hasMore);
        els.queueRetry.disabled = busy;
        els.emptyRefresh.disabled = busy;
    }

    function cancelSuggestions() {
        state.suggestionsSeq += 1;
        if (state.suggestionsAbort) {
            var controller = state.suggestionsAbort;
            state.suggestionsAbort = null;
            try {
                controller.abort();
            } catch (error) { /* already aborted */ }
        }
        state.suggestionsBusy = false;
        state.suggestionsMode = null;
    }

    function focusLastRowMain() {
        var items = Array.from(rows.values());
        if (!items.length) {
            return;
        }
        var last = items[items.length - 1];
        if (last && last.main) {
            try {
                last.main.focus({ preventScroll: true });
            } catch (error) { /* older browsers */ }
        }
    }

    function focusFirstRowMain() {
        var items = Array.from(rows.values());
        if (!items.length) {
            return;
        }
        var first = items[0];
        if (first && first.main) {
            try {
                first.main.focus({ preventScroll: true });
            } catch (error) { /* older browsers */ }
        }
    }

    /* ------------------------------------------------------------------ */
    /* Suggestions loading                                                 */
    /* ------------------------------------------------------------------ */

    async function loadSuggestions(options) {
        var mode = options && options.mode ? options.mode : 'refresh';
        var playlist = state.selectedPlaylist;
        if (!playlist || state.suggestionsBusy) {
            return;
        }
        var playlistKey = String(playlist.id);
        var isMore = mode === 'more';
        var requestLimit;
        if (isMore) {
            if (!state.hasMore || state.queueState !== 'ready') {
                return;
            }
            requestLimit = Math.min(state.cfg.maxLimit, state.limit + state.cfg.step);
            if (requestLimit <= state.limit) {
                state.hasMore = false;
                renderQueueChrome();
                return;
            }
        } else {
            requestLimit = Math.min(state.cfg.maxLimit, Math.max(1, state.limit));
        }

        if (state.suggestionsAbort) {
            var oldController = state.suggestionsAbort;
            state.suggestionsAbort = null;
            try {
                oldController.abort();
            } catch (error) { /* already aborted */ }
        }
        var controller = new AbortController();
        state.suggestionsAbort = controller;
        var seq = ++state.suggestionsSeq;
        var activeElement = document.activeElement;
        var refocusRefresh = activeElement === els.refreshSuggestions;
        var refocusMore = activeElement === els.showMore;
        var refocusRetry = activeElement === els.queueRetry || activeElement === els.emptyRefresh;

        state.suggestionsBusy = true;
        state.suggestionsMode = mode;
        var addEpochAtRequest = state.addEpoch;

        if (!isMore) {
            clearRowRefs();
            els.list.textContent = '';
            state.suggestions = [];
            state.hasMore = false;
            state.queueReason = '';
            state.queueError = '';
            if (mode === 'initial') {
                state.analyzedCount = null;
                state.playlistData = null;
            }
            state.suggestionsRequestedLimit = requestLimit;
            state.limit = requestLimit;
            setQueueState('loading');
            renderSummary();
            announce('Loading suggestions for ' + (playlist.name || 'this playlist') + '…');
        } else {
            renderQueueChrome();
            syncRoot();
        }

        var url = buildUrl(state.cfg.suggestionsUrl, {
            playlist: playlist.id,
            limit: requestLimit,
            server: hasServer() ? state.serverId : null
        });
        var response = null;
        var data = null;
        var failure = '';
        try {
            response = await fetch(url, {
                method: 'GET',
                headers: { 'Accept': 'application/json' },
                signal: controller.signal
            });
            data = await readJson(response);
        } catch (error) {
            if (error && error.name === 'AbortError') {
                return;
            }
            if (seq !== state.suggestionsSeq) {
                return;
            }
            failure = networkErrorText();
        }
        if (seq !== state.suggestionsSeq) {
            return;
        }
        if (!state.selectedPlaylist || String(state.selectedPlaylist.id) !== playlistKey) {
            return;
        }
        state.suggestionsAbort = null;
        state.suggestionsBusy = false;
        state.suggestionsMode = null;

        if (!failure) {
            if (!response || !response.ok) {
                failure = apiErrorText(data, response ? response.status : 0);
            } else if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.suggestions)) {
                failure = 'The server sent an unexpected response. Please try again.';
            }
        }

        if (failure) {
            if (isMore) {
                /* Keep the rows already on screen; only the additional page failed. */
                renderQueueChrome();
                showToast('error', 'Couldn’t load more suggestions. ' + failure);
                if (refocusMore && !els.showMore.hidden) {
                    try {
                        els.showMore.focus({ preventScroll: true });
                    } catch (error) { /* ignore */ }
                }
            } else {
                state.queueError = failure;
                state.suggestions = [];
                state.hasMore = false;
                clearRowRefs();
                els.list.textContent = '';
                els.queueErrorText.textContent = failure;
                setQueueState('error');
                renderSummary();
                if (refocusRefresh || refocusRetry) {
                    try {
                        els.queueRetry.focus({ preventScroll: true });
                    } catch (error) { /* ignore */ }
                }
            }
            return;
        }

        var payload = data;
        var info = payload.playlist && typeof payload.playlist === 'object' ? payload.playlist : {};
        var infoName = textOr(info.name, '');
        if (infoName) {
            playlist.name = infoName;
            state.selectedPlaylist.name = infoName;
            state.playlists.forEach(function (entry) {
                if (String(entry.id) === playlistKey) {
                    entry.name = infoName;
                }
            });
        }
        var newTrackCount = countOrNull(info.track_count);
        if (newTrackCount !== null) {
            var currentCount = state.trackCount === null || state.trackCount === undefined
                ? null
                : Number(state.trackCount);
            var addTouchedDuringRequest = state.addEpoch !== addEpochAtRequest || hasPendingAdds(playlistKey);
            if (isMore || addTouchedDuringRequest) {
                state.trackCount = currentCount === null ? newTrackCount : Math.max(currentCount, newTrackCount);
            } else {
                state.trackCount = newTrackCount;
            }
            playlist.track_count = state.trackCount;
            state.playlists.forEach(function (entry) {
                if (String(entry.id) === playlistKey) {
                    entry.track_count = state.trackCount;
                }
            });
        }
        var newAnalyzed = countOrNull(info.analyzed_count);
        if (newAnalyzed !== null) {
            state.analyzedCount = newAnalyzed;
        } else if (state.analyzedCount === null || state.analyzedCount === undefined) {
            state.analyzedCount = 0;
        }
        state.playlistData = {
            id: info.id !== undefined && info.id !== null ? info.id : playlist.id,
            name: infoName || playlist.name || 'Untitled playlist',
            track_count: state.trackCount,
            analyzed_count: state.analyzedCount
        };

        var normalized = [];
        var seenIds = new Set();
        payload.suggestions.forEach(function (raw) {
            if (!raw || typeof raw !== 'object') {
                return;
            }
            if (raw.item_id === null || raw.item_id === undefined || raw.item_id === '') {
                return;
            }
            var id = String(raw.item_id);
            if (seenIds.has(id)) {
                return;
            }
            seenIds.add(id);
            normalized.push(normalizeSuggestion(raw, id));
        });

        var payloadReason = typeof payload.reason === 'string' ? payload.reason : '';
        var payloadMessage = typeof payload.message === 'string' ? payload.message.trim() : '';

        if (isMore) {
            if (!normalized.length) {
                /* Nothing usable came back; keep what is already on screen. */
                state.hasMore = false;
                renderSummary();
                syncRoot();
                renderQueueChrome();
                announce('No more suggestions to add.');
                return;
            }
            var previousList = state.suggestions;
            var previousIds = new Set(previousList.map(function (entry) {
                return String(entry.item_id);
            }));
            var newIds = new Set(normalized.map(function (entry) {
                return String(entry.item_id);
            }));
            var missingOld = previousList.some(function (entry) {
                return !newIds.has(String(entry.item_id));
            });
            var freshOnes = normalized.filter(function (entry) {
                return !previousIds.has(String(entry.item_id));
            });
            state.suggestions = normalized;
            state.limit = requestLimit;
            state.suggestionsRequestedLimit = requestLimit;
            state.queueReason = payloadReason || state.queueReason || 'ok';
            if (normalized.length < requestLimit || requestLimit >= state.cfg.maxLimit || freshOnes.length === 0) {
                state.hasMore = false;
            } else {
                state.hasMore = true;
            }
            setQueueState('ready');
            renderSummary();
            if (missingOld) {
                renderRows(normalized);
            } else if (freshOnes.length) {
                appendRows(freshOnes, previousList.length);
            }
            renderQueueChrome();
            announce('Showing ' + normalized.length + ' suggestion' + (normalized.length === 1 ? '' : 's') + '.');
            if (refocusMore) {
                if (!els.showMore.hidden) {
                    try {
                        els.showMore.focus({ preventScroll: true });
                    } catch (error) { /* ignore */ }
                } else {
                    focusLastRowMain();
                }
            }
            return;
        }

        state.suggestions = normalized;
        state.limit = requestLimit;
        state.suggestionsRequestedLimit = requestLimit;
        state.queueReason = payloadReason || (normalized.length ? 'ok' : '');
        state.message = payloadMessage;

        if (normalized.length > 0) {
            state.hasMore = normalized.length >= requestLimit && requestLimit < state.cfg.maxLimit;
            renderSummary();
            renderRows(normalized);
            setQueueState('ready');
            renderQueueChrome();
            announce(normalized.length + ' suggestion' + (normalized.length === 1 ? '' : 's') + ' ready for ' + (state.playlistData.name || 'this playlist') + '.');
            if (refocusRetry) {
                focusFirstRowMain();
            } else if (refocusRefresh && !els.refreshSuggestions.disabled) {
                try {
                    els.refreshSuggestions.focus({ preventScroll: true });
                } catch (error) { /* ignore */ }
            }
            return;
        }

        var normalizedReason = normalizeReason(payloadReason);
        state.hasMore = false;
        state.queueReason = normalizedReason;
        state.emptyReason = normalizedReason;
        renderEmptyState(payloadReason, payloadMessage);
        renderSummary();
        setQueueState('empty');
        renderQueueChrome();
        var copy = EMPTY_COPY[normalizedReason] || EMPTY_COPY.generic;
        announce(copy.title + '.');
        if ((refocusRefresh || refocusRetry) && !els.emptyRefresh.disabled) {
            try {
                els.emptyRefresh.focus({ preventScroll: true });
            } catch (error) { /* ignore */ }
        }
    }

    /* ------------------------------------------------------------------ */
    /* Playback: lookup, audio element, state machine                      */
    /* ------------------------------------------------------------------ */

    function formatElapsed(seconds) {
        var number = finiteNumber(seconds);
        if (number === null || number <= 0) {
            return '0:00';
        }
        var whole = Math.floor(number);
        return Math.floor(whole / 60) + ':' + pad2(whole % 60);
    }

    function formatTotal(seconds) {
        var number = finiteNumber(seconds);
        if (number === null || number <= 0) {
            return '0:00';
        }
        var rounded = Math.max(1, Math.round(number));
        return Math.floor(rounded / 60) + ':' + pad2(rounded % 60);
    }

    function normalizeFallbackSeconds(value) {
        var number = finiteNumber(value);
        if (number === null || number <= 0) {
            return 30;
        }
        var seconds = roundTo(Math.min(600, number), 3);
        return seconds > 0 ? seconds : 30;
    }

    function formatQueryNumber(value) {
        return String(roundTo(value, 3));
    }

    function buildAudioUrl(itemId, lookup) {
        var base = String(state.cfg.audioPlayUrl || '/api/recording_search/play/').replace(/\/+$/, '');
        var url = base + '/' + encodeURIComponent(String(itemId))
            + '?start=' + encodeURIComponent(formatQueryNumber(lookup.start))
            + '&seconds=' + encodeURIComponent(formatQueryNumber(lookup.seconds));
        if (hasServer()) {
            url += '&server=' + encodeURIComponent(String(state.serverId));
        }
        return url;
    }

    function setPlayerKind(kind) {
        var resolved = kind === 'demo' || kind === 'preview' ? kind : null;
        play.kind = resolved;
        if (els.playerKind) {
            els.playerKind.dataset.kind = resolved || 'loading';
            els.playerKind.textContent = resolved === 'demo'
                ? 'Demo'
                : (resolved === 'preview' ? 'Opening preview' : 'Preparing preview…');
        }
        els.player.dataset.kind = resolved || 'loading';
    }

    function resetProgress() {
        els.playerElapsed.textContent = '0:00';
        els.playerTotal.textContent = '0:00';
        els.playerFill.style.width = '0%';
        els.playerProgress.setAttribute('aria-valuenow', '0');
        els.playerProgress.setAttribute('aria-valuetext', '0:00 of 0:00');
    }

    function updateProgress() {
        if (play.phase === 'idle' || !play.audioReady) {
            return;
        }
        var audio = els.audio;
        var duration = finiteNumber(audio.duration);
        if (duration === null || duration <= 0) {
            duration = finiteNumber(play.seconds);
        }
        if (duration === null || duration <= 0) {
            duration = 0;
        }
        var current = finiteNumber(audio.currentTime);
        if (current === null || current < 0) {
            current = 0;
        }
        var elapsed = duration > 0 ? Math.min(current, duration) : current;
        var percent = duration > 0 ? Math.max(0, Math.min(100, (elapsed / duration) * 100)) : 0;
        els.playerElapsed.textContent = formatElapsed(elapsed);
        els.playerTotal.textContent = formatTotal(duration);
        els.playerFill.style.width = percent.toFixed(2) + '%';
        els.playerProgress.setAttribute('aria-valuenow', String(Math.round(percent)));
        els.playerProgress.setAttribute('aria-valuetext', formatElapsed(elapsed) + ' of ' + formatTotal(duration));
    }

    function applyPlaybackPhase(phase) {
        play.phase = phase;
        if (phase === 'idle') {
            els.player.dataset.phase = 'idle';
            els.player.hidden = true;
            els.playerToggle.disabled = true;
            els.playerToggle.setAttribute('aria-label', 'Play preview');
            root.classList.remove(PLAYER_ACTIVE_CLASS);
        } else {
            els.player.hidden = false;
            els.player.dataset.phase = phase;
            root.classList.add(PLAYER_ACTIVE_CLASS);
            if (phase === 'loading') {
                els.playerToggle.disabled = true;
                els.playerToggle.setAttribute('aria-label', 'Loading preview');
            } else if (phase === 'playing') {
                els.playerToggle.disabled = false;
                els.playerToggle.setAttribute('aria-label', 'Pause preview');
            } else if (phase === 'paused') {
                els.playerToggle.disabled = false;
                els.playerToggle.setAttribute('aria-label', play.startedOnce ? 'Resume preview' : 'Play preview');
            }
        }
        if (play.itemId) {
            refreshRowPlayUi(play.itemId, phase);
        }
        syncRoot();
    }

    function resetAudioElement() {
        play.audioReady = false;
        try {
            els.audio.pause();
        } catch (error) { /* ignore */ }
        try {
            els.audio.removeAttribute('src');
            els.audio.load();
        } catch (error) { /* ignore */ }
    }

    function finishPlayback(message) {
        play.token += 1;
        if (play.controller) {
            var controller = play.controller;
            play.controller = null;
            try {
                controller.abort();
            } catch (error) { /* already aborted */ }
        }
        resetAudioElement();
        play.itemId = null;
        play.current = null;
        play.kind = null;
        play.start = 0;
        play.seconds = 0;
        play.startedOnce = false;
        resetAllRowPlayStates();
        resetProgress();
        els.playerTitle.textContent = '';
        els.playerArtist.textContent = '';
        setPlayerKind(null);
        applyPlaybackPhase('idle');
        if (message) {
            announce(message);
        }
    }

    function stopPlayback(message) {
        if (play.phase === 'idle' && !play.itemId) {
            return;
        }
        finishPlayback(message || '');
    }

    async function resolveLookup(item, token) {
        var id = String(item.item_id);
        if (play.lookup.has(id)) {
            return play.lookup.get(id);
        }
        var controller = new AbortController();
        play.controller = controller;
        var result = null;
        try {
            if (state.cfg.demoUrl) {
                var payload = { item_ids: [id] };
                if (hasServer()) {
                    payload.server = state.serverId;
                }
                var response = await fetch(state.cfg.demoUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                    body: JSON.stringify(payload),
                    signal: controller.signal
                });
                if (response && response.ok) {
                    var data = await readJson(response);
                    var first = data && Array.isArray(data.results) ? data.results[0] : null;
                    if (first && typeof first === 'object') {
                        var startRaw = finiteNumber(first.start_seconds);
                        var endRaw = finiteNumber(first.end_seconds);
                        if (startRaw !== null && endRaw !== null && startRaw >= 0 && endRaw > startRaw) {
                            var start = roundTo(startRaw, 3);
                            var seconds = roundTo(Math.min(endRaw - startRaw, 600), 3);
                            if (seconds > 600) {
                                seconds = 600;
                            }
                            if (Number.isFinite(start) && Number.isFinite(seconds) && seconds > 0) {
                                result = { kind: 'demo', start: Math.max(0, start), seconds: seconds };
                            }
                        }
                    }
                }
            }
        } catch (error) {
            if (error && error.name === 'AbortError') {
                if (play.controller === controller) {
                    play.controller = null;
                }
                throw error;
            }
            result = null;
        }
        if (play.controller === controller) {
            play.controller = null;
        }
        if (!result) {
            /* 503 (neural disabled), missing/invalid times, other errors and
               network failures all fall back to a clearly labelled opening preview. */
            result = { kind: 'preview', start: 0, seconds: normalizeFallbackSeconds(state.cfg.fallbackSeconds) };
        }
        play.lookup.set(id, result);
        return result;
    }

    function onAudioPlaying(token) {
        if (token !== play.token) {
            return;
        }
        if (play.phase === 'idle') {
            return;
        }
        if (play.phase === 'playing') {
            play.startedOnce = true;
            updateProgress();
            return;
        }
        if (play.phase !== 'loading') {
            return;
        }
        play.startedOnce = true;
        applyPlaybackPhase('playing');
        updateProgress();
        announce('Playing ' + playNoun(play.itemId) + ' of ' + play.current.title + ' by ' + play.current.artist + '.');
    }

    function handlePlaybackError() {
        if (play.phase === 'idle' && !play.itemId) {
            return;
        }
        var title = play.current ? play.current.title : 'this track';
        finishPlayback('');
        showToast('error', 'We couldn’t play “' + title + '”. The preview stream may be unavailable — try another track or check your server.');
    }

    function handlePlayFailure(error, token, isResume) {
        if (token !== play.token) {
            return;
        }
        var name = error && error.name;
        if (name === 'NotAllowedError') {
            applyPlaybackPhase('paused');
            announce('Your browser blocked autoplay. Press play to listen.');
            return;
        }
        if (name === 'AbortError') {
            if (play.phase === 'loading' || play.phase === 'playing') {
                applyPlaybackPhase('paused');
                announce(play.startedOnce ? 'Playback paused.' : 'Preview ready. Press play to listen.');
            }
            return;
        }
        handlePlaybackError();
    }

    function attemptAudioPlay(token, isResume) {
        var promise;
        try {
            promise = els.audio.play();
        } catch (error) {
            handlePlayFailure(error, token, isResume);
            return;
        }
        if (promise && typeof promise.then === 'function') {
            promise.then(function () {
                onAudioPlaying(token);
            }).catch(function (error) {
                handlePlayFailure(error, token, isResume);
            });
        } else {
            onAudioPlaying(token);
        }
    }

    async function startPlayback(item) {
        var id = String(item.item_id);
        var token = ++play.token;
        if (play.controller) {
            var oldController = play.controller;
            play.controller = null;
            try {
                oldController.abort();
            } catch (error) { /* already aborted */ }
        }
        resetAudioElement();
        resetAllRowPlayStates();
        play.itemId = id;
        play.current = item;
        play.kind = null;
        play.start = 0;
        play.seconds = 0;
        play.startedOnce = false;
        els.playerTitle.textContent = item.title;
        els.playerArtist.textContent = item.artist;
        setPlayerKind(null);
        resetProgress();
        applyPlaybackPhase('loading');
        announce('Finding a preview for ' + item.title + ' by ' + item.artist + '…');

        var lookup;
        try {
            lookup = await resolveLookup(item, token);
        } catch (error) {
            /* Aborted because the user stopped or switched rows; the newer
               action owns the player now. */
            return;
        }
        if (token !== play.token || play.phase === 'idle') {
            return;
        }
        play.start = lookup.start;
        play.seconds = lookup.seconds;
        setPlayerKind(lookup.kind);
        els.playerTotal.textContent = formatTotal(lookup.seconds);
        refreshRowPlayUi(id, 'loading');
        announce('Loading ' + playNoun(id) + ' of ' + item.title + ' by ' + item.artist + '…');

        play.audioReady = true;
        els.audio.src = buildAudioUrl(item.item_id, lookup);
        try {
            els.audio.load();
        } catch (error) { /* ignore */ }
        attemptAudioPlay(token, false);
    }

    function pausePlayback() {
        if (play.phase !== 'playing' || !play.current) {
            return;
        }
        try {
            els.audio.pause();
        } catch (error) { /* ignore */ }
        applyPlaybackPhase('paused');
        announce('Paused ' + play.current.title + '.');
    }

    function resumePlayback() {
        if (play.phase !== 'paused' || !play.current) {
            return;
        }
        var token = play.token;
        if (!play.audioReady) {
            return;
        }
        applyPlaybackPhase('playing');
        announce('Playing ' + playNoun(play.itemId) + ' of ' + play.current.title + ' by ' + play.current.artist + '.');
        attemptAudioPlay(token, true);
    }

    function onRowMainActivate(itemId) {
        var id = String(itemId);
        var ref = rows.get(id);
        var item = ref ? ref.item : null;
        if (!item) {
            return;
        }
        if (play.itemId === id && play.phase !== 'idle') {
            if (play.phase === 'loading') {
                finishPlayback('Playback cancelled.');
                return;
            }
            if (play.phase === 'playing') {
                pausePlayback();
                return;
            }
            if (play.phase === 'paused') {
                resumePlayback();
                return;
            }
        }
        startPlayback(item);
    }

    function onPlayerToggle() {
        if (play.phase === 'playing') {
            pausePlayback();
        } else if (play.phase === 'paused') {
            resumePlayback();
        }
    }

    function onPlayerStop() {
        if (play.phase === 'idle') {
            return;
        }
        var wasItem = play.itemId;
        stopPlayback('Playback stopped.');
        if (wasItem && rows.has(wasItem)) {
            var ref = rows.get(wasItem);
            if (ref && ref.main) {
                try {
                    ref.main.focus({ preventScroll: true });
                } catch (error) { /* ignore */ }
            }
        }
    }

    function onAudioEnded() {
        if (!play.audioReady || play.phase === 'idle') {
            return;
        }
        var item = play.current;
        var noun = play.kind === 'preview' ? 'opening preview' : 'demo';
        finishPlayback(item ? 'Finished the ' + noun + ' of ' + item.title + '.' : 'Preview finished.');
    }

    function onAudioError() {
        if (!play.audioReady || play.phase === 'idle') {
            return;
        }
        handlePlaybackError();
    }

    /* ------------------------------------------------------------------ */
    /* Add to playlist                                                     */
    /* ------------------------------------------------------------------ */

    function onAddClick(itemId) {
        var id = String(itemId);
        var ref = rows.get(id);
        var item = ref ? ref.item : null;
        var playlist = state.selectedPlaylist;
        if (!item || !playlist) {
            return;
        }
        var playlistKey = String(playlist.id);
        var key = addKey(playlistKey, id);
        var current = state.addStates.get(key);
        if (current === 'pending' || current === 'added') {
            return;
        }
        state.addStates.set(key, 'pending');
        setRowAddState(id, 'pending');
        performAdd(item, playlist, playlistKey, key);
    }

    async function performAdd(item, playlist, playlistKey, key) {
        var id = String(item.item_id);
        var payload = { playlist_id: playlist.id, item_id: id };
        if (hasServer()) {
            payload.server = state.serverId;
        }
        var response = null;
        var data = null;
        var failure = '';
        try {
            response = await fetch(buildUrl(state.cfg.addUrl), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                body: JSON.stringify(payload)
            });
            data = await readJson(response);
        } catch (error) {
            failure = networkErrorText();
        }
        if (!failure) {
            if (!response) {
                failure = networkErrorText();
            } else if (!response.ok) {
                failure = apiErrorText(data, response.status);
            } else if (!data || typeof data !== 'object' || Array.isArray(data)) {
                failure = 'The server sent an unexpected response. Please try again.';
            } else if (data.ok === false) {
                failure = apiErrorText(data, response.status);
            }
        }

        var isCurrentPlaylist = !!state.selectedPlaylist && String(state.selectedPlaylist.id) === playlistKey;
        /* Name the playlist the song was actually sent to: the backend's
           playlist_name when present, else the playlist captured at click time.
           state.playlistData may already point at another playlist if the user
           switched while this request was in flight. */
        var playlistName = textOr(data && data.playlist_name, '')
            || textOr(playlist.name, '')
            || (isCurrentPlaylist && state.playlistData && state.playlistData.name ? state.playlistData.name : '')
            || 'this playlist';

        if (failure) {
            state.addStates.set(key, 'error');
            if (isCurrentPlaylist) {
                setRowAddState(id, 'error');
            }
            showToast('error', 'Couldn’t add “' + item.title + '” to “' + playlistName + '”. ' + failure);
            return;
        }

        var already = data.already_present === true || data.added === false;
        var addedNow = !already;
        var countConfirmed = data.track_count_confirmed === true;
        state.addStates.set(key, 'added');
        state.addEpoch += 1;
        if (isCurrentPlaylist) {
            setRowAddState(id, 'added');
            var serverCount = countOrNull(data.track_count);
            var currentCount = state.trackCount === null || state.trackCount === undefined
                ? null
                : Number(state.trackCount);
            var nextCount = mergeTrackCount(currentCount, serverCount, addedNow, countConfirmed);
            if (nextCount !== null && nextCount !== currentCount) {
                state.trackCount = nextCount;
                playlist.track_count = nextCount;
                state.playlists.forEach(function (entry) {
                    if (String(entry.id) === playlistKey) {
                        entry.track_count = nextCount;
                    }
                });
                renderSummary();
                syncRoot();
            }
        } else {
            /* The user moved to another playlist while the request was in flight:
               remember the new count on the playlist entry so switching back is fresh. */
            var entry = null;
            state.playlists.forEach(function (candidate) {
                if (!entry && String(candidate.id) === playlistKey) {
                    entry = candidate;
                }
            });
            if (entry) {
                var serverCountBack = countOrNull(data.track_count);
                var entryCount = countOrNull(entry.track_count);
                var mergedEntryCount = mergeTrackCount(entryCount, serverCountBack, addedNow, countConfirmed);
                if (mergedEntryCount !== null) {
                    entry.track_count = mergedEntryCount;
                    playlist.track_count = mergedEntryCount;
                }
            }
        }
        showToast('success', already
            ? '“' + item.title + '” is already in “' + playlistName + '” — marked as added.'
            : 'Added “' + item.title + '” to “' + playlistName + '”.');
    }

    /* ------------------------------------------------------------------ */
    /* Other handlers                                                      */
    /* ------------------------------------------------------------------ */

    function onRefreshSuggestions() {
        if (!state.selectedPlaylist || state.suggestionsBusy) {
            return;
        }
        loadSuggestions({ mode: 'refresh' });
    }

    function onShowMore() {
        if (!state.selectedPlaylist || state.suggestionsBusy) {
            return;
        }
        loadSuggestions({ mode: 'more' });
    }

    function onQueueRetry() {
        if (!state.selectedPlaylist || state.suggestionsBusy) {
            return;
        }
        loadSuggestions({ mode: 'refresh' });
    }

    function onEmptyRefresh() {
        if (!state.selectedPlaylist || state.suggestionsBusy) {
            return;
        }
        loadSuggestions({ mode: 'refresh' });
    }

    function onEmptyChoose() {
        if (!els.select) {
            return;
        }
        try {
            els.select.scrollIntoView({
                block: 'center',
                behavior: prefersReducedMotion() ? 'auto' : 'smooth'
            });
        } catch (error) { /* older browsers */ }
        try {
            els.select.focus({ preventScroll: true });
        } catch (error) { /* ignore */ }
    }

    function onPageHide() {
        if (state.playlistsAbort) {
            try { state.playlistsAbort.abort(); } catch (error) { /* ignore */ }
        }
        if (state.suggestionsAbort) {
            try { state.suggestionsAbort.abort(); } catch (error) { /* ignore */ }
        }
        if (play.controller) {
            try { play.controller.abort(); } catch (error) { /* ignore */ }
        }
        try { els.audio.pause(); } catch (error) { /* ignore */ }
    }

    /* ------------------------------------------------------------------ */
    /* Init                                                                */
    /* ------------------------------------------------------------------ */

    function bindEvents() {
        els.select.addEventListener('change', onSelectChange);
        els.refreshPlaylists.addEventListener('click', onRefreshPlaylists);
        els.playlistRetry.addEventListener('click', onRefreshPlaylists);
        els.refreshSuggestions.addEventListener('click', onRefreshSuggestions);
        els.showMore.addEventListener('click', onShowMore);
        els.queueRetry.addEventListener('click', onQueueRetry);
        els.emptyRefresh.addEventListener('click', onEmptyRefresh);
        els.emptyChoose.addEventListener('click', onEmptyChoose);
        els.playerToggle.addEventListener('click', onPlayerToggle);
        els.playerStop.addEventListener('click', onPlayerStop);
        els.audio.addEventListener('timeupdate', updateProgress);
        els.audio.addEventListener('loadedmetadata', updateProgress);
        els.audio.addEventListener('durationchange', updateProgress);
        els.audio.addEventListener('ended', onAudioEnded);
        els.audio.addEventListener('error', onAudioError);
        window.addEventListener('pagehide', onPageHide);
    }

    function init() {
        document.title = 'Playlist Suggestions - AudioMuse-AI';
        bindEvents();
        renderServerPill();
        renderSummary();
        renderQueueChrome();
        syncRoot();
        root.dataset.psiReady = 'true';
        loadPlaylists('initial');
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
