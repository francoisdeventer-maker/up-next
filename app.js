'use strict';
const L = Logic;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const buzz = (p) => { try { navigator.vibrate && navigator.vibrate(p); } catch { /* not supported */ } };
const fmtDate = (t) => new Date(t).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' });
const fmtMins = (m) => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ' ' + (m % 60) + 'm' : ''}`);
const typeName = (i) => (i.type === 'series' ? 'Series' : 'Movie');

const ICONS = {
  home: '<path d="M3 8a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v2a2 2 0 0 0 0 4v2a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-2a2 2 0 0 0 0-4z"/><path d="M14 6v12" stroke-dasharray="2 2.6"/>',
  watching: '<rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M10.5 8.5v5l4-2.5z"/>',
  watched: '<path d="M20 6 9 17l-5-5"/>',
  stats: '<path d="M5 20v-7M12 20V4M19 20v-11"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
  filter: '<path d="M4 7h16M7 12h10M10 17h4"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  minus: '<path d="M5 12h14"/>', plus: '<path d="M12 5v14M5 12h14"/>',
  star: '<path d="m12 3 2.7 5.8 6.3.8-4.6 4.4 1.2 6.3L12 17.2 6.400 20.300l1.200-6.300L3 9.600l6.300-.8z"/>',
};
const icon = (n) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[n]}</svg>`;

/* ================= Saving on the phone ================= */
const DB = {
  db: null,
  // Android sometimes leaves storage requests unanswered, so nothing here may wait forever.
  open() {
    return new Promise((ok, no) => {
      const r = indexedDB.open('up-next', 1);
      let late = false;
      const timer = setTimeout(() => { late = true; no(new Error('Storage did not open in time')); }, 4000);
      r.onupgradeneeded = () => { r.result.createObjectStore('items', { keyPath: 'id' }); r.result.createObjectStore('kv'); };
      r.onsuccess = () => {
        clearTimeout(timer);
        const db = r.result;
        if (late) { db.close(); return; }
        db.onclose = () => { if (this.db === db) this.db = null; }; // Android can cut the connection.
        db.onversionchange = () => { db.close(); if (this.db === db) this.db = null; };
        this.db = db;
        ok();
      };
      r.onerror = () => { clearTimeout(timer); no(r.error); };
    });
  },
  // "strict" makes sure a tick is on disk before the app can be swiped away.
  async run(mode, fn) {
    if (!this.db) await this.open();
    try { return await this.once(mode, fn); } catch (e) {
      if (e.name !== 'InvalidStateError') throw e;
      this.db = null; // The connection went stale while the app was in the background.
      await this.open();
      return this.once(mode, fn);
    }
  },
  once(mode, fn) {
    return new Promise((ok, no) => {
      const t = this.db.transaction(['items', 'kv'], mode, { durability: 'strict' });
      const out = fn(t.objectStore('items'), t.objectStore('kv'));
      if (mode === 'readwrite' && t.commit) t.commit(); // Don't wait around: finish even if the app closes now.
      const timer = mode === 'readonly' ? setTimeout(() => { no(new Error('Storage did not answer in time')); try { t.abort(); } catch { /* already over */ } }, 4000) : 0;
      t.oncomplete = () => { clearTimeout(timer); ok(out && out.result); };
      t.onerror = t.onabort = () => { clearTimeout(timer); no(t.error || new Error('Storage stopped')); };
    });
  },
};
let items = [];
let settings = { seeded: false, tmdbKey: '', lastBackup: null, lastType: 'movie' };
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('up-next') : null;

async function load() {
  const [list, saved] = await Promise.all([DB.run('readonly', (i) => i.getAll()), DB.run('readonly', (_, kv) => kv.get('settings'))]);
  items = list || [];
  settings = { ...settings, ...(saved || {}) };
}
async function write(fn) {
  try {
    await DB.run('readwrite', fn);
    if (channel) channel.postMessage('changed');
    return true;
  } catch (e) {
    console.error(e);
    toast('That change couldn’t be saved. Your phone may be out of space.');
    return false;
  }
}
const find = (id) => items.find((i) => i.id === id);
function saveItem(item, quiet) {
  const n = { ...item, updated: Date.now() };
  items = find(n.id) ? items.map((i) => (i.id === n.id ? n : i)) : [...items, n];
  write((s) => s.put(n));
  if (!quiet) render();
  return n;
}
function removeItems(ids) {
  items = items.filter((i) => !ids.includes(i.id));
  write((s) => { ids.forEach((id) => s.delete(id)); });
  render();
}
function replaceAll(list) {
  items = list;
  render();
  return write((s) => { s.clear(); list.forEach((i) => s.put(i)); });
}
function saveSettings(patch) {
  settings = { ...settings, ...patch };
  return write((_, kv) => { kv.put(settings, 'settings'); });
}

/* ================= Toast ================= */
let toastTimer;
function hideToast() { clearTimeout(toastTimer); const el = $('#toast'); el.classList.remove('show'); el.innerHTML = ''; }
function toast(msg, action, label = 'Undo') {
  const el = $('#toast');
  clearTimeout(toastTimer);
  el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button type="button">${esc(label)}</button>` : ''}`;
  el.classList.add('show');
  if (action) $('button', el).onclick = () => { hideToast(); action(); };
  toastTimer = setTimeout(hideToast, action ? 8000 : 4500);
}

/* ================= Sheets and the Android back button ================= */
const overlays = [];
let depth = 0, stepping = false, syncQueued = false;
let tab = 'home';
const wantedDepth = () => overlays.length + (tab === 'home' ? 0 : 1);
function syncHistory() {
  if (syncQueued) return;
  syncQueued = true;
  setTimeout(() => {
    syncQueued = false;
    if (stepping) return;
    const want = wantedDepth();
    while (depth < want) { depth += 1; history.pushState({ d: depth }, ''); }
    if (depth > want) { stepping = true; history.go(want - depth); }
  }, 0);
}
addEventListener('popstate', (e) => {
  depth = (e.state && e.state.d) || 0;
  if (stepping) { stepping = false; syncHistory(); return; }
  while (overlays.length && wantedDepth() > depth) dropTop();
  if (wantedDepth() > depth) { tab = 'home'; render(); }
  syncHistory();
});
function focusKey(el) { return el && el.dataset && el.dataset.act ? `[data-act="${el.dataset.act}"]${el.dataset.id ? `[data-id="${el.dataset.id}"]` : ''}` : el && el.id ? '#' + el.id : ''; }
function layer() {
  $('#app').inert = overlays.length > 0;
  overlays.forEach((o, n) => { o.el.inert = n < overlays.length - 1; });
  document.body.classList.toggle('has-overlay', overlays.length > 0);
}
function openOverlay({ cls = 'sheet', label, html, refresh, onClose, sticky }) {
  hideToast(); // An old message would cover the new sheet.
  const el = document.createElement('div');
  el.className = 'overlay ' + cls;
  el.innerHTML = `<div class="panel" role="dialog" aria-modal="true" aria-label="${esc(label)}" tabindex="-1">${html || ''}</div>`;
  const o = { el, panel: el.firstElementChild, refresh, onClose, from: focusKey(document.activeElement) };
  el.addEventListener('click', (e) => { if (e.target === el && !sticky) closeOverlay(o); });
  overlays.push(o);
  $('#overlays').append(el);
  layer();
  if (refresh) refresh(o);
  o.panel.focus({ preventScroll: true });
  syncHistory();
  return o;
}
function dropTop() {
  const o = overlays.pop();
  o.el.remove();
  layer();
  if (o.onClose) o.onClose();
  const back = o.from && $(o.from, overlays.length ? overlays[overlays.length - 1].el : document);
  if (back) back.focus({ preventScroll: true });
}
function closeOverlay(o) {
  if (!overlays.includes(o)) return;
  while (overlays[overlays.length - 1] !== o) dropTop();
  dropTop();
  syncHistory();
}
function closeAll() { while (overlays.length) dropTop(); syncHistory(); }
addEventListener('keydown', (e) => { if (e.key === 'Escape' && overlays.length) closeOverlay(overlays[overlays.length - 1]); });

