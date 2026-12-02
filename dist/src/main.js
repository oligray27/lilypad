// Use global Tauri API (no bundler – script runs as plain module from serve)
const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);

// Release builds don't compile in the devtools feature (see src-tauri/Cargo.toml), so
// WebView2's default context menu (Back/Forward/Reload/Inspect/etc) would just be dead
// weight there — suppress it. `tauri dev` serves from devUrl (http://localhost:1430)
// rather than the production asset protocol, and debug builds have devtools available
// by default, so leave the context menu (and therefore right-click Inspect) enabled there.
const isDevServer = window.location.hostname === 'localhost' && window.location.port === '1430';
if (!isDevServer) {
  document.addEventListener('contextmenu', (e) => e.preventDefault());
}

const VIEW_SIZE = {
  loginView: { width: 560, height: 328 },
  mainView: { width: 550, height: 444 },
  // Wide enough for the settings checkboxes in two columns. Keep in step with lib.rs's
  // CONFIGURE_WIDTH and DEFAULT_HEIGHT.
  mappingsView: { width: 880, height: 780 },
  sessionView: { width: 440, height: 165 },
  pendingView: { width: 550, height: 480 },
  phonesView: { width: 550, height: 540 },
  watchedDirsView: { width: 550, height: 480 },
  excludedGamesView: { width: 550, height: 480 },
};

// The view currently on screen, so a sub-view's Back button can return to wherever it was opened
// from. Pending Submissions and New Games are each reachable three ways — the About page's
// notice, the Configure page's notice, and their tray items — so any fixed destination is wrong
// for at least one of them. Back used to send Pending Submissions to About regardless.
let currentView = null;

function showView(id, heightOrOpts) {
  currentView = id;
  document.querySelectorAll('[data-view]').forEach((el) => {
    el.hidden = el.id !== id;
  });
  const spec = VIEW_SIZE[id] || { width: 642, height: 625 };
  let w = spec.width;
  let h = spec.height;
  if (heightOrOpts != null) {
    if (typeof heightOrOpts === 'number') {
      h = heightOrOpts;
    } else {
      if (heightOrOpts.width != null) w = heightOrOpts.width;
      if (heightOrOpts.height != null) h = heightOrOpts.height;
    }
  }
  invoke('set_window_size', { width: w, height: h }).catch(() => {});
}

function formatDuration(secs) {
  const totalMins = Math.round(secs / 60);
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (totalMins === 0) return '<1 min';
  return `${m} min`;
}

// Login form
async function onLogin(e) {
  e.preventDefault();
  const baseUrl = 'https://api.froglog.co.uk/api';
  const username = $('username').value.trim();
  const password = $('password').value;
  const rememberMe = $('rememberMe').checked;
  const errEl = $('loginError');
  errEl.textContent = '';
  try {
    await invoke('login', { baseUrl, username, password, rememberMe });
    showView('mainView');
    loadMainView();
    // Refresh tray menu after a delay so it runs when main thread is idle (avoids lockup).
    setTimeout(() => {
      invoke('refresh_tray_menu').catch(() => {});
    }, 1500);
  } catch (err) {
    errEl.textContent = String(err);
  }
}

// Main view (about screen) — shows pending submissions notice if any exist
async function loadMainView() {
  const notice = $('pendingNotice');
  if (!notice) return;
  notice.hidden = false;

  // A session store that cannot be written takes priority over the queue count: it means
  // sessions are not being recorded durably, which a "no pending submissions" tick would
  // otherwise hide behind a reassuring message.
  const storage = await invoke('session_storage_status').catch(() => null);
  if (storage && (storage.error || !storage.available)) {
    notice.style.color = 'crimson';
    notice.innerHTML = `&#9888; ${escapeHtml(storage.error || 'Session storage unavailable')}`;
    return;
  }
  if (storage && storage.unowned) {
    notice.style.color = 'darkorange';
    notice.innerHTML = `&#9888; ${storage.unowned} recovered session${storage.unowned > 1 ? 's' : ''} from an earlier version could not be matched to an account and will not be submitted.`;
    return;
  }

  const sessions = await invoke('get_pending_sessions').catch(() => []);
  if (sessions.length) {
    notice.style.color = 'darkorange';
    notice.innerHTML = `&#9888; ${sessions.length} pending submission${sessions.length > 1 ? 's' : ''} — <a href="#" id="pendingNoticeLink">View</a>`;
    const link = $('pendingNoticeLink');
    if (link) {
      link.addEventListener('click', (e) => {
        e.preventDefault();
        openSubView('pendingView', loadPendingView);
      });
    }
  } else {
    notice.innerHTML = '&#10003; No pending submissions';
    notice.style.color = '';
  }
}