const sheetHead = (title) => `<header class="sheet-head"><h2>${esc(title)}</h2><button type="button" class="round" data-act="close" aria-label="Close">${icon('close')}</button></header>`;

function confirmBox({ title, text, buttons }) {
  const o = openOverlay({
    cls: 'sheet confirm', label: title,
    html: `<div class="sheet-body"><h2>${esc(title)}</h2><p>${esc(text)}</p></div>
      <footer class="stack">${buttons.map((b, n) => `<button type="button" class="btn ${b.cls || 'ghost'}" data-n="${n}">${esc(b.label)}</button>`).join('')}</footer>`,
  });
  $$('footer button', o.panel).forEach((b) => { b.onclick = () => { closeOverlay(o); const f = buttons[b.dataset.n].run; if (f) f(); }; });
}

/* ================= Posters ================= */
const posterUrl = (p, size = 'w342') => `https://image.tmdb.org/t/p/${size}${p}`;
function posterArt(i, { size = 'w342', label = true } = {}) {
  const h = L.hash(L.normTitle(i.title));
  const word = Math.max(...i.title.split(/\s+/).map((w) => w.length)); // Long words shrink too, so they don't split.
  const long = i.title.length > 34 || word > 12 ? ' xlong' : i.title.length > 16 || word > 8 ? ' long' : '';
  return `<span class="poster c${h % 8} m${(h >>> 8) % 4}${i.poster ? ' has-img' : ''}">
    ${i.poster ? `<img src="${esc(posterUrl(i.poster, size))}" alt="" loading="lazy" decoding="async">` : ''}
    ${label ? `<span class="poster-title${long}">${esc(i.title)}</span>` : ''}</span>`;
}
// A poster that can't load (offline, removed) falls back to the coloured card.
document.addEventListener('error', (e) => {
  if (e.target.tagName === 'IMG') { const p = e.target.closest('.poster'); if (p) p.classList.remove('has-img'); e.target.remove(); }
}, true);

const metaLine = (i) => [typeName(i), i.year, i.runtime && fmtMins(i.runtime) + (i.type === 'series' ? '/ep' : '')].filter(Boolean).join(' · ');

function progress(i) {
  const total = L.totalEpisodes(i);
  if (!total) return '<p class="hint">Add seasons and episodes under Edit to see a progress bar.</p>';
  const seen = L.episodesSeen(i);
  let left = seen;
  const many = i.seasonEps.length > 12; // Too many seasons to draw a segment for each.
  const segs = many ? [total] : i.seasonEps;
  return `<div class="bar" role="progressbar" aria-label="Episodes watched" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${seen}">
    ${segs.map((n) => { const f = Math.max(0, Math.min(n, left)); left -= f; return `<span style="flex:${n}"><i style="width:${(f / n) * 100}%"></i></span>`; }).join('')}</div>
    <p class="hint">${seen} of ${plural(total, 'episode')}</p>`;
}

/* ================= Screens ================= */
const TABS = [['home', 'Up Next'], ['watching', 'Watching'], ['watched', 'Watched'], ['stats', 'Stats & settings']];
const freshFilters = () => ({ q: '', type: '', genre: '', service: '', status: 'auto', tag: '' });
let filters = freshFilters();
let sort = 'newest';
let watchedView = 'watched';
let installEvent = null;

function go(t) {
  if (t === tab) { scrollTo({ top: 0, behavior: calm() ? 'auto' : 'smooth' }); return; }
  tab = t;
  render();
  scrollTo(0, 0);
  syncHistory();
}
function render() {
  const key = focusKey(document.activeElement);
  const view = $('#view');
  $('#tabs').innerHTML = TABS.map(([id, name]) => {
    const n = id === 'watching' ? items.filter((i) => i.status === 'watching').length : 0;
    return `<button type="button" data-act="tab" data-id="${id}" ${tab === id ? 'aria-current="page"' : ''}><span class="tab-icon">${icon(id)}${n ? `<b>${n}</b>` : ''}</span><span>${name}</span></button>`;
  }).join('');
  if (view.dataset.tab !== tab) { view.dataset.tab = tab; view.innerHTML = tab === 'home' ? homeShell() : ''; }
  ({ home: renderHome, watching: renderWatching, watched: renderWatched, stats: renderStats })[tab](view);
  overlays.forEach((o) => o.refresh && o.refresh(o));
  if (key && !(document.activeElement && document.activeElement !== document.body)) {
    const el = $(key, overlays.length ? overlays[overlays.length - 1].el : document);
    if (el) el.focus({ preventScroll: true });
  }
}
const empty = (title, text, button = '') => `<div class="empty"><div class="empty-ticket" aria-hidden="true"><span>Seat<br>saved</span></div><h2>${title}</h2><p>${text}</p>${button}</div>`;
const heading = (t, sub = '') => `<header class="top"><h1>${t}</h1>${sub ? `<p>${sub}</p>` : ''}</header>`;

function homeShell() {
  return `<header class="top home-top"><h1 class="wordmark">Up Next</h1></header>
    <div id="notices"></div>
    <div class="searchbar"><label class="search">${icon('search')}<input id="q" type="search" placeholder="Search everything" aria-label="Search all your titles" autocomplete="off" enterkeyhint="search" value="${esc(filters.q)}"></label>
      <button type="button" class="tool" data-act="filters" aria-label="Filters">${icon('filter')}<b id="fcount"></b></button></div>
    <div id="promos"></div>
    <div class="listbar"><p id="count" aria-live="polite"></p>
      <label class="sort"><span>Sort</span><select id="sort">${[['newest', 'Newest'], ['priority', 'Priority'], ['runtime', 'Shortest'], ['az', 'A–Z']].map(([v, n]) => `<option value="${v}" ${v === sort ? 'selected' : ''}>${n}</option>`).join('')}</select></label></div>
    <div id="active"></div><div id="list"></div>`;
}
const effective = () => ({ ...filters, sort, status: filters.status === 'auto' ? (filters.q.trim() ? 'any' : 'want') : filters.status });
const FILTER_NAMES = { type: (v) => ({ movie: 'Movies', series: 'Series' }[v]), genre: (v) => v, service: (v) => v, tag: (v) => 'With: ' + v, status: (v) => (v === 'any' ? 'Any status' : L.STATUSES[v]) };
const activeFilters = () => Object.keys(FILTER_NAMES).filter((k) => filters[k] && filters[k] !== 'auto');