async function loadPendingView() {
  const list = $('pendingList');
  if (!list) return;
  list.innerHTML = '<p class="muted" style="padding:1rem;">Loading…</p>';
  const sessions = await invoke('get_pending_sessions').catch(() => []);
  if (!sessions.length) {
    list.innerHTML = '<p class="muted" style="padding:1rem;">No pending submissions.</p>';
    return;
  }
  list.innerHTML = sessions.map((s) => `
    <div class="pending-item" data-id="${escapeAttr(s.id)}">
      <div class="pending-title">${escapeHtml(s.title || `${s.game_type} #${s.game_id}`)}</div>
      <div class="pending-meta">
        <span><strong>Session Length:</strong> ${s.hours}h</span>
        <span><strong>Session Date:</strong> ${s.date}</span>
        ${s.notes ? `<span><strong>Session Notes:</strong> ${escapeHtml(s.notes)}</span>` : ''}
      </div>
      <div class="pending-actions">
        <button type="button" class="pending-retry">Retry</button>
        <button type="button" class="pending-delete">Delete</button>
        <span class="pending-status"></span>
      </div>
    </div>
  `).join('');

  list.querySelectorAll('.pending-retry').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-id]');
      const id = item.dataset.id;
      const status = item.querySelector('.pending-status');
      btn.disabled = true;
      status.textContent = 'Submitting…';
      status.style.color = '';
      try {
        await invoke('retry_pending_session', { id });
        item.remove();
        invoke('refresh_tray_menu').catch(() => {});
        if (!$('pendingList').querySelector('.pending-item')) {
          $('pendingList').innerHTML = '<p class="muted" style="padding:1rem;">No pending submissions.</p>';
        }
      } catch (err) {
        btn.disabled = false;
        status.textContent = String(err);
        status.style.color = 'red';
      }
    });
  });

  list.querySelectorAll('.pending-delete').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-id]');
      await invoke('delete_pending_session', { id: item.dataset.id }).catch(() => {});
      item.remove();
      invoke('refresh_tray_menu').catch(() => {});
      if (!$('pendingList').querySelector('.pending-item')) {
        $('pendingList').innerHTML = '<p class="muted" style="padding:1rem;">No pending submissions.</p>';
      }
    });
  });
}

const NEW_GAMES_EMPTY_HTML = '<p class="muted" style="padding:1rem;">No new games detected.</p>';

// Mirrors lilypad-core's library_match::normalize_title (lowercase, strip punctuation, strip
// common edition suffixes) so a "Map to Existing" pre-selection lines up with the same games
// the backend already treats as equivalent titles.
const EDITION_SUFFIXES = [
  'game of the year edition', 'goty edition', 'definitive edition', 'complete edition',
  'deluxe edition', 'ultimate edition', 'enhanced edition', 'remastered', 'remake',
];
function normalizeTitleForMatch(s) {
  let normalized = (s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  for (const suffix of EDITION_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      normalized = normalized.slice(0, normalized.length - suffix.length).trim();
    }
  }
  return normalized;
}
// Best-effort pre-selection for the "Map to Existing" dropdown — exact normalized match first,
// then substring containment either direction (e.g. "Hollow Knight" vs "Hollow Knight:
// Voidheart Edition"). Just a starting point for the user to confirm, not authoritative.
function guessBestMatch(pendingTitle, rows) {
  const target = normalizeTitleForMatch(pendingTitle);
  if (!target) return null;
  let best = rows.find((r) => normalizeTitleForMatch(r.title) === target);
  if (best) return best;
  best = rows.find((r) => {
    const rt = normalizeTitleForMatch(r.title);
    return rt && (rt.includes(target) || target.includes(rt));
  });
  return best || null;
}

async function loadNewGamesView() {
  const list = $('newGamesList');
  if (!list) return;
  list.innerHTML = '<p class="muted" style="padding:1rem;">Loading…</p>';
  const items = await invoke('get_pending_game_submissions').catch(() => []);
  if (!items.length) {
    list.innerHTML = NEW_GAMES_EMPTY_HTML;
    return;
  }
  list.innerHTML = items.map((g) => g.replay_of ? `
    <div class="pending-item" data-appid="${escapeAttr(g.appid)}" data-replay-game-type="${escapeAttr(g.replay_of.game_type)}" data-replay-game-id="${g.replay_of.id}" data-replay-game-title="${escapeAttr(g.replay_of.title)}">
      <div class="pending-title">${escapeHtml(g.title)}</div>
      <div class="pending-meta">
        <span>${g.hours}h · ${g.session_count} session${g.session_count === 1 ? '' : 's'}. This game is already marked as ${escapeHtml(g.replay_of.status || 'finished')}</span>
      </div>
      <p class="muted" style="font-size:0.85rem;margin:0.25rem 0;">Logging to the most recent entry will remove its end date and return it to "In Progress" status.</p>
      <div class="pending-status"></div>
      <div class="pending-actions">
        <button type="button" class="newgame-continue">Log to most recent entry</button>
        <button type="button" class="newgame-replay">Create and log to new entry (replay)</button>
        <button type="button" class="pending-delete newgame-dismiss">Dismiss</button>
      </div>
    </div>
  ` : `
    <div class="pending-item" data-appid="${escapeAttr(g.appid)}">
      <div class="pending-title">${escapeHtml(g.title)}</div>
      <div class="pending-meta">
        <span><strong>Hours:</strong> ${g.hours}h</span>
        <span><strong>Sessions:</strong> ${g.session_count}</span>
      </div>
      <div class="pending-status"></div>
      <div class="pending-actions">
        <button type="button" class="newgame-create">Create New</button>
        <button type="button" class="newgame-map">Map to Existing</button>
        <button type="button" class="pending-delete newgame-dismiss">Dismiss</button>
      </div>
      <div class="newgame-create-panel" hidden>
        <p class="newgame-lookup-status muted" hidden></p>
        <div class="newgame-auto-match" hidden>
          <p class="newgame-auto-match-text"></p>
          <div class="newgame-search-row">
            <button type="button" class="newgame-auto-confirm">Create</button>
            <button type="button" class="newgame-auto-search-instead">Search Manually Instead</button>
          </div>
        </div>
        <div class="newgame-manual-search" hidden>
          <div class="newgame-search-row">
            <input type="text" class="newgame-search-input" placeholder="Search title, or appid:12345 for a Steam appid…" />
            <button type="button" class="newgame-search-btn">Search</button>
          </div>
          <select class="newgame-search-results" size="5" hidden></select>
          <button type="button" class="newgame-search-confirm" hidden>Use Selected</button>
        </div>
      </div>
      <div class="newgame-map-panel" hidden>
        <select class="newgame-map-select"></select>
        <p class="muted" style="font-size:0.85rem;margin:0.25rem 0;">If the selected game is already marked Completed or DNF, logging hours here will clear its end date and return it to "In Progress" status.</p>
        <button type="button" class="newgame-map-confirm">Log Hours</button>
      </div>
    </div>
  `).join('');

  function removeCardIfEmpty() {
    if (!list.querySelector('.pending-item')) list.innerHTML = NEW_GAMES_EMPTY_HTML;
  }

  list.querySelectorAll('.newgame-dismiss').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-appid]');
      await invoke('dismiss_pending_game_submission', { appid: item.dataset.appid }).catch(() => {});
      item.remove();
      invoke('refresh_tray_menu').catch(() => {});
      removeCardIfEmpty();
    });
  });

  // Possible-replay items: appid matched an existing Completed/DNF entry, so instead of the
  // usual Create/Map flow the user just picks whether this session belongs to that entry after
  // all, or is a fresh replay that should get its own new entry.
  list.querySelectorAll('.newgame-continue').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-appid]');
      const status = item.querySelector('.pending-status');
      const replayBtn = item.querySelector('.newgame-replay');
      btn.disabled = true;
      if (replayBtn) replayBtn.disabled = true;
      status.textContent = 'Logging…';
      status.style.color = '';
      try {
        await invoke('resolve_pending_game_as_existing', {
          appid: item.dataset.appid,
          gameType: item.dataset.replayGameType,
          gameId: parseInt(item.dataset.replayGameId, 10),
          gameTitle: item.dataset.replayGameTitle,
        });
        item.remove();
        invoke('refresh_tray_menu').catch(() => {});
        removeCardIfEmpty();
      } catch (err) {
        btn.disabled = false;
        if (replayBtn) replayBtn.disabled = false;
        status.textContent = String(err);
        status.style.color = 'red';
      }
    });
  });

  list.querySelectorAll('.newgame-replay').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-appid]');
      const status = item.querySelector('.pending-status');
      const continueBtn = item.querySelector('.newgame-continue');
      btn.disabled = true;
      if (continueBtn) continueBtn.disabled = true;
      status.textContent = 'Creating…';
      status.style.color = '';
      try {
        await invoke('resolve_pending_game_as_replay', { appid: item.dataset.appid });
        item.remove();
        invoke('refresh_tray_menu').catch(() => {});
        removeCardIfEmpty();
      } catch (err) {
        btn.disabled = false;
        if (continueBtn) continueBtn.disabled = false;
        status.textContent = String(err);
        status.style.color = 'red';
      }
    });
  });

  list.querySelectorAll('.newgame-create').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-appid]');
      const panel = item.querySelector('.newgame-create-panel');
      item.querySelector('.newgame-map-panel').hidden = true;
      const wasHidden = panel.hidden;
      panel.hidden = !panel.hidden;
      if (panel.hidden || !wasHidden) return;

      // LilyPad already knows the exact Steam appid — try that before asking the user to
      // search by title at all. Non-Steam games get a synthetic "local:<path>" id instead of
      // a real appid, so that shortcut is meaningless for them — go straight to manual search.
      const statusEl = panel.querySelector('.newgame-lookup-status');
      const autoMatch = panel.querySelector('.newgame-auto-match');
      const manualSearch = panel.querySelector('.newgame-manual-search');
      autoMatch.hidden = true;
      manualSearch.hidden = true;
      const isSteamAppid = /^\d+$/.test(item.dataset.appid);
      if (isSteamAppid) {
        statusEl.hidden = false;
        statusEl.textContent = 'Looking up…';
        try {
          const results = await invoke('search_igdb_games', { query: `appid:${item.dataset.appid}` });
          const match = results && results[0];
          if (match && match.name) {
            statusEl.hidden = true;
            autoMatch.hidden = false;
            autoMatch.dataset.igdbTitle = match.name;
            autoMatch.querySelector('.newgame-auto-match-text').textContent =
              `Found: ${match.name}${match.released ? ` (${match.released.slice(0, 4)})` : ''}`;
            return;
          }
        } catch (e) {
          // fall through to manual search
        }
      }
      statusEl.hidden = true;
      manualSearch.hidden = false;
      const input = manualSearch.querySelector('.newgame-search-input');
      if (!input.value) input.value = item.querySelector('.pending-title').textContent;
    });
  });

  list.querySelectorAll('.newgame-auto-search-instead').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = btn.closest('[data-appid]');
      const panel = item.querySelector('.newgame-create-panel');
      panel.querySelector('.newgame-auto-match').hidden = true;
      const manualSearch = panel.querySelector('.newgame-manual-search');
      manualSearch.hidden = false;
      const input = manualSearch.querySelector('.newgame-search-input');
      if (!input.value) input.value = item.querySelector('.pending-title').textContent;
    });
  });

  list.querySelectorAll('.newgame-auto-confirm').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-appid]');
      const autoMatch = item.querySelector('.newgame-auto-match');
      const status = item.querySelector('.pending-status');
      const igdbTitle = autoMatch.dataset.igdbTitle;
      if (!igdbTitle) return;
      btn.disabled = true;
      status.textContent = 'Creating…';
      status.style.color = '';
      try {
        await invoke('resolve_pending_game_as_new', { appid: item.dataset.appid, igdbTitle });
        item.remove();
        invoke('refresh_tray_menu').catch(() => {});
        removeCardIfEmpty();
      } catch (err) {
        btn.disabled = false;
        status.textContent = String(err);
        status.style.color = 'red';
      }
    });
  });

  list.querySelectorAll('.newgame-map').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-appid]');
      const panel = item.querySelector('.newgame-map-panel');
      item.querySelector('.newgame-create-panel').hidden = true;
      panel.hidden = !panel.hidden;
      if (panel.hidden) return;
      const select = panel.querySelector('.newgame-map-select');
      if (select.options.length) return;
      select.innerHTML = '<option value="">Loading…</option>';
      try {
        const [games, liveService] = await Promise.all([
          invoke('get_games'),
          invoke('get_live_service_games'),
        ]);
        const rows = [
          ...(games || []).map((r) => ({ id: r.id, title: r.title || `#${r.id}`, type: r.session_tracking ? 'session' : 'regular' })),
          ...(liveService || []).map((r) => ({ id: r.id, title: r.title || `#${r.id}`, type: 'live' })),
        ];
        const pendingTitle = item.querySelector('.pending-title').textContent;
        const guess = guessBestMatch(pendingTitle, rows);
        select.innerHTML = rows.length
          ? rows.map((r) => {
              const isGuess = !!guess && guess.type === r.type && guess.id === r.id;
              return `<option value="${r.type}:${r.id}"${isGuess ? ' selected' : ''}>${escapeHtml(r.title)}</option>`;
            }).join('')
          : '<option value="">No games in your library yet</option>';
      } catch (e) {
        select.innerHTML = `<option value="">${escapeHtml(String(e))}</option>`;
      }
    });
  });

  list.querySelectorAll('.newgame-map-confirm').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-appid]');
      const select = item.querySelector('.newgame-map-select');
      const status = item.querySelector('.pending-status');
      const val = select.value;
      if (!val) return;
      const [gameType, gameIdStr] = val.split(':');
      const gameTitle = select.options[select.selectedIndex].textContent;
      btn.disabled = true;
      status.textContent = 'Logging…';
      status.style.color = '';
      try {
        await invoke('resolve_pending_game_as_existing', { appid: item.dataset.appid, gameType, gameId: parseInt(gameIdStr, 10), gameTitle });
        item.remove();
        invoke('refresh_tray_menu').catch(() => {});
        removeCardIfEmpty();
      } catch (err) {
        btn.disabled = false;
        status.textContent = String(err);
        status.style.color = 'red';
      }
    });
  });

  list.querySelectorAll('.newgame-search-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-appid]');
      const panel = item.querySelector('.newgame-create-panel');
      const input = panel.querySelector('.newgame-search-input');
      const select = panel.querySelector('.newgame-search-results');
      const confirmBtn = panel.querySelector('.newgame-search-confirm');
      const query = input.value.trim();
      if (!query) return;
      select.hidden = false;
      select.innerHTML = '<option value="">Searching…</option>';
      try {
        const results = await invoke('search_igdb_games', { query });
        select.innerHTML = (results && results.length)
          ? results.map((r) => `<option value="${escapeAttr(r.name)}">${escapeHtml(r.name)}${r.released ? ' (' + r.released.slice(0, 4) + ')' : ''}</option>`).join('')
          : '<option value="">No results</option>';
        confirmBtn.hidden = false;
      } catch (e) {
        select.innerHTML = `<option value="">${escapeHtml(String(e))}</option>`;
      }
    });
  });

  list.querySelectorAll('.newgame-search-confirm').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-appid]');
      const panel = item.querySelector('.newgame-create-panel');
      const select = panel.querySelector('.newgame-search-results');
      const status = item.querySelector('.pending-status');
      const igdbTitle = select.value;
      if (!igdbTitle) return;
      btn.disabled = true;
      status.textContent = 'Creating…';
      status.style.color = '';
      try {
        await invoke('resolve_pending_game_as_new', { appid: item.dataset.appid, igdbTitle });
        item.remove();
        invoke('refresh_tray_menu').catch(() => {});
        removeCardIfEmpty();
      } catch (err) {
        btn.disabled = false;
        status.textContent = String(err);
        status.style.color = 'red';
      }
    });
  });
}

// Newer release found by the Rust-side checker ({version, url}), or null. Set from
// `get_update_info` on load and kept current by the `update-available` event.
let availableUpdate = null;

function loadVersion() {
  window.__TAURI__.app.getVersion().then((v) => {
    const update = availableUpdate
      ? ` · <a href="#" class="ext-link" data-url="${escapeAttr(availableUpdate.url)}">Update to v${escapeHtml(availableUpdate.version)}</a>`
      : '';
    document.querySelectorAll('.app-version').forEach((el) => {
      el.innerHTML = `v${v} <a href="#" class="ext-link" data-url="https://github.com/oligray27/lilypad/releases/latest" title="View releases">(?)</a>${update}`;
    });
  }).catch(() => {});
}

invoke('get_update_info').then((update) => {
  if (update) { availableUpdate = update; loadVersion(); }
}).catch(() => {});
listen('update-available', (event) => {
  availableUpdate = event.payload;
  loadVersion();
});

// --- Mappings view: table of games with exe column ---
let mappingsAllRows = [];
let pendingExeFor = {};        // working copy (not yet saved to disk)
let pendingExePathFor = {};    // the whole path of an executable picked with Browse, kept so Play on PC can start it
let pendingTitleFilterFor = {};
let savedExeFor = {};          // reflects what's currently on disk
let savedTitleFilterFor = {};
let expandedLaunchKeys = new Set(); // rows whose remote launch command is showing
let mappingsMode = 'regular'; // 'regular' (merged Games tab, covers both regular+session-tracked rows) | 'live'
let mappingsPage = 0;
let mappingsSearch = '';
const MAPPINGS_PAGE_SIZE = 6;

function mappingKey(type, id) {
  return `${type}:${id}`;
}
// Collapses rows that share a title down to just the most recent one -- the replay feature
// creates a brand-new game row for each fresh playthrough rather than reusing an old completed
// one, so without this the mappings table fills up with old, already-finished duplicates of the
// same game. "Most recent" is the highest id (Postgres SERIAL ids are monotonically increasing
// per insert, and a replay's new row is always inserted after the one it replays), which also
// means a game just resolved via "Log as New Replay" naturally becomes the one shown here,
// since its row is newer than the entry it replaced. Live-service rows are left alone -- the
// replay feature only ever creates regular game rows, so live entries can't have this kind of
// duplicate, and title-deduping them could otherwise wrongly hide a distinct live-service game
// and a regular game that happen to share a title.
function dedupeLatestByTitle(rows) {
  const latestByTitle = new Map();
  const out = [];
  for (const row of rows) {
    if (row.type === 'live') {
      out.push(row);
      continue;
    }
    const key = row.title.trim().toLowerCase();
    const existing = latestByTitle.get(key);
    if (!existing || existing.id < row.id) latestByTitle.set(key, row);
  }
  out.push(...latestByTitle.values());
  return out;
}
function exeByGame(mappings) {
  const out = {};
  (mappings || []).forEach((m) => {
    out[mappingKey(m.type, m.froglog_id)] = m.process;
  });
  return out;
}
function titleFilterByGame(mappings) {
  const out = {};
  (mappings || []).forEach((m) => {
    out[mappingKey(m.type, m.froglog_id)] = m.title_filter || '';
  });
  return out;
}

// Fills each opened row's "Remote launch command" field, and switches each row's Play button on or off, from what a remote device's launch request would run on this PC (the Rust side applies
// the same rules as the LAN server), and lets it be changed. A command typed in is only ever a steam://rungameid/<number> address or an
// exe's full path, and typing back what LilyPad would run anyway removes the override.
function launchRowFor(key) {
  return mappingsAllRows.find((row) => mappingKey(row.type, row.id) === key);
}
function launchQuery(row) {
  return { game_type: row.type === 'live' ? 'live_service' : 'game', id: row.id, steam_launch_id: row.steamLaunchId || null };
}
function launchElements(key) {
  const q = (cls) => document.querySelector(`.${cls}[data-key="${CSS.escape(key)}"]`);
  return { input: q('mappings-launch'), reset: q('mappings-launch-reset'), browse: q('mappings-launch-browse'), error: q('mappings-launch-error') };
}
function showLaunchError(key, message) {
  const { error } = launchElements(key);
  if (!error) return;
  error.textContent = message || '';
  error.hidden = !message;
}
function launchErrorText(e, fallback) {
  return typeof e === 'string' ? e : (e && e.message) || fallback;
}
async function saveLaunchOverride(key, command, fallbackMessage) {
  const row = launchRowFor(key);
  if (!row) return;
  const { game_type: gameType, id } = launchQuery(row);
  try {
    await invoke('set_launch_override', { gameType, id, command });
    showLaunchError(key, '');
  } catch (e) {
    showLaunchError(key, launchErrorText(e, fallbackMessage));
    return;
  }
  showLaunchCommands([row]);
}
function commitLaunchOverride(key) {
  const { input } = launchElements(key);
  if (!input) return;
  const typed = input.value.trim();
  if (typed === (input.dataset.shown || '')) return;
  saveLaunchOverride(key, typed === (input.dataset.default || '') ? '' : typed, 'Could not save that command.');
}
function showLaunchCommands(rows) {
  if (!rows.length) return;
  invoke('get_launch_commands', { queries: rows.map(launchQuery) }).then((infos) => {
    rows.forEach((row, i) => {
      const key = mappingKey(row.type, row.id);
      const { input, reset, browse } = launchElements(key);
      const info = infos[i];
      // Play needs something to run: a game with no command (nothing set, nothing LilyPad can find) has it disabled
      const play = document.querySelector(`.mappings-launch-play[data-key="${CSS.escape(key)}"]`);
      if (play) {
        play.dataset.canPlay = info.command ? '1' : '';
        play.disabled = !info.command;
        play.title = info.command ? 'Start this game with its remote launch command' : 'No remote launch command: open the row to set one';
      }
      if (!input) return;
      const value = info.custom != null ? info.custom : (info.command || '');
      input.value = value;
      input.dataset.shown = value;
      input.dataset.default = info.default_command || '';
      input.title = info.custom != null && !info.command ? "This command can't run right now, so remote launches of this game are refused." : '';
      input.classList.toggle('mappings-launch-custom', info.custom != null);
      if (reset) reset.hidden = info.custom == null;
      if (!input.dataset.bound) {
        input.dataset.bound = '1';
        input.addEventListener('blur', () => commitLaunchOverride(key));
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
        if (reset) reset.addEventListener('click', () => saveLaunchOverride(key, '', 'Could not reset that command.'));
        if (browse) {
          browse.addEventListener('click', async () => {
            try {
              const path = await invoke('pick_launch_target');
              if (path && typeof path === 'string') {
                input.value = path;
                commitLaunchOverride(key);
              }
            } catch (e) {
              showLaunchError(key, launchErrorText(e, 'Could not open the file picker.'));
            }
          });
        }
      }
    });
  }).catch(() => {});
}

// Splits rows into pages of MAPPINGS_PAGE_SIZE lines, where a row with its remote launch command open takes two, so opening one pushes
// the last row down to the next page and the table keeps its height instead of growing a scrollbar.
function paginateMappings(rows) {
  const pages = [[]];
  let used = 0;
  for (const row of rows) {
    const cost = expandedLaunchKeys.has(mappingKey(row.type, row.id)) ? 2 : 1;
    if (used + cost > MAPPINGS_PAGE_SIZE && pages[pages.length - 1].length) {
      pages.push([]);
      used = 0;
    }
    pages[pages.length - 1].push(row);
    used += cost;
  }
  return pages;
}

function renderMappingsTable() {
  const tableBody = $('mappingsTableBody');
  if (!tableBody || !mappingsAllRows.length) return;
  const needle = mappingsSearch.toLowerCase();
  // "Games" mode (mappingsMode === 'regular') matches both regular and session-tracked rows --
  // only 'live' is still its own separate mode. LilyPad auto-enables session tracking on
  // anything it links itself to now, so the distinction isn't worth a whole separate tab.
  const filtered = mappingsAllRows.filter((r) => {
    const modeMatches = mappingsMode === 'live' ? r.type === 'live' : r.type !== 'live';
    return modeMatches && (!needle || r.title.toLowerCase().includes(needle));
  });
  const pages = paginateMappings(filtered);
  const totalPages = pages.length;
  mappingsPage = Math.min(Math.max(0, mappingsPage), totalPages - 1);
  const rows = pages[mappingsPage];
  tableBody.innerHTML = rows
    .map((row) => {
      const key = mappingKey(row.type, row.id);
      const exe = pendingExeFor[key] || '';
      const titleFilter = pendingTitleFilterFor[key] || '';
      const titleEsc = escapeHtml(row.title);
      const exeEsc = escapeAttr(exe);
      const tfEsc = escapeAttr(titleFilter);
      const expanded = expandedLaunchKeys.has(key);
      return `<tr data-type="${escapeAttr(row.type)}" data-id="${row.id}" data-title="${escapeAttr(row.title)}">
        <td class="mappings-title">${titleEsc}</td>
        <td class="mappings-exe-cell"><div class="mappings-exe-cell-inner"><input type="text" class="mappings-exe" value="${exeEsc}" placeholder="e.g. hl2.exe" data-type="${escapeAttr(row.type)}" data-id="${row.id}" data-title="${escapeAttr(row.title)}" /><button type="button" class="mappings-browse">Browse…</button></div></td>
        <td class="mappings-title-filter-cell"><input type="text" class="mappings-title-filter" value="${tfEsc}" placeholder="optional" data-type="${escapeAttr(row.type)}" data-id="${row.id}" data-title="${escapeAttr(row.title)}" /></td>
        <td class="mappings-launch-toggle-cell"><div class="mappings-launch-actions"><button type="button" class="mappings-launch-toggle mappings-launch-play" data-key="${escapeAttr(key)}" disabled title="Start this game with its remote launch command" aria-label="Start ${escapeAttr(row.title)}"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"/></svg></button><button type="button" class="mappings-launch-toggle" data-key="${escapeAttr(key)}" aria-expanded="${expanded}" title="${expanded ? 'Hide' : 'Show'} the remote launch command"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/></svg></button></div></td>
      </tr>${expanded ? `<tr class="mappings-launch-row" data-launch-for="${escapeAttr(key)}"><td colspan="4"><div class="mappings-launch-line"><span class="mappings-launch-label">Remote launch command</span><input type="text" class="mappings-launch" data-key="${escapeAttr(key)}" placeholder="A launcher link (steam://rungameid/12345) or the full path of an exe or shortcut" spellcheck="false" /><button type="button" class="mappings-browse mappings-launch-browse" data-key="${escapeAttr(key)}">Browse…</button><button type="button" class="mappings-launch-reset" data-key="${escapeAttr(key)}" hidden>Reset</button></div><p class="mappings-launch-error error" data-key="${escapeAttr(key)}" hidden></p></td></tr>` : ''}`;
    })
    .join('');
  tableBody.querySelectorAll('.mappings-exe').forEach((input) => {
    input.addEventListener('blur', onExeBlur);
  });
  tableBody.querySelectorAll('.mappings-browse').forEach((btn) => {
    btn.addEventListener('click', onExeBrowse);
  });
  tableBody.querySelectorAll('.mappings-title-filter').forEach((input) => {
    input.addEventListener('blur', onTitleFilterBlur);
  });
  tableBody.querySelectorAll('.mappings-launch-play').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const row = launchRowFor(btn.dataset.key);
      if (!row) return;
      const errEl = $('mappingsError');
      if (errEl) errEl.textContent = '';
      btn.disabled = true;
      try {
        await invoke('launch_game_now', { query: launchQuery(row) });
      } catch (e) {
        if (errEl) errEl.textContent = launchErrorText(e, 'Could not start that game.');
      } finally {
        setTimeout(() => { btn.disabled = !btn.dataset.canPlay; }, 1500);
      }
    });
  });
  tableBody.querySelectorAll('.mappings-launch-toggle:not(.mappings-launch-play)').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.key;
      if (expandedLaunchKeys.has(key)) expandedLaunchKeys.delete(key);
      else expandedLaunchKeys.add(key);
      // Follow the row, which may now sit on a different page
      const needle = mappingsSearch.toLowerCase();
      const visible = mappingsAllRows.filter((r) => (mappingsMode === 'live' ? r.type === 'live' : r.type !== 'live') && (!needle || r.title.toLowerCase().includes(needle)));
      const at = paginateMappings(visible).findIndex((page) => page.some((r) => mappingKey(r.type, r.id) === key));
      if (at >= 0) mappingsPage = at;
      renderMappingsTable();
    });
  });
  showLaunchCommands(rows);
  const btnGames = $('mappingsSwitchGames');
  const btnLive = $('mappingsSwitchLive');
  if (btnGames) btnGames.classList.toggle('active', mappingsMode === 'regular');
  if (btnLive) btnLive.classList.toggle('active', mappingsMode === 'live');
  const paginationEl = $('mappingsPagination');
  const prevBtn = $('mappingsPrev');
  const nextBtn = $('mappingsNext');
  const pageInfo = $('mappingsPageInfo');
  if (paginationEl) paginationEl.hidden = totalPages <= 1;
  if (prevBtn) prevBtn.disabled = mappingsPage === 0;
  if (nextBtn) nextBtn.disabled = mappingsPage >= totalPages - 1;
  if (pageInfo) pageInfo.textContent = `${mappingsPage + 1} / ${totalPages}`;
  refreshMappingsState();
}