function renderHome() {
  const now = Date.now();
  const list = L.filterSort(items, effective());
  const on = activeFilters();
  const browsing = !filters.q.trim() && !on.length;
  const samples = items.filter((i) => i.sample);
  $('#notices').innerHTML = (samples.length ? `<div class="notice"><p>${plural(samples.length, 'sample title')} to show you around.</p><button type="button" data-act="clear-samples">Clear samples</button></div>` : '')
    + (installEvent ? '<div class="notice"><p>Put Up Next on your home screen.</p><button type="button" data-act="install">Install</button></div>' : '');
  const wants = items.filter((i) => i.status === 'want');
  const dust = L.dusty(items, now)[0];
  $('#promos').innerHTML = !browsing || !wants.length ? '' : `
    <button type="button" class="marquee" data-act="pick"><span class="marquee-in"><strong>Pick for me</strong><span>Can’t decide? Let the house choose.</span></span></button>
    ${dust ? `<section class="dust" aria-label="Gathering dust"><button type="button" class="dust-main" data-act="open" data-id="${dust.id}">${posterArt(dust, { size: 'w154', label: false })}<span><small>Gathering dust</small><strong>${esc(dust.title)}</strong><span>On your list for ${plural(L.monthsAgo(dust.added, now), 'month')}. Still keen?</span></span></button>
      <div class="pair"><button type="button" class="btn small" data-act="dust-keep" data-id="${dust.id}">Still keen</button><button type="button" class="btn small ghost" data-act="dust-go" data-id="${dust.id}">Let it go</button></div></section>` : ''}`;
  $('#fcount').textContent = on.length || '';
  $('#count').textContent = filters.q.trim() ? plural(list.length, 'match', 'matches') : `${plural(list.length, 'title')}${browsing ? ' to watch' : ''}`;
  $('#active').innerHTML = on.length ? `<div class="chips">${on.map((k) => `<button type="button" class="chip on" data-act="unfilter" data-id="${k}" aria-label="Remove filter: ${esc(FILTER_NAMES[k](filters[k]))}">${esc(FILTER_NAMES[k](filters[k]))} ${icon('close')}</button>`).join('')}</div>` : '';
  $('#list').innerHTML = list.length ? `<ul class="grid">${list.map(card).join('')}</ul>`
    : !browsing ? empty('Nothing here by that name', 'Try fewer letters or clear the filters.', '<button type="button" class="btn ghost" data-act="reset">Clear search and filters</button>')
      : items.length ? empty('Your list is clear', 'You’ve dealt with everything on it. What’s next?', '<button type="button" class="btn" data-act="add">Add a title</button>')
        : empty('The screen is yours', 'Add the first film or series you’ve been meaning to watch.', '<button type="button" class="btn" data-act="add">Add a title</button>');
}
function card(i) {
  const second = [i.service || (i.streams || [])[0], i.genres[0]].filter(Boolean).join(' · ');
  return `<li class="card"><button type="button" class="card-main" data-act="open" data-id="${i.id}">${posterArt(i)}
      ${i.priority === 'must' && i.status === 'want' ? '<span class="must">Must watch</span>' : ''}<span class="card-meta">${esc(metaLine(i))}<br>${i.status === 'want' ? esc(second) || '&nbsp;' : `<b>${L.STATUSES[i.status]}</b>`}</span></button>
    ${i.status === 'watched' ? '' : `<button type="button" class="tick" data-act="tick" data-id="${i.id}" aria-label="Mark ${esc(i.title)} as watched">${icon('watched')}</button>`}</li>`;
}

function renderWatching(view) {
  const list = items.filter((i) => i.status === 'watching').sort((a, b) => b.updated - a.updated);
  view.innerHTML = heading('Watching', list.length ? `${plural(list.length, 'title')} on the go` : '') + (list.length ? `<ul class="rows">${list.map((i) => `
    <li class="row"><button type="button" class="row-main" data-act="open" data-id="${i.id}">${posterArt(i, { size: 'w154', label: false })}
      <span class="row-text"><strong>${esc(i.title)}</strong><span>${esc([i.service, metaLine(i)].filter(Boolean).join(' · '))}</span>${i.type === 'series' ? `<span class="ep">Season ${i.season}, episode ${i.episode}</span>` : ''}</span></button>
      ${i.type === 'series' ? progress(i) : ''}
      <div class="pair">${i.type === 'series' ? `<button type="button" class="btn" data-act="plus" data-id="${i.id}" aria-label="Add one episode to ${esc(i.title)}">+1 episode</button>` : ''}
      <button type="button" class="btn ${i.type === 'series' ? 'ghost' : ''}" data-act="tick" data-id="${i.id}" aria-label="Mark ${esc(i.title)} as watched">${i.type === 'series' ? 'All done' : 'Finished it'}</button></div></li>`).join('')}</ul>`
    : empty('Nothing on the go', 'Open a title on Up Next and set it to Watching. Series get an episode counter here.', '<button type="button" class="btn ghost" data-act="tab" data-id="home">Go to Up Next</button>'));
}

const starsText = (n) => `<span class="stars" role="img" aria-label="${n} out of 5">${[1, 2, 3, 4, 5].map((k) => `<i class="${k <= n ? 'on' : ''}">${icon('star')}</i>`).join('')}</span>`;
function stub(i) {
  return `<button type="button" class="stub t${L.hash(i.id) % 5}" data-act="open" data-id="${i.id}">
    <span class="stub-main"><small>${typeName(i)}${i.year ? ' · ' + i.year : ''}</small><strong>${esc(i.title)}</strong>${i.review ? `<q>${esc(i.review)}</q>` : ''}
      <span class="stub-foot">${fmtDate(i.watchedAt)}${i.rating ? starsText(i.rating) : ''}</span></span>
    <span class="stub-side" aria-hidden="true"><span>ADMIT ONE</span></span></button>`;
}
function renderWatched(view) {
  const gone = watchedView === 'gaveup';
  const list = items.filter((i) => i.status === watchedView).sort((a, b) => (gone ? b.updated - a.updated : b.watchedAt - a.watchedAt));
  let month = '';
  const body = gone ? `<ul class="grid">${list.map(card).join('')}</ul>` : `<div class="stubs">${list.map((i) => {
    const m = new Date(i.watchedAt).toLocaleDateString('en-ZA', { month: 'long', year: 'numeric' });
    const head = m === month ? '' : `<h2 class="month">${m}</h2>`;
    month = m;
    return head + stub(i);
  }).join('')}</div>`;
  view.innerHTML = heading('Watched', !gone && list.length ? plural(list.length, 'ticket stub') : '')
    + `<div class="seg" role="group" aria-label="Show">${[['watched', 'Ticket stubs'], ['gaveup', 'Gave up']].map(([v, n]) => `<button type="button" data-act="wview" data-id="${v}" aria-pressed="${watchedView === v}">${n}</button>`).join('')}</div>`
    + (list.length ? body : gone ? empty('No walkouts yet', 'Titles you give up on rest here. No judgement, and you can bring them back.')
      : empty('No stubs yet', 'Tick off a title and its ticket stub lands here.', '<button type="button" class="btn ghost" data-act="tab" data-id="home">Go to Up Next</button>'));
}

function renderStats(view) {
  const typed = $('#tmdb', view) && $('#tmdb', view).value;
  const s = L.stats(items, Date.now());
  const h = Math.round(s.minutes / 60);
  const now = new Date();
  view.innerHTML = heading('Stats & settings') + `
    <dl class="stats">
      <div class="wide"><dt>Hours watched</dt><dd>${s.minutes && !h ? '<1' : h.toLocaleString('en-ZA')}</dd>${s.untimed ? `<p>${plural(s.untimed, 'title')} left out: no running time or episode count.</p>` : s.minutes ? '<p>Films, plus every episode you’ve counted.</p>' : ''}</div>
      <div><dt>${now.toLocaleDateString('en-ZA', { month: 'long' })}</dt><dd>${s.month}</dd><p>watched this month</p></div>
      <div><dt>${now.getFullYear()}</dt><dd>${s.year}</dd><p>watched this year</p></div>
      <div><dt>Top genre</dt><dd class="word">${s.topGenre ? esc(s.topGenre.name) : 'None yet'}</dd>${s.topGenre ? `<p>${plural(s.topGenre.count, 'title')}</p>` : ''}</div>
      <div><dt>Average rating</dt><dd>${s.average ? s.average.toFixed(1) : '–'}</dd><p>${s.average ? 'out of 5' : 'nothing rated yet'}</p></div>
    </dl>
    <section class="set"><h2>Backup</h2>
      <p>Your list lives only on this phone. Save a backup now and then, and keep a copy in Google Drive or your email.</p>
      <p class="hint">${settings.lastBackup ? 'Last backup: ' + fmtDate(settings.lastBackup) : 'No backup made yet.'}</p>
      <div class="pair"><button type="button" class="btn" data-act="export">Save backup</button><button type="button" class="btn ghost" data-act="import">Restore backup</button></div>
      <input type="file" id="file" hidden aria-label="Choose a backup file"></section>
    <section class="set"><h2>Posters and details <small>optional</small></h2>
      <p>With a free TMDB key, posters, year, genre, running time and where it streams in South Africa fill themselves in as you add titles.</p>
      <label class="field"><span>TMDB API key or access token</span><input id="tmdb" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(typed ?? settings.tmdbKey)}" placeholder="Paste it here"></label>
      <p class="hint" id="tmdb-state" role="status">${settings.tmdbKey ? 'Key saved on this phone. It is never put in backups.' : 'Get one at themoviedb.org: free account, then Settings, then API.'}</p>
      <div class="pair"><button type="button" class="btn" data-act="tmdb-save">Check and save</button>${settings.tmdbKey ? '<button type="button" class="btn ghost" data-act="tmdb-clear">Remove key</button>' : ''}</div></section>
    ${items.some((i) => i.sample) ? '<section class="set"><h2>Samples</h2><p>Remove the sample titles. Anything you added stays.</p><button type="button" class="btn ghost" data-act="clear-samples">Clear samples</button></section>' : ''}
    ${installEvent ? '<section class="set"><h2>Install</h2><p>Open Up Next from your home screen, full screen.</p><button type="button" class="btn" data-act="install">Install app</button></section>' : ''}
    <p class="credits">This product uses the TMDB API but is not endorsed or certified by TMDB. Streaming availability data comes from JustWatch.</p>`;
}

/* ================= Details ================= */
function openDetail(id) {
  if (!find(id)) return;
  openOverlay({
    label: find(id).title,
    refresh(o) {
      const i = find(id);
      if (!i) return;
      const at = $('.sheet-body', o.panel) ? $('.sheet-body', o.panel).scrollTop : 0;
      const facts = [
        ['Genre', i.genres.join(', ')], ['Service', i.service],
        ['Streams in SA', i.streams.length ? i.streams.join(', ') : i.streamsAt ? 'Not on subscription right now' : ''],
        ['Watch with', i.tags.join(', ')], ['Recommended by', i.by], ['Added', fmtDate(i.added)],
        ['Watched', i.watchedAt ? fmtDate(i.watchedAt) : ''], ['Notes', i.notes],
      ].filter(([, v]) => v);
      o.panel.innerHTML = `${sheetHead(i.title)}<div class="sheet-body">
        <div class="hero">${posterArt(i, { label: false })}<div><p>${esc(metaLine(i))}</p>${i.priority === 'must' ? '<p class="gold">Must watch</p>' : ''}
          ${i.rating ? starsText(i.rating) : ''}${i.review ? `<p><q>${esc(i.review)}</q></p>` : ''}
          ${i.status === 'watched' ? `<button type="button" class="btn small ghost" data-act="rate" data-id="${i.id}">${i.rating || i.review ? 'Change review' : 'Rate it'}</button>` : ''}</div></div>
        <div class="seg four" role="group" aria-label="Status">${Object.entries(L.STATUSES).map(([v, n]) => `<button type="button" data-act="status" data-id="${i.id}" data-v="${v}" aria-pressed="${i.status === v}">${n}</button>`).join('')}</div>
        ${i.type === 'series' ? `<div class="stepper"><button type="button" class="round big" data-act="minus" data-id="${i.id}" aria-label="One episode back">${icon('minus')}</button>
          <p><strong>S${i.season} E${i.episode}</strong><span>last watched</span></p><button type="button" class="btn" data-act="plus" data-id="${i.id}">+1 episode</button></div>
          ${progress(i)}${!i.seasonEps.length && i.episode ? `<button type="button" class="btn small ghost" data-act="season" data-id="${i.id}">Start season ${i.season + 1}</button>` : ''}` : ''}
        <dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
        ${settings.tmdbKey && !i.tmdbId ? `<button type="button" class="btn small ghost" data-act="lookup" data-id="${i.id}">Find poster and details</button>` : ''}</div>
        <footer class="${i.status === 'watched' ? '' : 'three'}"><button type="button" class="btn ghost danger" data-act="delete" data-id="${i.id}">Delete</button><button type="button" class="btn ghost" data-act="edit" data-id="${i.id}">Edit</button>
          ${i.status === 'watched' ? '' : `<button type="button" class="btn" data-act="tick" data-id="${i.id}">Watched it</button>`}</footer>`;
      $('.sheet-body', o.panel).scrollTop = at;
    },
  });
  refreshStreams(id);
}

/* ================= Actions on a title ================= */
function restore(prev) { saveItem(prev); toast(`“${prev.title}” is back as it was.`); }
function tickOff(id, base) {
  const prev = base || find(id);
  if (!prev) return;
  const wasWatched = prev.status === 'watched';
  saveItem(wasWatched ? prev : L.withStatus(find(id), 'watched', Date.now()));
  closeAll();
  openTicket(id, prev);
}
function plusEpisode(id) {
  const prev = find(id);
  const n = L.nextEpisode(prev);
  if (n.finished && prev.status !== 'watched') { tickOff(id, prev); return; }
  buzz(12);
  saveItem({ ...prev, season: n.season, episode: n.episode, status: prev.status === 'watched' ? 'watched' : 'watching' });
  if (!overlays.length) toast(`${prev.title}: season ${n.season}, episode ${n.episode}`, () => restore(prev));
}
function setStatus(id, status) {
  const prev = find(id);
  if (prev.status === status) return;
  if (status === 'watched') { tickOff(id); return; }
  saveItem(L.withStatus(prev, status, Date.now()));
  toast(`Moved to ${L.STATUSES[status]}`, () => restore(prev));
}
function askDelete(id) {
  const i = find(id);
  confirmBox({
    title: `Delete “${i.title}”?`, text: 'It comes off your list, along with its notes, rating and progress.',
    buttons: [
      { label: 'Delete', cls: 'red', run() { closeAll(); removeItems([id]); toast(`Deleted “${i.title}”`, () => { saveItem(i); }); } },
      { label: 'Keep it' },
    ],
  });
}
function clearSamples() {
  const gone = items.filter((i) => i.sample);
  removeItems(gone.map((i) => i.id));
  toast('Samples cleared', () => { gone.forEach((i) => saveItem(i, true)); render(); });
}