// ---- Link Remote Device: devices on the home network that can start games on this PC ----
let phonesPoll = null;

// The port as saved, and whether linking is on, so Apply is only there when the field holds something new.
// Link only works once all four digits of the PIN are in.
function updateLinkButton() {
  $('lanLink').disabled = !/^\d{4}$/.test($('lanPin').value);
}

// Empties the code and name boxes once a request is over, whichever way it ended, so the next one starts blank.
function resetPairingFields() {
  $('lanPin').value = '';
  $('lanDeviceName').value = '';
  lanNamePrefill = null;
  updateLinkButton();
}

let lanNamePrefill = null;
let lanPortSaved = null;
let lanEnabledNow = false;
function updatePortApply() {
  const typed = Number($('lanPort').value);
  $('lanPortApply').disabled = !lanEnabledNow || !$('lanPort').value || typed === lanPortSaved;
}

// "Applied" or "Failed to apply" beside the Apply button for a few seconds. The reason is in the tooltip.
let lanPortStatusTimer = null;
function flashPortStatus(text, isError, reason) {
  const el = $('lanPortStatus');
  el.textContent = text;
  el.title = reason || '';
  el.className = isError ? 'error' : 'muted';
  clearTimeout(lanPortStatusTimer);
  lanPortStatusTimer = setTimeout(() => { el.textContent = ''; el.title = ''; }, 3000);
}

// A final failure is shown for a few seconds and then goes, unless something else has been said in the meantime.
let phonesFlashTimer = null;
function flashPhonesMessage(text, isError) {
  setPhonesMessage(text, isError);
  clearTimeout(phonesFlashTimer);
  phonesFlashTimer = setTimeout(() => {
    if ($('lanPairMessage').textContent === text) setPhonesMessage('');
  }, 4000);
}

function setPhonesMessage(text, isError) {
  const el = $('lanPairMessage');
  el.textContent = text || '';
  el.className = isError ? 'error' : 'muted';
}

async function loadPhonesView() {
  const state = await invoke('lan_get_state').catch(() => null);
  if (!state) return;
  $('lanEnabled').checked = state.enabled;
  $('lanAsk').checked = state.ask_before_launch;
  $('lanAsk').disabled = !state.enabled;
  // Not while it is being typed in.
  if (document.activeElement !== $('lanPort')) $('lanPort').value = state.port_setting;
  $('lanPort').disabled = !state.enabled;
  lanPortSaved = state.port_setting;
  lanEnabledNow = state.enabled;
  updatePortApply();
  $('lanPortNote').textContent = state.running && state.port !== state.port_setting
    ? 'Port ' + state.port_setting + ' was busy, so LilyPad is listening on ' + state.port + '.'
    : '';
  // Devices belong to the account LilyPad is signed in as, so the list says whose it is.
  $('lanAccountNote').textContent = state.account
    ? 'Linked while signed in as ' + state.account + '.'
    : 'Sign in to LilyPad to link remote devices.';
  // Only there once something is linked.
  $('lanUnpairAll').hidden = !state.phones.length;
  $('lanPairPanel').hidden = !state.waiting_phone;
  // No request waiting (it ended, or was refused or cancelled from either side): the boxes go back to blank.
  if (!state.waiting_phone && ($('lanPin').value || $('lanDeviceName').value)) resetPairingFields();
  if (!state.waiting_phone) lanNamePrefill = null;
  if (state.waiting_phone) {
    setPhonesMessage('\u201c' + state.waiting_phone + '\u201d wants to link. Enter its code.');
    // The name it claims is offered as a starting point for the name you give it.
    if (lanNamePrefill !== state.waiting_phone) {
      lanNamePrefill = state.waiting_phone;
      $('lanDeviceName').value = state.waiting_phone;
    }
  } else if (!state.enabled) {
    setPhonesMessage('Turn on "Allow connections from remote devices", then link from the FrogLog app.');
  } else if ($('lanPairMessage').textContent.indexOf('wants to link') !== -1) {
    setPhonesMessage('');
  }
  const list = $('lanPhones');
  if (!state.phones.length) {
    list.innerHTML = '<p class="muted watched-dirs-empty">No remote devices linked yet.</p>';
  } else {
    list.innerHTML = `
      <table class="mappings-table lan-devices">
        <thead><tr><th>Device name</th><th></th></tr></thead>
        <tbody>${state.phones.map((p) => `
          <tr data-fingerprint="${escapeAttr(p.fingerprint)}">
            <td class="lan-device-name">${escapeHtml(p.name)}</td>
            <td class="lan-device-actions"><button type="button" class="lan-device-rename">Rename</button> <button type="button" class="watched-dir-remove">Remove</button></td>
          </tr>`).join('')}
        </tbody>
      </table>`;
    list.querySelectorAll('.lan-device-rename').forEach((btn) => {
      btn.addEventListener('click', () => {
        const row = btn.closest('[data-fingerprint]');
        const cell = row.querySelector('.lan-device-name');
        const actions = row.querySelector('.lan-device-actions');
        const current = cell.textContent;
        clearInterval(phonesPoll); // the list redraws every 2s, which would drop the field mid-edit
        cell.innerHTML = '<input type="text" class="lan-device-name-input" maxlength="60" />';
        const input = cell.querySelector('input');
        input.value = current;
        actions.innerHTML = '<button type="button" class="lan-device-save">Save</button> <button type="button" class="lan-device-cancel">Cancel</button>';
        input.focus();
        input.select();
        const save = async () => {
          await invoke('lan_rename_phone', { fingerprint: row.dataset.fingerprint, name: input.value }).catch(() => {});
          loadPhonesView();
        };
        actions.querySelector('.lan-device-save').addEventListener('click', save);
        actions.querySelector('.lan-device-cancel').addEventListener('click', () => loadPhonesView());
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') save();
          else if (e.key === 'Escape') loadPhonesView();
        });
      });
    });
    list.querySelectorAll('.watched-dir-remove').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await invoke('lan_remove_phone', { fingerprint: btn.closest('[data-fingerprint]').dataset.fingerprint }).catch(() => {});
        loadPhonesView();
      });
    });
  }
  // A device can ask to link at any time, so while this screen is up it keeps in step with LilyPad.
  clearInterval(phonesPoll);
  phonesPoll = setInterval(() => { if (currentView === 'phonesView') loadPhonesView(); else clearInterval(phonesPoll); }, 2000);
}

async function loadWatchedDirectories() {
  const list = $('watchedDirsList');
  if (!list) return;
  const dirs = await invoke('get_watched_directories').catch(() => []);
  if (!dirs || !dirs.length) {
    list.innerHTML = '<p class="muted watched-dirs-empty">No folders added yet.</p>';
    return;
  }
  list.innerHTML = dirs.map((d) => `
    <div class="watched-dir-item" data-path="${escapeAttr(d.path)}">
      <span class="watched-dir-path">${escapeHtml(d.path)}</span>
      <button type="button" class="watched-dir-remove">Remove</button>
    </div>
  `).join('');
  list.querySelectorAll('.watched-dir-remove').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-path]');
      await invoke('remove_watched_directory', { path: item.dataset.path }).catch(() => {});
      loadWatchedDirectories();
    });
  });
}

async function loadExcludedGames() {
  const list = $('excludedGamesList');
  if (!list) return;
  const addPanel = $('excludedGamesAddPanel');
  if (addPanel) addPanel.hidden = true;
  const excluded = await invoke('get_excluded_apps').catch(() => []);
  if (!excluded || !excluded.length) {
    list.innerHTML = '<p class="muted watched-dirs-empty">No games excluded.</p>';
    return;
  }
  list.innerHTML = excluded.map((app) => `
    <div class="watched-dir-item" data-appid="${escapeAttr(app.appid)}">
      <span class="watched-dir-path">${escapeHtml(app.name)} <span class="muted">(${escapeHtml(app.appid)})</span></span>
      <button type="button" class="watched-dir-remove">Remove</button>
    </div>
  `).join('');
  list.querySelectorAll('.watched-dir-remove').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const item = btn.closest('[data-appid]');
      await invoke('remove_excluded_app', { appid: item.dataset.appid }).catch(() => {});
      loadExcludedGames();
    });
  });
}