/* ================= The ADMIT ONE moment ================= */
function openTicket(id, prev) {
  const i = find(id);
  let undone = false;
  const o = openOverlay({
    cls: 'ticket-stage' + (prev ? ' fresh' : ''), label: prev ? `${i.title} watched` : `Review ${i.title}`, sticky: true,
    html: `<div class="ticket"><div class="ticket-top"><small>${prev ? 'Now showing in your collection' : 'Your review'}</small><h2>${esc(i.title)}</h2><p>${esc(metaLine(i))}</p><p>${fmtDate(i.watchedAt)}</p>
        <div class="stamp" aria-hidden="true">ADMIT ONE</div></div>
      <div class="ticket-rate"><fieldset class="rate"><legend>How was it?</legend><div>${[1, 2, 3, 4, 5].map((n) => `<label><input type="radio" name="rating" value="${n}" ${i.rating === n ? 'checked' : ''}><span class="sr">${plural(n, 'star')}</span>${icon('star')}</label>`).join('')}</div></fieldset>
      <label class="review"><span>One-line review</span><input type="text" maxlength="200" enterkeyhint="done" autocomplete="off" value="${esc(i.review)}" placeholder="In a sentence…"></label></div></div>
      <div class="pair wide-pair">${prev ? '<button type="button" class="btn ghost" data-x="undo">Undo</button>' : ''}<button type="button" class="btn" data-x="done">Done</button></div>`,
    onClose() { if (!undone) { render(); if (prev) toast('Stub added to your collection', () => restore(prev)); } },
  });
  const paint = () => { const r = $('input:checked', o.panel); $$('.rate label', o.panel).forEach((l, n) => l.classList.toggle('on', r && n < r.value)); };
  paint();
  $('.rate', o.panel).addEventListener('change', (e) => { buzz(10); saveItem({ ...find(id), rating: Number(e.target.value) }, true); paint(); });
  const review = $('.review input', o.panel);
  review.addEventListener('input', () => saveItem({ ...find(id), review: review.value.trim() }, true));
  review.addEventListener('keydown', (e) => { if (e.key === 'Enter') closeOverlay(o); });
  $('[data-x=done]', o.panel).onclick = () => closeOverlay(o);
  if (prev) {
    $('[data-x=undo]', o.panel).onclick = () => { undone = true; closeOverlay(o); restore(prev); };
    setTimeout(() => buzz([35, 40, 20]), calm() ? 0 : 520); // Lands with the stamp.
  }
}