async function loadMappingsView() {
  const errEl = $('mappingsError');
  const tableWrap = $('mappingsTableWrap');
  const tableBody = $('mappingsTableBody');
  if (!errEl || !tableWrap || !tableBody) return;
  errEl.textContent = '';
  tableBody.innerHTML = '';
  tableWrap.hidden = true;
  // Load checkbox states independently — get_process_mappings needs no auth so this
  // always reflects the correct state even when the game list fetch fails
  invoke('get_process_mappings').then((mc) => {
    const asRegEl = $('mappingsAutoSubmitRegular');
    if (asRegEl) asRegEl.checked = !!mc.auto_submit_regular;
    const asLiveEl = $('mappingsAutoSubmitLive');
    if (asLiveEl) asLiveEl.checked = !!mc.auto_submit_live;
    const asSessionEl = $('mappingsAutoSubmitSession');
    if (asSessionEl) asSessionEl.checked = !!mc.auto_submit_session;
    const shareNowEl = $('shareNowPlaying');
    if (shareNowEl) shareNowEl.checked = !!mc.share_now_playing;
    const remoteControlEl = $('remoteControl');
    if (remoteControlEl) remoteControlEl.checked = !!mc.remote_control;
    const localAchEl = $('localSteamAchievements');
    if (localAchEl) localAchEl.checked = !!mc.local_steam_achievements;
    const deviceNameEl = $('deviceName');
    if (deviceNameEl) deviceNameEl.value = mc.device_name || '';
    const detectUnmappedEl = $('detectUnmappedGames');
    if (detectUnmappedEl) detectUnmappedEl.checked = !mc.disable_unmapped_game_detection;
  }).catch(() => {});
  // The suggestion shown while "Device name" is blank.
  invoke('get_computer_name').then((name) => {
    const el = $('deviceName');
    if (el) el.placeholder = name || '';
  }).catch(() => {});
  // App-wide, not per account (unlike the settings above): its own file, also written by the
  // installer's "Automatically check for updates?" question.
  invoke('get_update_checks').then((enabled) => {
    const el = $('checkForUpdates');
    if (el) el.checked = !!enabled;
  }).catch(() => {});
  // Pending notice — runs independently so it always shows even if game data fetch fails
  invoke('get_pending_sessions').catch(() => []).then((pendingSessions) => {
    const mNotice = $('mappingsPendingNotice');
    if (!mNotice) return;
    mNotice.hidden = false;
    if (pendingSessions && pendingSessions.length) {
      mNotice.style.color = 'darkorange';
      mNotice.innerHTML = `&#9888; ${pendingSessions.length} pending submission${pendingSessions.length > 1 ? 's' : ''} — <a href="#" id="mappingsPendingLink">View</a>`;
      const link = $('mappingsPendingLink');
      if (link) link.addEventListener('click', (e) => { e.preventDefault(); openSubView('pendingView', loadPendingView); });
    } else {
      mNotice.style.color = '';
      mNotice.innerHTML = '&#10003; No pending submissions';
    }
  });
  // New games notice — same pattern, independent of the game data fetch below
  invoke('get_pending_game_submissions').catch(() => []).then((newGames) => {
    const nNotice = $('mappingsNewGamesNotice');
    if (!nNotice) return;
    nNotice.hidden = false;
    if (newGames && newGames.length) {
      nNotice.style.color = 'darkorange';
      nNotice.innerHTML = `&#9888; ${newGames.length} game${newGames.length > 1 ? 's' : ''} detected that ${newGames.length > 1 ? "aren't" : "isn't"} in FrogLog yet. <a href="#" id="mappingsNewGamesLink">View</a>`;
      const link = $('mappingsNewGamesLink');
      if (link) link.addEventListener('click', (e) => { e.preventDefault(); openSubView('newGamesView', loadNewGamesView); });
    } else {
      nNotice.style.color = '';
      nNotice.innerHTML = '&#10003; No games detected outside FrogLog';
    }
  });
  // Force an immediate refresh of the monitor's library index (fire-and-forget) -- this view
  // already fetches games/live-service fresh below for its own display, so this is a free
  // "refresh now" for auto-link/New-Games detection instead of it sitting stale for up to 5
  // minutes after a change made directly on the FrogLog website.
  invoke('refresh_library_index').catch(() => {});
  try {
    const [games, liveService, mapConfig] = await Promise.all([
      invoke('get_games'),
      invoke('get_live_service_games'),
      invoke('get_process_mappings'),
    ]);
    console.log('[LilyPad] loadMappingsView mapConfig:', mapConfig);
    const knownKeys = new Set([
      ...(games || []).map((g) => mappingKey(g.session_tracking ? 'session' : 'regular', g.id)),
      ...(liveService || []).map((g) => mappingKey('live', g.id)),
    ]);
    const toRemove = (mapConfig.mappings || []).filter((m) => !knownKeys.has(mappingKey(m.type, m.froglog_id)));
    for (const m of toRemove) {
      await invoke('delete_process_mapping', { froglogId: m.froglog_id, gameType: m.type });
    }
    const mapConfigAfter = toRemove.length ? await invoke('get_process_mappings') : mapConfig;
    const loadedExe = exeByGame(mapConfigAfter.mappings || []);
    const loadedTitleFilter = titleFilterByGame(mapConfigAfter.mappings || []);
    pendingExeFor = { ...loadedExe };
    pendingTitleFilterFor = { ...loadedTitleFilter };
    savedExeFor = { ...loadedExe };
    savedTitleFilterFor = { ...loadedTitleFilter };
    mappingsAllRows = dedupeLatestByTitle([
      ...(games || []).map((g) => ({ id: g.id, title: g.title || `#${g.id}`, type: g.session_tracking ? 'session' : 'regular', steamLaunchId: g.steam_launch_id == null ? null : String(g.steam_launch_id) })),
      ...(liveService || []).map((g) => ({ id: g.id, title: g.title || `#${g.id}`, type: 'live', steamLaunchId: g.steam_launch_id == null ? null : String(g.steam_launch_id) })),
    ]);
    mappingsMode = 'regular';
    mappingsPage = 0;
    mappingsSearch = '';
    const searchEl = $('mappingsSearch');
    if (searchEl) searchEl.value = '';
    const asRegEl = $('mappingsAutoSubmitRegular');
    if (asRegEl) asRegEl.checked = !!mapConfigAfter.auto_submit_regular;
    const asLiveEl = $('mappingsAutoSubmitLive');
    if (asLiveEl) asLiveEl.checked = !!mapConfigAfter.auto_submit_live;
    const asSessionEl = $('mappingsAutoSubmitSession');
    if (asSessionEl) asSessionEl.checked = !!mapConfigAfter.auto_submit_session;
    const shareNowEl = $('shareNowPlaying');
    if (shareNowEl) {
      shareNowEl.checked = !!mapConfigAfter.share_now_playing;
      console.log('[LilyPad] share_now_playing loaded as:', shareNowEl.checked);
    }
    const remoteControlEl = $('remoteControl');
    if (remoteControlEl) remoteControlEl.checked = !!mapConfigAfter.remote_control;
    const localAchEl = $('localSteamAchievements');
    if (localAchEl) localAchEl.checked = !!mapConfigAfter.local_steam_achievements;
    const deviceNameEl = $('deviceName');
    if (deviceNameEl) deviceNameEl.value = mapConfigAfter.device_name || '';
    const detectUnmappedEl = $('detectUnmappedGames');
    if (detectUnmappedEl) detectUnmappedEl.checked = !mapConfigAfter.disable_unmapped_game_detection;
    tableWrap.hidden = false;
    renderMappingsTable();
  } catch (e) {
    errEl.textContent = 'Could not load data. ' + (e && e.message ? e.message : String(e)) + ' Log in via Settings if needed.';
  }
}

function setMappingsMode(mode) {
  mappingsMode = mode;
  mappingsPage = 0;
  mappingsSearch = '';
  const searchEl = $('mappingsSearch');
  if (searchEl) searchEl.value = '';
  renderMappingsTable();
}

function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = s == null ? '' : s;
  return div.innerHTML;
}
function escapeAttr(s) {
  return escapeHtml(s == null ? '' : s).replace(/"/g, '&quot;');
}

function norm(v) {
  return (v || '').trim();
}

/** Returns a Set of mapping keys that conflict with each other.
Conflict = two different entries sharing the same exe where:
- Both have no title filter, OR
- Both have the same (non-empty) title filter, OR
- One has no filter when multiple games share the exe */
function detectConflicts() {
    const conflicts = new Set();
    const byExe = {};
    // Only compare mappings for rows still visible in the table -- a mapping left over on an
    // older, now-hidden replay duplicate (see dedupeLatestByTitle) shouldn't flag a conflict
    // the user has no row to see or fix.
    const visibleKeys = new Set(mappingsAllRows.map((r) => mappingKey(r.type, r.id)));

    for (const [key, exe] of Object.entries(pendingExeFor)) {
        if (!visibleKeys.has(key)) continue;
        if (!exe) continue;
        const exeLower = exe.toLowerCase();
        if (!byExe[exeLower]) byExe[exeLower] = [];
        byExe[exeLower].push({ 
            key, 
            titleFilter: norm(pendingTitleFilterFor[key]).toLowerCase() 
        });
    }
    
    for (const [exeLower, entries] of Object.entries(byExe)) {
        if (entries.length < 2) continue;
        
        // Check if any entry is missing a filter when there are multiple games
        const hasMissingFilter = entries.some(e => !e.titleFilter);
        
        for (let i = 0; i < entries.length; i++) {
            for (let j = i + 1; j < entries.length; j++) {
                const a = entries[i], b = entries[j];
                const aBare = !a.titleFilter, bBare = !b.titleFilter;
                const sameFilter = a.titleFilter && b.titleFilter && a.titleFilter === b.titleFilter;
                
                // Conflict if: both missing filters, same filter, OR missing filter when multiple exist
                if ((aBare && bBare) || sameFilter || (hasMissingFilter && entries.length > 1)) {
                    conflicts.add(a.key);
                    conflicts.add(b.key);
                }
            }
        }
    }
    
    return conflicts;
}

/** Update conflict highlights, Apply button enabled state, and error text. */
function refreshMappingsState() {
    const conflicts = detectConflicts();
    
    // Dirty check: any key where pending differs from saved
    const allKeys = new Set([
        ...Object.keys(pendingExeFor),
        ...Object.keys(savedExeFor),
        ...Object.keys(pendingTitleFilterFor),
        ...Object.keys(savedTitleFilterFor),
    ]);
    let hasDirty = false;
    for (const k of allKeys) {
        if (norm(pendingExeFor[k]) !== norm(savedExeFor[k]) ||
            norm(pendingTitleFilterFor[k]) !== norm(savedTitleFilterFor[k])) {
            hasDirty = true;
            break;
        }
    }

    // Highlight conflicting exe and title-filter inputs in visible rows
    document.querySelectorAll('.mappings-exe, .mappings-title-filter').forEach((input) => {
        const key = mappingKey(input.dataset.type, input.dataset.id);
        input.classList.toggle('mappings-exe-conflict', conflicts.has(key));
    });
    
    // Highlight mode switch buttons whose tab contains conflicts. "regular" and "session" both
    // live under the merged "Games" tab now, so that button lights up if either has a conflict
    // (computed as an OR per button, not a naive last-write-wins loop over both type keys).
    const conflictTypes = new Set([...conflicts].map((k) => k.split(':')[0]));
    const gamesBtn = $('mappingsSwitchGames');
    if (gamesBtn) gamesBtn.classList.toggle('mappings-switch-conflict', conflictTypes.has('regular') || conflictTypes.has('session'));
    const liveBtn = $('mappingsSwitchLive');
    if (liveBtn) liveBtn.classList.toggle('mappings-switch-conflict', conflictTypes.has('live'));
    
    // Apply button state
    const applyBtn = $('mappingsApply');
    if (applyBtn) {
        applyBtn.disabled = conflicts.size > 0 || !hasDirty;
    }
    
    // Error/conflict message
    const errEl = $('mappingsError');
    if (errEl) {
        if (conflicts.size > 0) {
            // Check what type of conflict
            const byExe = {};
            for (const [key, exe] of Object.entries(pendingExeFor)) {
                if (!exe) continue;
                const exeLower = exe.toLowerCase();
                if (!byExe[exeLower]) byExe[exeLower] = [];
                byExe[exeLower].push({ 
                    key, 
                    titleFilter: norm(pendingTitleFilterFor[key]) 
                });
            }
            
            const hasMissingFilter = Object.values(byExe).some(entries => 
                entries.length > 1 && entries.some(e => !e.titleFilter)
            );
            
            if (hasMissingFilter) {
                errEl.textContent = 'A window title filter is required when multiple games share the same executable. Add unique filters to distinguish them.';
            } else {
                errEl.textContent = 'Conflicted mappings highlighted in red. Each mapping must have a unique executable or title filter combination.';
            }
        } else if (errEl.textContent.includes('Conflicted') || errEl.textContent.includes('Window Title Filter')) {
            errEl.textContent = '';
        }
    }
}

async function onExeBrowse(e) {
  const btn = e.target;
  const cell = btn.closest('.mappings-exe-cell');
  const input = cell && cell.querySelector('.mappings-exe');
  if (!input) return;
  try {
    const path = await invoke('pick_exe_file');
    if (path && typeof path === 'string') {
      const name = path.replace(/^.*[/\\]/, '');
      if (name) {
        pendingExePathFor[mappingKey(input.dataset.type, parseInt(input.dataset.id, 10))] = path;
        input.value = name;
        input.dispatchEvent(new Event('blur', { bubbles: true }));
      }
    }
  } catch (err) {
    const errEl = $('mappingsError');
    if (errEl) errEl.textContent = String(err);
  }
}

function onExeBlur(e) {
  const input = e.target;
  const gameType = input.dataset.type;
  const gameId = parseInt(input.dataset.id, 10);
  const key = mappingKey(gameType, gameId);
  pendingExeFor[key] = input.value.trim();
  refreshMappingsState();
}

function onTitleFilterBlur(e) {
  const input = e.target;
  const gameType = input.dataset.type;
  const gameId = parseInt(input.dataset.id, 10);
  const key = mappingKey(gameType, gameId);
  pendingTitleFilterFor[key] = input.value.trim();
  refreshMappingsState();
}

async function doApply() {
    const errEl = $('mappingsError');
    if (errEl) errEl.textContent = '';

    const allKeys = new Set([
        ...Object.keys(pendingExeFor),
        ...Object.keys(savedExeFor),
    ]);
    const needsSessionEnable = [];

    for (const key of allKeys) {
        const [gameType, idStr] = key.split(':');
        const gameId = parseInt(idStr, 10);
        const newExe = norm(pendingExeFor[key]);
        const oldExe = norm(savedExeFor[key]);
        const newFilter = norm(pendingTitleFilterFor[key]) || null;
        const oldFilter = norm(savedTitleFilterFor[key]) || null;

        if (newExe === oldExe && newFilter === oldFilter) continue;

        try {
            if (newExe) {
                const row = mappingsAllRows.find((r) => mappingKey(r.type, r.id) === key);
                // Any "regular" row being actively (re)saved here gets promoted to
                // "session" -- matches LilyPad's own auto-link behavior, and is why the mode
                // switch above no longer distinguishes them.
                const effectiveType = gameType === 'regular' ? 'session' : gameType;
                if (gameType === 'regular') needsSessionEnable.push(gameId);
                await invoke('save_process_mapping', {
                    process: newExe,
                    gameType: effectiveType,
                    froglogId: gameId,
                    title: (row && row.title) || undefined,
                    titleFilter: newFilter || undefined,
                    exePath: pendingExePathFor[key] || undefined,
                });
                delete pendingExePathFor[key];
            } else {
                await invoke('delete_process_mapping', { froglogId: gameId, gameType });
            }
            savedExeFor[key] = newExe;
            savedTitleFilterFor[key] = newFilter || '';
        } catch (err) {
            if (errEl) {
                // Provide more specific error messages
                if (err.includes('Window Title Filter is required')) {
                    errEl.textContent = 'Filter Required: ' + err;
                } else if (err.includes('Multiple games are mapped')) {
                    errEl.textContent = 'Configuration Error: ' + err;
                } else {
                    errEl.textContent = String(err);
                }
            }
            return;
        }
    }

    // Enable session tracking server-side for anything just promoted, in the background --
    // doesn't block the "saved successfully" message below, and enable_session_tracking is
    // idempotent (checks the game's current state itself) so this is safe to fire even if it
    // races with something else touching the same game.
    for (const gameId of needsSessionEnable) {
        invoke('enable_session_tracking', { gameId }).catch((e) => {
            console.warn('[LilyPad] failed to enable session tracking:', e);
        });
    }

    refreshMappingsState();
    
    // If successful, show success message briefly
    if (errEl && !errEl.textContent) {
        errEl.style.color = 'green';
        errEl.textContent = 'Mappings saved successfully!';
        setTimeout(() => {
            errEl.textContent = '';
            errEl.style.color = '';
        }, 3000);
    }
}
// Where Pending Submissions / New Games were opened from, so Back returns there. Defaults to
// Configure: the tray items open these views with no previous screen behind them, and Configure
// is where they conceptually belong.
let subViewOrigin = 'mappingsView';

/// Opens one of the sub-views, remembering what it was opened from.
function openSubView(id, load) {
  subViewOrigin = currentView === 'mainView' ? 'mainView' : 'mappingsView';
  showView(id);
  load();
}

function goBackFromSubView() {
  if (subViewOrigin === 'mainView') {
    showView('mainView');
    loadMainView();
  } else {
    showView('mappingsView');
    loadMappingsView();
  }
}

// Post-play popup (shown when session-ended fires)
let pendingSession = null;

/** Hours for FrogLog: 2 decimal places, minimum 0.01. */
function roundHoursForFroglog(hours) {
  const rounded = Math.round(hours * 100) / 100;
  return rounded < 0.01 ? 0.01 : rounded;
}

function showPostPlay(data) {
  pendingSession = data;
  // A fresh session gets a fresh button. Without this the in-flight guard from the previous
  // submission persists and the next session can never be submitted at all.
  submitInFlight = false;
  const submitBtn = document.querySelector('#sessionView button[type="submit"]');
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Submit to FrogLog';
  }
  const mapping = data.mapping || {};
  const title = mapping.title || `Game #${mapping.froglogId || ''}`;
  $('sessionHeader').textContent = data.forced ? 'Session Ended (Forced)' : 'Session Ended';
  $('sessionGameTitle').textContent = title;
  $('sessionDuration').textContent = formatDuration(data.durationSecs || 0);
  $('sessionNotes').value = '';
  $('sessionSpoiler').checked = false;
  $('sessionHidePublic').checked = false;
  const hasNotes = mapping.type === 'live' || mapping.type === 'session';
  const notesWrap = $('sessionNotesWrap');
  if (notesWrap) notesWrap.hidden = !hasNotes;
  $('sessionError').textContent = '';
  showView('sessionView', { height: hasNotes ? 284 : 155 });
}

// Guards against a second submit while the first is still in flight. A submission is a network
// round trip that can take seconds, and the button stays clickable throughout; without this,
// an impatient double-click sends the session twice. The server now deduplicates on sync_ref so
// the damage is bounded, but the UI should not be sending requests it knows are redundant.
let submitInFlight = false;

async function onSubmitSession(e) {
  e.preventDefault();
  if (!pendingSession || submitInFlight) return;
  const mapping = pendingSession.mapping || {};
  const gameId = mapping.froglogId;
  const gameType = mapping.type || 'regular';
  const hasNotes = gameType === 'live' || gameType === 'session';
  const notes = hasNotes ? ($('sessionNotes').value.trim() || null) : null;
  const spoiler = hasNotes ? $('sessionSpoiler').checked : false;
  const isPublic = hasNotes ? !$('sessionHidePublic').checked : true;
  const errEl = $('sessionError');
  errEl.textContent = '';
  const rawHours = (pendingSession.durationSecs || 0) / 3600;
  const hours = roundHoursForFroglog(rawHours);
  const submitBtn = e.target && e.target.querySelector('button[type="submit"]');
  submitInFlight = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting…';
  }
  try {
    const result = await invoke('submit_session', {
      gameType,
      gameId,
      hours,
      notes,
      spoiler,
      isPublic,
      title: (pendingSession.mapping && pendingSession.mapping.title) || null,
      // Settles the durable session record this popup was opened for, rather than the popup
      // owning the session itself. Absent for a session recorded before this build.
      ledgerId: pendingSession.ledgerId || null,
    });
    if (result && result.queued) {
      // Queued is terminal for this popup: the session is safely recorded and now belongs to
      // Pending Submissions. Re-enabling Submit would invite the user to fire a second request
      // at something already queued, so the button stays out of action.
      errEl.style.color = 'orange';
      errEl.textContent = 'Submission failed, session saved to Pending Submissions. Re-login or check your connection, then retry from the tray.';
      if (submitBtn) submitBtn.textContent = 'Queued';
      pendingSession = null;
      invoke('refresh_tray_menu').catch(() => {});
      return;
    }
    errEl.style.color = '';
    pendingSession = null;
    invoke('hide_window').catch(() => {});
  } catch (err) {
    // A thrown error means the command itself failed rather than the submission being queued,
    // so the session is still this popup's to deal with — allow another attempt.
    errEl.textContent = String(err);
    submitInFlight = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Submit to FrogLog';
    }
  }
}

function onSkipSession() {
  // Declining a session discards its durable record. Without this it stayed in the "ended but
  // not submitted" state and turned up in Pending Submissions as if it were a failed one.
  const ledgerId = (pendingSession && pendingSession.ledgerId) || null;
  pendingSession = null;
  invoke('discard_session', { ledgerId })
    .catch((e) => console.warn('[LilyPad] could not discard session:', e))
    .finally(() => {
      invoke('refresh_tray_menu').catch(() => {});
      invoke('hide_window').catch(() => {});
    });
}

// Session-ended event from backend
listen('session-ended', (event) => {
  showPostPlay(event.payload);
});

// A write to the durable session store failed. Surface it rather than letting the app carry on
// looking healthy while sessions are not being recorded.
listen('storage-error', () => {
  loadMainView().catch(() => {});
});

// Tray "Configure…" opens window and asks frontend to show mappings view
listen('open-mappings', () => {
  showView('mappingsView');
  loadMappingsView();
});

// Tray "About" opens main view
listen('show-main', () => {
  showView('mainView');
  loadMainView();
});

// Tray "Pending Submissions" opens pending view
listen('show-pending', () => {
  subViewOrigin = 'mappingsView';
  showView('pendingView');
  loadPendingView();
});

// Tray "New Games" (or the "Session Recorded" notification button) opens the New Games view
listen('show-new-games', () => {
  subViewOrigin = 'mappingsView';
  showView('newGamesView');
  loadNewGamesView();
});