/* ================= Add and edit ================= */
const radios = (name, opts, val, cls = 'chips') => `<div class="${cls}">${opts.map(([v, n]) => `<label class="chip"><input type="radio" name="${name}" value="${esc(v)}" ${v === val ? 'checked' : ''}><span>${esc(n)}</span></label>`).join('')}</div>`;
const checks = (name, opts, vals) => `<div class="chips">${opts.map((v) => `<label class="chip"><input type="checkbox" name="${name}" value="${esc(v)}" ${vals.includes(v) ? 'checked' : ''}><span>${esc(v)}</span></label>`).join('')}</div>`;
const dateValue = (t) => { const d = new Date(t || Date.now()); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const uniq = (a) => [...new Set(a.filter(Boolean))];

function openForm({ draft, editing = false, moreOpen = editing, search = false }) {
  let d = draft, changed = false, saved = false, token = 0, timer;
  const original = editing ? find(d.id) : null;
  const o = openOverlay({
    cls: 'sheet form-sheet', label: editing ? 'Edit title' : 'Add a title', sticky: true,
    onClose() {
      clearTimeout(timer);
      if (saved || !changed) return;
      const keep = d = read();
      if (keep.title || editing) toast('Changes not saved', () => openForm({ draft: keep, editing, moreOpen: true }), 'Carry on');
    },
  });

  function draw() {
    const eps = d.seasonEps || [];
    const even = eps.length && eps.every((n) => n === eps[0]);
    const services = uniq([...L.SERVICES, ...(d.streams || []), ...items.map((i) => i.service), d.service]);
    o.panel.innerHTML = `${sheetHead(editing ? 'Edit title' : 'Add a title')}<form novalidate><div class="sheet-body">
      <label class="field"><span>Title</span><input name="title" id="f-title" type="text" maxlength="200" autocomplete="off" autocapitalize="words" enterkeyhint="done" value="${esc(d.title)}"></label>
      <p class="error" id="f-error" role="alert"></p><div id="f-suggest"></div>
      ${radios('type', [['movie', 'Movie'], ['series', 'Series']], d.type, 'seg')}
      <fieldset><legend>Status</legend>${radios('status', Object.entries(L.STATUSES), d.status)}</fieldset>
      <details ${moreOpen ? 'open' : ''}><summary>More details <small>all optional</small></summary>
        <label class="field only-watched"><span>Date watched</span><input name="watchedOn" type="date" max="${dateValue()}" value="${dateValue(d.watchedAt)}"></label>
        <fieldset><legend>Priority</legend>${radios('priority', [['must', 'Must watch'], ['sometime', 'Sometime']], d.priority)}</fieldset>
        <div class="only-series"><div class="two"><label class="field"><span>Season you’re on</span><input name="season" type="number" inputmode="numeric" min="1" value="${d.season || 1}"></label>
          <label class="field"><span>Last episode seen</span><input name="episode" type="number" inputmode="numeric" min="0" value="${d.episode || 0}"></label></div>
          <div class="two"><label class="field"><span>Seasons in total</span><input name="seasons" type="number" inputmode="numeric" min="1" value="${eps.length || ''}"></label>
          <label class="field"><span>Episodes per season</span><input name="per" type="number" inputmode="numeric" min="1" value="${even ? eps[0] : ''}" placeholder="${eps.length && !even ? 'Varies' : ''}"></label></div></div>
        <fieldset><legend>Genre</legend>${checks('genres', uniq([...L.GENRES, ...d.genres]), d.genres)}</fieldset>
        <label class="field"><span>Streaming service</span><select name="service"><option value="">Not sure</option>${services.map((s) => `<option ${s === d.service ? 'selected' : ''}>${esc(s)}</option>`).join('')}<option value="+">Another one…</option></select></label>
        <label class="field" id="f-other" hidden><span>Name of the service</span><input name="otherService" type="text" maxlength="60" autocomplete="off"></label>
        <div class="two"><label class="field"><span id="f-rt"></span><input name="runtime" type="number" inputmode="numeric" min="1" value="${d.runtime || ''}"></label>
          <label class="field"><span>Year</span><input name="year" type="number" inputmode="numeric" value="${d.year || ''}"></label></div>
        <fieldset><legend>Watch with</legend>${checks('tags', L.TAGS, d.tags)}</fieldset>
        <label class="field"><span>Recommended by</span><input name="by" type="text" maxlength="80" autocomplete="off" autocapitalize="words" value="${esc(d.by)}"></label>
        <label class="field"><span>Notes</span><textarea name="notes" rows="3" maxlength="2000">${esc(d.notes)}</textarea></label>
      </details></div>
      <footer><button type="submit" class="btn">${editing ? 'Save changes' : 'Add to my list'}</button></footer></form>`;
    const form = $('form', o.panel);
    form.addEventListener('submit', submit);
    form.addEventListener('input', (e) => { changed = true; adapt(); if (e.target.name === 'title') { $('#f-error').textContent = ''; dupHint(); lookup(500); } });
    $('details', o.panel).addEventListener('toggle', (e) => { moreOpen = e.target.open; });
    adapt();
    dupHint();
  }
  const F = () => $('form', o.panel).elements;
  function adapt() {
    const f = F();
    o.panel.dataset.type = f.type.value;
    o.panel.dataset.status = f.status.value;
    $('#f-rt', o.panel).textContent = f.type.value === 'series' ? 'Minutes per episode' : 'Running time (minutes)';
    $('#f-other', o.panel).hidden = f.service.value !== '+';
  }
  function read() {
    const f = F();
    const data = new FormData($('form', o.panel));
    const num = (n) => { const v = parseInt(f[n].value, 10); return v > 0 ? v : null; };
    const type = f.type.value, status = f.status.value;
    let eps = type === 'series' ? [...(d.seasonEps || [])] : [];
    let season = num('season') || 1, episode = num('episode') || 0;
    if (type === 'series') {
      const seasons = num('seasons'), per = num('per');
      const even = eps.length && eps.every((n) => n === eps[0]);
      if (seasons !== (eps.length || null) || per !== (even ? eps[0] : null)) {
        if (per) eps = Array(Math.min(100, seasons || Math.max(1, season))).fill(per);
        else if (seasons && eps.length && !even) eps = Array.from({ length: Math.min(100, seasons) }, (_, n) => eps[n] || eps[eps.length - 1]);
        else eps = [];
      }
      if (eps.length) { season = Math.min(season, eps.length); episode = Math.min(episode, eps[season - 1]); }
    }
    let watchedAt = null;
    if (status === 'watched') {
      const day = f.watchedOn.value || dateValue();
      const keep = d.watchedAt || Date.now();
      watchedAt = day === dateValue(keep) ? keep : Math.min(Date.now(), new Date(day + 'T12:00').getTime());
    }
    return {
      ...d, title: f.title.value.trim(), type, status, watchedAt, season, episode, seasonEps: eps,
      priority: f.priority.value, genres: data.getAll('genres'), tags: data.getAll('tags'),
      service: f.service.value === '+' ? f.otherService.value.trim() : f.service.value,
      runtime: num('runtime'), year: num('year'), by: f.by.value, notes: f.notes.value,
    };
  }
  const duplicate = (title) => (original && L.normTitle(original.title) === L.normTitle(title) ? null : L.findDuplicate(items, title, d.id));
  function dupHint() {
    const dup = duplicate(F().title.value);
    if (dup) $('#f-error', o.panel).textContent = `Already on your list: “${dup.title}” (${typeName(dup)}, ${L.STATUSES[dup.status]}).`;
  }
  function submit(e) {
    e.preventDefault();
    const n = read();
    if (!n.title) { $('#f-error', o.panel).textContent = 'Give it a title first.'; F().title.focus(); return; }
    const dup = duplicate(n.title);
    if (!dup) { commit(n); return; }
    confirmBox({
      title: 'You already have this one', text: `“${dup.title}” is on your list as a ${typeName(dup).toLowerCase()}${dup.year ? ` from ${dup.year}` : ''}, marked ${L.STATUSES[dup.status]}.`,
      buttons: [
        { label: 'Open the one I have', run() { saved = true; closeAll(); openDetail(dup.id); } },
        { label: editing ? 'Save anyway' : 'Add it anyway', run: () => commit(n) },
        { label: 'Go back' },
      ],
    });
  }
  function commit(n) {
    saved = true;
    const now = Date.now();
    let item = L.clean({ ...n, sample: false }, now);
    const newlyWatched = item.status === 'watched' && (!original || original.status !== 'watched');
    if (newlyWatched) item = L.withStatus({ ...item, status: 'want' }, 'watched', item.watchedAt);
    if (!editing) saveSettings({ lastType: item.type });
    closeAll();
    saveItem(item);
    if (newlyWatched) { ticketFor(item); return; }
    if (editing) toast('Changes saved', () => restore(original));
    else toast(`Added “${item.title}”`, () => removeItems([item.id]));
  }
  function ticketFor(item) {
    // Undo puts it back to how it was, or on the list if it is brand new.
    openTicket(item.id, original || { ...item, status: 'want', watchedAt: null, season: item.type === 'series' ? 1 : null, episode: item.type === 'series' ? 0 : null });
  }

  /* TMDB suggestions while typing */
  function lookup(wait) {
    clearTimeout(timer);
    const box = $('#f-suggest', o.panel), q = F().title.value.trim(), mine = ++token;
    if (!settings.tmdbKey || q.length < 2) { box.innerHTML = ''; return; }
    timer = setTimeout(async () => {
      try {
        const r = await tmdb('/search/multi', { query: q, include_adult: 'false' });
        if (mine !== token || !box.isConnected) return;
        const hits = (r.results || []).filter((x) => x.media_type === 'movie' || x.media_type === 'tv').slice(0, 5);
        box.innerHTML = hits.length ? `<p class="hint">Tap a match to fill in the details</p><ul class="suggest">${hits.map((x, n) => `<li><button type="button" data-n="${n}">${x.poster_path ? `<img src="${esc(posterUrl(x.poster_path, 'w92'))}" alt="">` : '<i></i>'}<span><strong>${esc(x.title || x.name)}</strong><span>${x.media_type === 'tv' ? 'Series' : 'Movie'}${(x.release_date || x.first_air_date) ? ' · ' + esc((x.release_date || x.first_air_date).slice(0, 4)) : ''}</span></span></button></li>`).join('')}</ul>` : '';
        $$('button', box).forEach((b) => { b.onclick = () => choose(hits[b.dataset.n], box); });
      } catch (err) {
        if (mine === token && box.isConnected) box.innerHTML = `<p class="hint">${esc(err.message)} You can still add it by hand.</p>`;
      }
    }, wait);
  }
  async function choose(hit, box) {
    const mine = ++token;
    box.innerHTML = '<p class="hint">Filling in the details…</p>';
    try {
      const type = hit.media_type === 'tv' ? 'series' : 'movie';
      const got = L.fromTmdb(await tmdb(`/${hit.media_type}/${hit.id}`, { append_to_response: 'watch/providers' }), type, Date.now());
      if (mine !== token || !box.isConnected) return;
      const mineNow = read();
      d = { ...mineNow, ...got, runtime: got.runtime || mineNow.runtime, service: mineNow.service || got.streams[0] || '', genres: got.genres.length ? got.genres : mineNow.genres };
      changed = true;
      draw();
      $('#f-suggest', o.panel).innerHTML = `<p class="filled">Filled in${got.streams.length ? `. Streams in SA on ${esc(got.streams.join(', '))}` : '. Not on a South African subscription service right now'}.</p>`;
      $('[type=submit]', o.panel).focus({ preventScroll: true });
    } catch (err) {
      if (box.isConnected) box.innerHTML = `<p class="hint">${esc(err.message)} You can still add it by hand.</p>`;
    }
  }
  draw();
  if (!editing) $('#f-title', o.panel).focus(); // Straight to the keyboard.
  if (search) lookup(0);
}
function addNew() {
  const status = tab === 'watching' ? 'watching' : tab === 'watched' && watchedView === 'watched' ? 'watched' : 'want';
  openForm({ draft: { id: L.newId(), title: '', type: settings.lastType, status, priority: 'sometime', genres: [], tags: [], seasonEps: [], streams: [], service: '', by: '', notes: '', season: 1, episode: 0, added: Date.now() } });
}

/* ================= TMDB (only ever used if a key is saved) ================= */
async function tmdb(path, params = {}, key = settings.tmdbKey) {
  const u = new URL('https://api.themoviedb.org/3' + path);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  const token = key.startsWith('eyJ');
  if (!token) u.searchParams.set('api_key', key);
  const stop = new AbortController();
  const t = setTimeout(() => stop.abort(), 9000);
  let res;
  try {
    res = await fetch(u, { headers: token ? { Authorization: 'Bearer ' + key } : {}, signal: stop.signal });
  } catch { throw new Error(navigator.onLine === false ? 'You’re offline.' : 'Couldn’t reach TMDB.'); } finally { clearTimeout(t); }
  if (res.status === 401) throw new Error('TMDB didn’t accept your key.');
  if (!res.ok) throw new Error('TMDB isn’t answering right now.');
  return res.json();
}
async function refreshStreams(id) {
  const i = find(id);
  if (!settings.tmdbKey || !i.tmdbId || Date.now() - (i.streamsAt || 0) < 7 * L.DAY) return;
  try {
    const r = await tmdb(`/${i.type === 'series' ? 'tv' : 'movie'}/${i.tmdbId}/watch/providers`);
    const got = L.fromTmdb({ 'watch/providers': r }, i.type, Date.now());
    if (find(id)) saveItem({ ...find(id), streams: got.streams, streamsAt: got.streamsAt });
  } catch { /* Old information stays until next time. */ }
}
async function saveKey() {
  const key = $('#tmdb').value.trim(), state = $('#tmdb-state');
  if (!key) { state.textContent = 'Paste a key first.'; return; }
  state.textContent = 'Checking…';
  try {
    await tmdb('/configuration', {}, key);
    await saveSettings({ tmdbKey: key });
    if (tab === 'stats') { $('#tmdb').value = key; render(); }
    toast('Key works. Details will fill in as you add titles.');
  } catch (e) { state.textContent = e.message + ' The key was not saved.'; }
}

/* ================= Filters ================= */
function openFilters() {
  const has = (f) => uniq(items.flatMap(f)).sort((a, b) => a.localeCompare(b));
  const group = (name, legend, opts) => (opts.length > 1 ? `<fieldset><legend>${legend}</legend>${radios(name, opts, filters[name])}</fieldset>` : '');
  const all = (list) => [['', 'Any'], ...list.map((x) => [x, x])];
  const o = openOverlay({
    label: 'Filters',
    refresh(self) {
      self.panel.innerHTML = `${sheetHead('Filters')}<form class="sheet-body">
        <fieldset><legend>Status</legend>${radios('status', [...Object.entries(L.STATUSES), ['any', 'Any']], effective().status)}</fieldset>
        ${group('type', 'Type', [['', 'Any'], ['movie', 'Movies'], ['series', 'Series']])}
        ${group('tag', 'Watch with', all(L.TAGS))}
        ${group('genre', 'Genre', all(has((i) => i.genres)))}
        ${group('service', 'Service', all(has((i) => [i.service, ...(i.streams || [])])))}</form>
        <footer><button type="button" class="btn ghost" data-x="reset">Reset</button><button type="button" class="btn" data-x="show"></button></footer>`;
      const show = $('[data-x=show]', self.panel);
      const count = () => { show.textContent = 'Show ' + plural(L.filterSort(items, effective()).length, 'title'); };
      count();
      $('form', self.panel).onchange = (e) => { const { name, value } = e.target;
        // Browsing shows Want to Watch and searching shows everything, unless told otherwise.
        filters[name] = name === 'status' && value === (filters.q.trim() ? 'any' : 'want') ? 'auto' : value;
        count(); renderHome(); };
      show.onclick = () => closeOverlay(self);
      $('[data-x=reset]', self.panel).onclick = () => { filters = { ...freshFilters(), q: filters.q }; renderHome(); self.refresh(self); };
    },
  });
  return o;
}

/* ================= Pick for me ================= */
function openPicker() {
  const choice = { time: 125, mood: 'any', tag: '' };
  let last = null;
  const o = openOverlay({ cls: 'sheet picker', label: 'Pick for me', html: '' });
  const body = (html, foot) => { o.panel.innerHTML = `${sheetHead('Pick for me')}<div class="sheet-body">${html}</div><footer>${foot}</footer>`; };
  function ask() {
    body(`<form><fieldset><legend>How much time do you have?</legend>${radios('time', L.TIMES.map(([m, n]) => [String(m), n]), String(choice.time))}</fieldset>
      <fieldset><legend>What are you in the mood for?</legend>${radios('mood', Object.entries(L.MOODS).map(([v, m]) => [v, m.label]), choice.mood)}</fieldset>
      <fieldset><legend>Who’s watching?</legend>${radios('tag', [['', 'Anyone'], ...L.TAGS.map((t) => [t, t])], choice.tag)}</fieldset></form>`,
    '<button type="button" class="btn" data-x="go">Roll it</button>');
    $('form', o.panel).onchange = (e) => { choice[e.target.name] = e.target.name === 'time' ? Number(e.target.value) : e.target.value; };
    $('[data-x=go]', o.panel).onclick = spin;
  }
  function spin() {
    const { pool, note } = L.pickPool(items, choice);
    const win = L.pickOne(pool, last);
    if (!win) {
      body(empty('Nothing fits tonight', 'Try more time or a different crowd, or add a few more titles.'), '<button type="button" class="btn" data-x="again">Change my answers</button>');
      $('[data-x=again]', o.panel).onclick = ask;
      return;
    }
    last = win.id;
    const others = items.filter((i) => i.status === 'want');
    const N = 26, stop = N - 3;
    const reel = Array.from({ length: N }, (_, n) => (n === stop ? win : others[(n * 7 + Math.floor(Math.random() * others.length)) % others.length]));
    body(`<div class="reveal"><div class="screen"><div class="reel">${reel.map((i, n) => `<div class="${n === stop ? 'win' : ''}">${posterArt(i)}</div>`).join('')}</div></div>
      <div class="verdict" aria-live="assertive"></div></div>`, '');
    const strip = $('.reel', o.panel), box = $('.screen', o.panel), target = $('.win', o.panel);
    const x = target.offsetLeft + target.offsetWidth / 2 - box.clientWidth / 2;
    let done = false;
    const land = () => {
      if (done || !strip.isConnected) return;
      done = true;
      o.el.classList.add('landed');
      buzz([20, 30, 60]);
      $('.verdict', o.panel).innerHTML = `<small>Tonight’s feature</small><h3>${esc(win.title)}</h3><p>${esc([metaLine(win), win.service || win.streams[0]].filter(Boolean).join(' · '))}</p>${note ? `<p class="hint">${esc(note)}</p>` : ''}`;
      $('footer', o.panel).innerHTML = `${pool.length > 1 ? '<button type="button" class="btn ghost" data-x="spin">Roll again</button>' : '<button type="button" class="btn ghost" data-x="ask">Change answers</button>'}<button type="button" class="btn" data-x="watch">Watch this</button>`;
      const again = $('[data-x=spin]', o.panel), back = $('[data-x=ask]', o.panel);
      if (again) again.onclick = spin;
      if (back) back.onclick = () => { o.el.classList.remove('landed'); ask(); };
      $('[data-x=watch]', o.panel).onclick = () => { closeOverlay(o); saveItem(L.withStatus(win, 'watching', Date.now())); toast(`Enjoy “${win.title}”. It’s under Watching.`, () => restore(win)); };
    };
    o.el.classList.remove('landed');
    if (calm()) { strip.style.transform = `translateX(${-x}px)`; land(); return; }
    strip.getBoundingClientRect();
    strip.style.transition = 'transform 2.8s cubic-bezier(.12,.72,.12,1)';
    strip.style.transform = `translateX(${-x}px)`;
    strip.addEventListener('transitionend', (e) => { if (e.target === strip) land(); });
    setTimeout(land, 3200);
  }
  ask();
}

/* ================= Backup ================= */
async function exportBackup() {
  const now = Date.now();
  const blob = new Blob([JSON.stringify(L.makeBackup(items, now), null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `up-next-backup-${dateValue(now)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  await saveSettings({ lastBackup: now });
  render();
  toast(`Backup of ${plural(items.length, 'title')} saved to Downloads.`);
}
async function importBackup(file) {
  let b;
  try { b = L.readBackup(await file.text(), Date.now()); } catch (e) { toast(e.message); return; }
  if (!b.items.length) { toast('That backup has no titles in it.'); return; }
  const before = items;
  const undo = () => { replaceAll(before); toast('Back to how it was.'); };
  const lost = b.skipped ? ` ${plural(b.skipped, 'entry', 'entries')} couldn’t be read.` : '';
  const replace = async () => { if (await replaceAll(b.items)) toast(`Restored ${plural(b.items.length, 'title')}.${lost}`, undo); };
  if (!items.some((i) => !i.sample)) { replace(); return; }
  confirmBox({
    title: 'Restore this backup?', text: `It has ${plural(b.items.length, 'title')}${b.exportedAt ? `, saved on ${fmtDate(b.exportedAt)}` : ''}. Your list has ${items.length} now.${lost}`,
    buttons: [
      { label: 'Add to my list', cls: '', async run() { const m = L.mergeBackup(items, b.items); if (await replaceAll(m.items)) toast(`${m.added} added, ${m.updated} updated, ${m.same} already here.`, undo); } },
      { label: 'Replace my whole list', cls: 'ghost danger', run: replace },
      { label: 'Cancel' },
    ],
  });
}

/* ================= Taps ================= */
const actions = {
  tab: (id) => { closeAll(); go(id); },
  close: () => closeOverlay(overlays[overlays.length - 1]),
  add: addNew, open: openDetail, tick: (id) => tickOff(id), plus: plusEpisode, delete: askDelete,
  minus: (id) => saveItem({ ...find(id), ...L.prevEpisode(find(id)) }),
  season: (id) => { const i = find(id); saveItem({ ...i, season: i.season + 1, episode: 0 }); },
  status: (id, el) => setStatus(id, el.dataset.v),
  rate: (id) => openTicket(id, null),
  edit: (id) => openForm({ draft: { ...find(id) }, editing: true }),
  lookup: (id) => openForm({ draft: { ...find(id) }, editing: true, moreOpen: false, search: true }),
  filters: openFilters, pick: openPicker,
  unfilter: (k) => { filters[k] = freshFilters()[k]; render(); },
  reset: () => { filters = freshFilters(); $('#q').value = ''; render(); },
  wview: (v) => { watchedView = v; render(); },
  'dust-keep': (id) => { const p = find(id); saveItem({ ...p, dustSnooze: Date.now() + 60 * L.DAY }); toast('Dusted off. I’ll ask again in two months.', () => restore(p)); },
  'dust-go': (id) => { const p = find(id); saveItem(L.withStatus(p, 'gaveup', Date.now())); toast(`Let go of “${p.title}”. It’s under Gave up.`, () => restore(p)); },
  'clear-samples': clearSamples, export: exportBackup, import: () => $('#file').click(),
  'tmdb-save': saveKey, 'tmdb-clear': async () => { $('#tmdb').value = ''; await saveSettings({ tmdbKey: '' }); render(); toast('Key removed.'); },
  install: async () => { const e = installEvent; installEvent = null; if (e) { e.prompt(); await e.userChoice; } render(); },
};
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (el) actions[el.dataset.act](el.dataset.id, el);
});
$('#fab').onclick = addNew;
document.addEventListener('input', (e) => { if (e.target.id === 'q') { filters.q = e.target.value; renderHome(); } });
document.addEventListener('keydown', (e) => { if (e.target.id === 'q' && e.key === 'Enter') e.target.blur(); });
document.addEventListener('change', (e) => {
  if (e.target.id === 'sort') { sort = e.target.value; renderHome(); }
  if (e.target.id === 'file' && e.target.files[0]) { const f = e.target.files[0]; e.target.value = ''; importBackup(f); }
});
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvent = e; if (started) render(); });
addEventListener('appinstalled', () => { installEvent = null; if (started) render(); });

/* ================= Start ================= */
let started = false;
let stale = false;
async function catchUp() {
  // A copy in the background must not touch storage: if Android puts it to sleep
  // halfway through, it locks the list and the next copy to open can't read it.
  if (!started || !stale || document.hidden) return;
  stale = false;
  try { await load(); if (!overlays.length) render(); } catch (e) { stale = true; console.warn(e); }
}
document.addEventListener('visibilitychange', catchUp);
if (channel) channel.onmessage = () => { stale = true; catchUp(); };

(async () => {
  // First, so that a fix can always reach the phone even if the rest goes wrong.
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Offline mode unavailable', e));
  const wanted = new URLSearchParams(location.search).get('do');
  history.replaceState({ d: 0 }, '', location.pathname);
  try {
    try { await load(); } catch (e) { console.warn('Trying storage again', e); DB.db = null; await load(); }
  } catch (e) {
    console.error(e);
    $('#view').innerHTML = empty('Your list is taking a break', 'Your phone isn’t letting Up Next read it right now. Nothing has been deleted. Close any Chrome tab that has Up Next open, then try again.', '<a class="btn" href="./">Try again</a>');
    $('#fab').hidden = true;
    return;
  }
  if (!settings.seeded) {
    items = L.samples(Date.now());
    await write((s, kv) => { items.forEach((i) => s.put(i)); kv.put({ ...settings, seeded: true }, 'settings'); });
    settings.seeded = true;
  }
  started = true;
  $('#fab').hidden = false;
  render();
  if (wanted === 'add') addNew();
  if (wanted === 'pick' && items.some((i) => i.status === 'want')) openPicker();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
})();