// Tray "Link Remote Device…" opens the remote devices view
listen('show-phones', () => {
  subViewOrigin = 'mappingsView';
  showView('phonesView');
  loadPhonesView();
});
// A remote device has started pairing and is waiting for its PIN to be typed here.
listen('lan-pairing-requested', (event) => {
  if (currentView !== 'phonesView') {
    subViewOrigin = 'mappingsView';
    showView('phonesView');
  }
  loadPhonesView().then(() => {
    setPhonesMessage('\u201c' + event.payload + '\u201d wants to link. Enter its code.');
    $('lanPairPanel').hidden = false;
    $('lanPin').focus();
  });
});
listen('lan-paired', (event) => {
  resetPairingFields();
  loadPhonesView().then(() => {
    flashPhonesMessage('Linked ' + event.payload + '.');
  });
});
// The PIN typed was not right: it can be typed again until the tries run out.
listen('lan-pin-wrong', (event) => {
  const remaining = event.payload;
  loadPhonesView().then(() => {
    $('lanPin').value = '';
    updateLinkButton();
    if (remaining > 0) {
      setPhonesMessage('That PIN was not right. Enter the code again.', true);
      $('lanPin').focus();
    } else {
      resetPairingFields();
      flashPhonesMessage('Too many attempts.', true);
    }
  });
});
listen('lan-pairing-failed', () => {
  resetPairingFields();
  loadPhonesView().then(() => {
    flashPhonesMessage('That code was not right. Start again from the other device.', true);
  });
});


// Tray "Logout" (or after logout) show login view
listen('show-login', () => {
  showView('loginView');
});

// Init: check if we have auth
async function init() {
  loadVersion();
  try {
    const auth = await invoke('get_auth_config');
    if (auth && auth.token) {
      showView('mainView');
      loadMainView();
      return;
    }
  } catch (_) {}
  showView('loginView');
}

// Render app shell first (elements must exist before we bind or call init)
const app = document.getElementById('app');
app.innerHTML = `
  <div data-view id="loginView">
    <div class="page-header"><h2>LilyPad – Login</h2><span class="app-version"></span></div>
    <p class="muted">Enter your FrogLog credentials. The app runs in the system tray and tracks game time when you have process mappings set up.</p>
    <form id="loginForm">
      <label>Username</label>
      <input type="text" id="username" required autocomplete="username" />
      <label>Password</label>
      <input type="password" id="password" required autocomplete="current-password" />
      <label class="mappings-auto-submit-label"><input type="checkbox" id="rememberMe" checked /> Remember me</label>
      <p id="loginError" class="error"></p>
      <button type="submit">Log in</button>
    </form>
  </div>
  <div data-view id="mainView" hidden>
    <div class="page-header">
      <h2>LilyPad <small class="about-subtitle">for FrogLog</small></h2>
      <span class="app-version"></span>
    </div>
    <p id="pendingNotice" class="pending-notice" hidden></p>
    <p>A lightweight system tray companion for <a href="#" class="ext-link" data-url="https://froglog.co.uk/">FrogLog</a>, the personal game tracking app. LilyPad watches for game processes in the background and prompts you to log a session when you stop playing, including automatically noticing games you haven't linked yet.</p>
    <button type="button" id="mainOpenConfigure" class="main-configure-btn">Configure Games…</button>
    <hr />
    <p class="muted about-steps-heading"><strong>Getting started</strong></p>
    <ol class="about-steps muted">
      <li>Right-click the tray icon and choose <strong>Configure…</strong> to link a game's <code>.exe</code> to its FrogLog entry, or add folders of non-Steam games for LilyPad to watch.</li>
      <li>Launch your game as normal. Linked games are tracked automatically, and LilyPad also detects Steam or watched-folder games you haven't linked yet.</li>
      <li>When you close a linked game, this window (or a notification) appears so you can submit the session. For a newly detected game, resolve it under <strong>New Games</strong> in Configure.</li>
    </ol>
  </div>
  <div data-view id="mappingsView" hidden>
    <div class="mappings-scrollable">
      <div class="page-header"><h2>Configuration</h2><span class="app-version"></span></div>
      <p id="mappingsPendingNotice" class="pending-notice" hidden></p>
      <p id="mappingsNewGamesNotice" class="pending-notice" hidden></p>
      <p class="muted">Type the executable name (e.g. <code>game.exe</code>) in the exe column. Once a session ends, LilyPad will prompt you to log the session.</p>
      <!-- Named after what the game is and what actually gets sent, not after LilyPad's
           internal "regular"/"session"/"live" type names. The first one deliberately says play
           time rather than sessions: a game without session tracking has no sessions to log,
           so that submission only adds hours to the game's total (see update_game_hours). -->
      <!-- Two columns, filled row by row, in the same order as the GTK build's grid. -->
      <div class="mappings-settings-grid">
        <label class="mappings-auto-submit-label"><input type="checkbox" id="mappingsAutoSubmitRegular" /> Auto-submit play time to games without session tracking</label>
        <label class="mappings-auto-submit-label"><input type="checkbox" id="mappingsAutoSubmitSession" /> Auto-submit sessions to games with session tracking</label>
        <label class="mappings-auto-submit-label"><input type="checkbox" id="mappingsAutoSubmitLive" /> Auto-submit live service sessions</label>
        <label class="mappings-auto-submit-label"><input type="checkbox" id="shareNowPlaying" /> Enable online presence on FrogLog</label>
        <label class="mappings-auto-submit-label"><input type="checkbox" id="detectUnmappedGames" /> Detect games not in your FrogLog library</label>
        <label class="mappings-auto-submit-label"><input type="checkbox" id="checkForUpdates" /> Check for LilyPad updates automatically</label>
        <label class="mappings-auto-submit-label"><input type="checkbox" id="remoteControl" /> Enable remote control from FrogLog</label>
        <label class="mappings-auto-submit-label"><input type="checkbox" id="localSteamAchievements" /> Attempt to sync trophies from outside of Steam</label>
        <!-- Shown in FrogLog's Quick Session bar ("Tracked by LilyPad on ..."). Per install, not
             per account. Blank: the bar just says "Tracked by LilyPad". -->
        <label class="mappings-auto-submit-label mappings-device-name">Device name <input type="text" id="deviceName" maxlength="40" /></label>
      </div>
      <div class="mappings-switch-row">
        <div class="mappings-switch">
          <button type="button" id="mappingsSwitchGames" class="active">Games</button>
          <button type="button" id="mappingsSwitchLive">Live service</button>
        </div>
        <div class="mappings-switch-row-end">
          <button type="button" id="mappingsOpenWatchedDirs" class="mappings-watched-dirs-btn">Non-Steam Games…</button>
          <button type="button" id="mappingsOpenExcludedGames" class="mappings-watched-dirs-btn">Excluded Games…</button>
          <button type="button" id="mappingsOpenRemoteDevices" class="mappings-watched-dirs-btn">Manage Remote Devices…</button>
        </div>
      </div>
      <div class="mappings-search-wrap"><input type="search" id="mappingsSearch" class="mappings-search" placeholder="Search…" /></div>
      <p id="mappingsError" class="error"></p>
      <div id="mappingsTableWrap" class="mappings-table-wrap">
        <table class="mappings-table">
          <thead><tr><th>Game</th><th>exe</th><th class="mappings-th-window-title">Window title filter</th><th></th></tr></thead>
          <tbody id="mappingsTableBody"></tbody>
        </table>
      </div>
      <div id="mappingsPagination" class="mappings-pagination" hidden>
        <button type="button" id="mappingsPrev"><svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><polyline points="15 18 9 12 15 6"/></svg> Prev</button>
        <span id="mappingsPageInfo"></span>
        <button type="button" id="mappingsNext">Next <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px"><polyline points="9 18 15 12 9 6"/></svg></button>
      </div>
    </div>
    <div class="mappings-footer">
      <button type="button" id="mappingsApply" disabled>Apply</button>
    </div>
  </div>
  <div data-view id="sessionView" hidden>
    <div class="page-header"><h2 id="sessionHeader">Session Ended</h2><span class="app-version"></span></div>
    <p><strong id="sessionGameTitle"></strong> – <span id="sessionDuration"></span></p>
    <form id="sessionForm">
      <div id="sessionNotesWrap" hidden>
        <label>Notes (optional)</label>
        <textarea id="sessionNotes" rows="2"></textarea>
        <div class="session-checkboxes">
          <label class="session-check-label"><input type="checkbox" id="sessionSpoiler" /> Contains spoilers</label>
          <label class="session-check-label"><input type="checkbox" id="sessionHidePublic" /> Hide from public</label>
        </div>
      </div>
      <p id="sessionError" class="error"></p>
      <div class="session-form-actions">
        <button type="submit">Submit to FrogLog</button>
        <button type="button" id="skipSession">Do not record session</button>
      </div>
    </form>
  </div>
  <div data-view id="pendingView" hidden>
    <div class="page-header"><h2>Pending Submissions</h2><span class="app-version"></span></div>
    <p class="muted">These sessions failed to submit. Logout and back in from the system tray to refresh your token, or check your connection, then use the retry button to resubmit them.</p>
    <div id="pendingList" class="pending-list"></div>
    <div class="mappings-footer">
      <button type="button" id="pendingBack">Back</button>
    </div>
  </div>
  <div data-view id="newGamesView" hidden>
    <div class="page-header"><h2>New Games</h2><span class="app-version"></span></div>
    <p class="muted">LilyPad noticed you playing these but they're not in your FrogLog library yet. Create a new entry for one, or log the hours against a game you already have.</p>
    <div id="newGamesList" class="pending-list"></div>
    <div class="mappings-footer">
      <button type="button" id="newGamesBack">Back</button>
    </div>
  </div>
  <div data-view id="phonesView" hidden>
    <div class="mappings-scrollable">
    <div class="page-header"><h2>Manage Remote Devices</h2><span class="app-version"></span></div>
    <p class="muted">Start games on this PC from the FrogLog app on another device, over your home network. Nothing goes through the internet, and only devices you link here can do anything.</p>
    <label class="mappings-auto-submit-label"><input type="checkbox" id="lanEnabled" /> Allow connections from remote devices</label>
    <label class="mappings-auto-submit-label"><input type="checkbox" id="lanAsk" /> Ask me on this PC before launching a game</label>
    <div class="lan-port-row">
      <label class="lan-port-label">Listening port <input type="number" id="lanPort" min="1024" max="65535" step="1" /></label>
      <button type="button" id="lanPortApply" disabled>Apply</button>
      <span id="lanPortStatus"></span>
    </div>
    <p id="lanPortNote" class="muted"></p>
    <p id="lanPairMessage" class="muted"></p>
    <div id="lanPairPanel" hidden>
      <form id="lanPinForm" class="lan-pair-row">
        <label class="lan-field lan-field-pin">PIN<input type="text" id="lanPin" inputmode="numeric" maxlength="4" autocomplete="off" /></label>
        <label class="lan-field lan-field-name">Friendly name<input type="text" id="lanDeviceName" maxlength="60" autocomplete="off" /></label>
        <button type="submit" id="lanLink" disabled>Link</button>
        <button type="button" id="lanCancelPairing">Cancel</button>
      </form>
    </div>
    <div class="lan-linked-header">
      <h3>Linked remote devices</h3>
      <button type="button" id="lanUnpairAll" class="watched-dir-remove" hidden>Unlink all remote devices</button>
    </div>
    <p id="lanAccountNote" class="muted"></p>
    <div id="lanPhones" class="watched-dirs-list"></div>
    </div>
    <div class="mappings-footer">
      <button type="button" id="phonesBack">Back</button>
    </div>
  </div>
  <div data-view id="watchedDirsView" hidden>
    <div class="page-header"><h2>Non-Steam Games</h2><span class="app-version"></span></div>
    <p class="muted">LilyPad scans these folders for games (each subfolder counts as one game) and adds new ones to New Games.</p>
    <div id="watchedDirsList" class="watched-dirs-list"></div>
    <button type="button" id="watchedDirsAdd">Add Folder…</button>
    <div class="mappings-footer">
      <button type="button" id="watchedDirsBack">Back</button>
    </div>
  </div>
  <div data-view id="excludedGamesView" hidden>
    <div class="page-header"><h2>Excluded Games</h2><span class="app-version"></span></div>
    <p class="muted">Some Steam apps aren't really games but install exactly like one (e.g. Wallpaper Engine). Exclude them here and LilyPad will never detect or track sessions for them.</p>
    <div id="excludedGamesList" class="watched-dirs-list"></div>
    <div id="excludedGamesAddPanel" class="excluded-games-add-panel" hidden>
      <select id="excludedGamesSelect"></select>
      <button type="button" id="excludedGamesConfirm">Exclude</button>
    </div>
    <button type="button" id="excludedGamesAdd">Exclude a Game…</button>
    <div class="mappings-footer">
      <button type="button" id="excludedGamesBack">Back</button>
    </div>
  </div>
`;

document.addEventListener('click', (e) => {
  const link = e.target.closest('.ext-link');
  if (link) {
    e.preventDefault();
    invoke('open_url', { url: link.dataset.url }).catch(() => {});
  }
});
document.getElementById('loginForm').addEventListener('submit', onLogin);
document.getElementById('sessionForm').addEventListener('submit', onSubmitSession);
document.getElementById('skipSession').addEventListener('click', onSkipSession);
$('mappingsSwitchGames').addEventListener('click', () => setMappingsMode('regular'));
$('mappingsSwitchLive').addEventListener('click', () => setMappingsMode('live'));
$('mappingsPrev').addEventListener('click', () => { mappingsPage--; renderMappingsTable(); });
$('mappingsNext').addEventListener('click', () => { mappingsPage++; renderMappingsTable(); });
$('mappingsSearch').addEventListener('input', (e) => { mappingsSearch = e.target.value; mappingsPage = 0; renderMappingsTable(); });
$('mappingsApply').addEventListener('click', doApply);
async function saveAutoSubmit() {
  try {
    await invoke('save_auto_submit', { regular: !!$('mappingsAutoSubmitRegular').checked, live: !!$('mappingsAutoSubmitLive').checked, session: !!$('mappingsAutoSubmitSession').checked });
    const mc = await invoke('get_process_mappings');
    const liveEl = $('mappingsAutoSubmitLive');
    const sessionEl = $('mappingsAutoSubmitSession');
    if (liveEl) liveEl.checked = !!mc.auto_submit_live;
    if (sessionEl) sessionEl.checked = !!mc.auto_submit_session;
  } catch (_) {}
}
function saveShareNowPlaying() {
  const share = !!$('shareNowPlaying').checked;
  console.log('[LilyPad] saveShareNowPlaying toggled to:', share);
  invoke('save_now_playing_share', { share }).catch((err) => {
    console.error('[LilyPad] save_now_playing_share error:', err);
  });
}
// "Enable remote control from FrogLog": pause/resume this session from FrogLog's Quick Session
// bar (lilypad_core::remote). Reverted if it couldn't be saved.
function saveRemoteControl(e) {
  const enabled = !!e.target.checked;
  invoke('save_remote_control', { enabled }).catch((err) => {
    console.error('[LilyPad] save_remote_control error:', err);
    e.target.checked = !enabled;
  });
}
// "Attempt to sync trophies from outside of Steam" (lilypad_core::steam_stats). Reverted if it couldn't be saved.
function saveLocalAchievements(e) {
  const enabled = !!e.target.checked;
  invoke('save_local_achievements', { enabled }).catch((err) => {
    console.error('[LilyPad] save_local_achievements error:', err);
    e.target.checked = !enabled;
  });
}
function saveUnmappedDetection() {
  const enabled = !!$('detectUnmappedGames').checked;
  invoke('save_unmapped_detection', { disabled: !enabled }).catch((err) => {
    console.error('[LilyPad] save_unmapped_detection error:', err);
  });
}
$('mappingsAutoSubmitRegular').addEventListener('change', saveAutoSubmit);
$('mappingsAutoSubmitLive').addEventListener('change', saveAutoSubmit);
$('mappingsAutoSubmitSession').addEventListener('change', saveAutoSubmit);
$('shareNowPlaying').addEventListener('change', saveShareNowPlaying);
$('remoteControl').addEventListener('change', saveRemoteControl);
$('localSteamAchievements').addEventListener('change', saveLocalAchievements);
// Saved when the field is left or Enter is pressed ('change'), not on every keystroke.
$('deviceName').addEventListener('change', (e) => {
  invoke('save_device_name', { name: e.target.value }).catch((err) => {
    console.error('[LilyPad] save_device_name error:', err);
  });
});
$('detectUnmappedGames').addEventListener('change', saveUnmappedDetection);
$('checkForUpdates').addEventListener('change', (e) => {
  const enabled = !!e.target.checked;
  invoke('set_update_checks', { enabled }).then(() => {
    // Off also drops an update already found (the tray item goes too); on re-checks, and the
    // `update-available` event brings the link back if there is one.
    if (!enabled) {
      availableUpdate = null;
      loadVersion();
    }
  }).catch((err) => {
    console.error('[LilyPad] set_update_checks error:', err);
    e.target.checked = !enabled;
  });
});
$('watchedDirsAdd').addEventListener('click', async () => {
  const path = await invoke('pick_directory').catch(() => null);
  if (!path) return;
  await invoke('add_watched_directory', { path }).catch((err) => {
    console.error('[LilyPad] add_watched_directory error:', err);
  });
  loadWatchedDirectories();
});
$('mainOpenConfigure').addEventListener('click', () => { showView('mappingsView'); loadMappingsView(); });
$('pendingBack').addEventListener('click', goBackFromSubView);
$('newGamesBack').addEventListener('click', goBackFromSubView);
$('phonesBack').addEventListener('click', () => { goBackFromSubView(); });
$('lanEnabled').addEventListener('change', async (e) => {
  const enabled = !!e.target.checked;
  try {
    await invoke('lan_set_enabled', { enabled });
  } catch (err) {
    console.error('[LilyPad] lan_set_enabled error:', err);
    e.target.checked = !enabled;
  }
  loadPhonesView();
});
$('lanAsk').addEventListener('change', (e) => {
  const ask = !!e.target.checked;
  invoke('lan_set_ask_before_launch', { ask }).catch((err) => {
    console.error('[LilyPad] lan_set_ask_before_launch error:', err);
    e.target.checked = !ask;
  });
});
// Apply checks that the port is free and switches to it. A port that can't be used leaves the old one running and says why.
$('lanPort').addEventListener('input', updatePortApply);
$('lanPort').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('lanPortApply').click(); });
$('lanPortApply').addEventListener('click', async () => {
  const port = Number($('lanPort').value);
  $('lanPortApply').disabled = true;
  try {
    await invoke('lan_set_port', { port });
    flashPortStatus('Applied', false);
  } catch (err) {
    flashPortStatus('Failed to apply', true, String(err));
    $('lanPort').value = lanPortSaved;
  }
  loadPhonesView();
});
$('lanPin').addEventListener('input', (e) => {
  // Digits only.
  e.target.value = e.target.value.replace(/\D/g, '');
  updateLinkButton();
});
$('lanPinForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('lanLink').disabled) return;
  try {
    await invoke('lan_submit_pin', { pin: $('lanPin').value, name: $('lanDeviceName').value });
    setPhonesMessage('Checking…');
  } catch (err) {
    setPhonesMessage(String(err), true);
  }
});
$('lanCancelPairing').addEventListener('click', async () => {
  await invoke('lan_cancel_pairing').catch(() => {});
  $('lanPin').value = '';
  updateLinkButton();
  setPhonesMessage('');
  loadPhonesView();
});
$('lanUnpairAll').addEventListener('click', async () => {
  await invoke('lan_unpair_all').catch(() => {});
  loadPhonesView();
});
$('mappingsOpenWatchedDirs').addEventListener('click', () => {
  showView('watchedDirsView');
  loadWatchedDirectories();
});
$('watchedDirsBack').addEventListener('click', () => { showView('mappingsView'); loadMappingsView(); });
// Back from Remote Devices returns here, since this is where it was opened from.
$('mappingsOpenRemoteDevices').addEventListener('click', () => openSubView('phonesView', loadPhonesView));
$('mappingsOpenExcludedGames').addEventListener('click', () => {
  showView('excludedGamesView');
  loadExcludedGames();
});
$('excludedGamesBack').addEventListener('click', () => { showView('mappingsView'); loadMappingsView(); });
$('excludedGamesAdd').addEventListener('click', async () => {
  const panel = $('excludedGamesAddPanel');
  const select = $('excludedGamesSelect');
  const wasHidden = panel.hidden;
  panel.hidden = !panel.hidden;
  if (!wasHidden) return;

  select.innerHTML = '<option value="">Loading…</option>';
  const [installed, excluded] = await Promise.all([
    invoke('get_installed_games').catch(() => []),
    invoke('get_excluded_apps').catch(() => []),
  ]);
  const excludedIds = new Set((excluded || []).map((e) => e.appid));
  const candidates = (installed || []).filter((g) => !excludedIds.has(g.appid) && !g.appid.startsWith('local:'));
  select.innerHTML = candidates.length
    ? candidates.map((g) => `<option value="${escapeAttr(g.appid)}" data-name="${escapeAttr(g.name)}">${escapeHtml(g.name)} (${escapeHtml(g.appid)})</option>`).join('')
    : '<option value="">No eligible installed games detected</option>';
});
$('excludedGamesConfirm').addEventListener('click', async () => {
  const select = $('excludedGamesSelect');
  const appid = select.value;
  if (!appid) return;
  const name = select.options[select.selectedIndex].dataset.name || appid;
  await invoke('add_excluded_app', { appid, name }).catch((err) => {
    console.error('[LilyPad] add_excluded_app error:', err);
  });
  loadExcludedGames();
});
init();
