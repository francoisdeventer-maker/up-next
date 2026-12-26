// Pure list logic: no screen or storage code in here.
'use strict';
const Logic = (() => {
  const DAY = 864e5;
  const DUST_DAYS = 183;
  const STATUSES = { want: 'Want to Watch', watching: 'Watching', watched: 'Watched', gaveup: 'Gave Up' };
  const TAGS = ['Solo', 'Partner', 'Family', 'Friends'];
  const GENRES = ['Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller'];
  const SERVICES = ['Netflix', 'Prime Video', 'Disney+', 'Apple TV+', 'DStv', 'YouTube', 'Cinema'];
  const MOODS = {
    any: { label: 'Surprise me', genres: null },
    laugh: { label: 'Make me laugh', genres: ['Comedy'] },
    thrill: { label: 'On the edge', genres: ['Thriller', 'Horror', 'Crime', 'Mystery', 'Action'] },
    escape: { label: 'Take me away', genres: ['Sci-Fi', 'Fantasy', 'Adventure', 'Animation'] },
    feel: { label: 'All the feels', genres: ['Drama', 'Romance'] },
    cosy: { label: 'Something cosy', genres: ['Family', 'Comedy', 'Animation', 'Romance'] },
    learn: { label: 'Teach me', genres: ['Documentary', 'History'] },
  };
  const TIMES = [[35, '30 min'], [65, '1 hour'], [125, '2 hours'], [0, 'All night']]; // [longest minutes allowed, label]

  const normTitle = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^(the|a|an) (?=.)/, '') || String(t || '').trim();
  const findDuplicate = (items, title, exceptId) => {
    const n = normTitle(title);
    return n ? items.find((i) => i.id !== exceptId && normTitle(i.title) === n) || null : null;
  };
  const hash = (s) => { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.codePointAt(0), 16777619); return h >>> 0; };

  /* ---------- Series progress ---------- */
  const totalEpisodes = (i) => (i.seasonEps || []).reduce((a, b) => a + b, 0);
  function episodesSeen(i) {
    if (i.type !== 'series') return 0;
    const eps = i.seasonEps || [];
    const ep = i.episode || 0;
    if (!eps.length) return ep; // Earlier seasons are unknown without episode counts.
    const before = eps.slice(0, Math.max(0, (i.season || 1) - 1)).reduce((a, b) => a + b, 0);
    return Math.min(totalEpisodes(i), before + ep);
  }
  // Returns { season, episode, finished } after one more episode.
  function nextEpisode(i) {
    const eps = i.seasonEps || [];
    let season = i.season || 1;
    let episode = (i.episode || 0) + 1;
    const len = eps[season - 1];
    if (len && episode > len) {
      if (season < eps.length) { season += 1; episode = 1; } else episode = len;
    }
    const finished = eps.length > 0 && season >= eps.length && episode >= eps[eps.length - 1];
    return { season, episode, finished };
  }
  function prevEpisode(i) {
    const eps = i.seasonEps || [];
    const season = i.season || 1;
    const episode = i.episode || 0;
    if (episode > 1 || (episode === 1 && season === 1)) return { season, episode: episode - 1 };
    if (season > 1) return { season: season - 1, episode: eps[season - 2] || 1 };
    return { season: 1, episode: 0 };
  }

  /* ---------- Marking ---------- */
  function asWatched(i, now) {
    const n = { ...i, status: 'watched', watchedAt: now };
    if (n.type === 'series' && (n.seasonEps || []).length) {
      n.season = n.seasonEps.length;
      n.episode = n.seasonEps[n.season - 1];
    }
    return n;
  }
  function withStatus(i, status, now) {
    if (status === 'watched') return i.status === 'watched' ? i : asWatched(i, now);
    return { ...i, status, watchedAt: null };
  }

  /* ---------- Finding ---------- */
  function filterSort(items, f) {
    const q = normTitle(f.q);
    const raw = String(f.q || '').trim().toLowerCase();
    const list = items.filter((i) =>
      (f.status === 'any' || i.status === f.status)
      && (!f.type || i.type === f.type)
      && (!f.genre || i.genres.includes(f.genre))
      && (!f.service || i.service === f.service || (i.streams || []).includes(f.service))
      && (!f.tag || i.tags.includes(f.tag))
      && (!raw || normTitle(i.title).includes(q)
        || [i.title, i.by, i.notes, i.service, i.review, ...i.genres].some((x) => String(x || '').toLowerCase().includes(raw))));
    const az = (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true });
    const by = {
      newest: (a, b) => b.added - a.added,
      priority: (a, b) => (b.priority === 'must') - (a.priority === 'must') || b.added - a.added,
      runtime: (a, b) => (a.runtime || Infinity) - (b.runtime || Infinity) || az(a, b),
      az,
    }[f.sort] || (() => 0);
    // Infinity - Infinity is NaN, which "||" treats as a tie.
    return list.sort(by);
  }
  function dusty(items, now) {
    return items.filter((i) => i.status === 'want' && now - i.added > DUST_DAYS * DAY && !(i.dustSnooze > now))
      .sort((a, b) => a.added - b.added);
  }
  function monthsAgo(t, now) {
    const a = new Date(t), b = new Date(now);
    return Math.max(0, (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth() - (b.getDate() < a.getDate() ? 1 : 0));
  }

  /* ---------- Pick for me ---------- */
  // Tries an exact match first, then loosens. Never offers something known to be too long.
  function pickPool(items, { time = 0, mood = 'any', tag = '' }) {
    const want = items.filter((i) => i.status === 'want' && (!tag || i.tags.includes(tag)));
    const genres = MOODS[mood].genres;
    const fits = (i) => !time || (i.runtime && i.runtime <= time);
    const maybeFits = (i) => !time || !i.runtime || i.runtime <= time;
    const suits = (i) => !genres || i.genres.some((g) => genres.includes(g));
    const steps = [
      [(i) => fits(i) && suits(i), ''],
      [(i) => maybeFits(i) && suits(i), 'Right mood, but I don’t know how long it is.'],
      [(i) => fits(i), 'Nothing matched that mood, so this one just fits your time.'],
      [(i) => maybeFits(i), 'Not an exact match: some details are missing for this one.'],
    ];
    for (const [test, note] of steps) {
      const pool = want.filter(test);
      if (pool.length) return { pool, note };
    }
    return { pool: [], note: '' };
  }
  function pickOne(pool, lastId, rnd = Math.random) {
    let p = pool.length > 1 ? pool.filter((i) => i.id !== lastId) : pool;
    p = p.flatMap((i) => (i.priority === 'must' ? [i, i] : [i])); // Must-watch gets double the chance.
    return p[Math.floor(rnd() * p.length)] || null;
  }

  /* ---------- Stats ---------- */
  function stats(items, now) {
    const d = new Date(now);
    const watched = items.filter((i) => i.status === 'watched');
    const inYear = watched.filter((i) => new Date(i.watchedAt).getFullYear() === d.getFullYear());
    const inMonth = inYear.filter((i) => new Date(i.watchedAt).getMonth() === d.getMonth());
    let minutes = 0, untimed = 0;
    for (const i of items) {
      const units = i.type === 'movie' ? (i.status === 'watched' ? 1 : 0) : episodesSeen(i);
      if (i.runtime) minutes += units * i.runtime;
      if ((units && !i.runtime) || (i.status === 'watched' && !units)) untimed += 1;
    }
    const counts = {};
    watched.forEach((i) => i.genres.forEach((g) => { counts[g] = (counts[g] || 0) + 1; }));
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    const rated = watched.filter((i) => i.rating);
    return {
      month: inMonth.length, year: inYear.length, total: watched.length, minutes, untimed,
      topGenre: top ? { name: top[0], count: top[1] } : null,
      average: rated.length ? rated.reduce((a, i) => a + i.rating, 0) / rated.length : null,
    };
  }

  /* ---------- Cleaning anything that comes from a file ---------- */
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const int = (v, lo, hi) => { const n = Math.round(Number(v)); return v !== null && v !== '' && Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
  const list = (v, max, len) => (Array.isArray(v) ? [...new Set(v.map((x) => str(x, len)).filter(Boolean))].slice(0, max) : []);
  const time = (v) => int(v, 1, 8.64e15);
  function clean(x, now) {
    if (!x || typeof x !== 'object') return null;
    const title = str(x.title, 200);
    if (!title) return null;
    const type = x.type === 'series' ? 'series' : 'movie';
    const status = Object.hasOwn(STATUSES, x.status) ? x.status : 'want';
    const seasonEps = Array.isArray(x.seasonEps) ? x.seasonEps.slice(0, 100).map((n) => int(n, 1, 5000)).filter(Boolean) : [];
    const added = time(x.added) || now;
    return {
      id: /^[\w-]{1,64}$/.test(x.id) ? String(x.id) : newId(),
      title, type, status, added,
      updated: time(x.updated) || added,
      genres: list(x.genres, 10, 40),
      service: str(x.service, 60),
      runtime: int(x.runtime, 1, 6000),
      by: str(x.by, 80),
      notes: str(x.notes, 2000),
      priority: x.priority === 'must' ? 'must' : 'sometime',
      tags: list(x.tags, 4, 10).filter((t) => TAGS.includes(t)),
      year: int(x.year, 1870, 2200),
      poster: /^\/[\w-]+\.(jpg|jpeg|png|webp)$/i.test(x.poster) ? x.poster : '',
      tmdbId: int(x.tmdbId, 1, 1e10),
      streams: list(x.streams, 12, 60),
      streamsAt: time(x.streamsAt),
      season: type === 'series' ? int(x.season, 1, 100) || 1 : null,
      episode: type === 'series' ? int(x.episode, 0, 5000) || 0 : null,
      seasonEps: type === 'series' ? seasonEps : [],
      watchedAt: status === 'watched' ? time(x.watchedAt) || now : null,
      rating: int(x.rating, 1, 5),
      review: str(x.review, 200),
      dustSnooze: time(x.dustSnooze),
      sample: x.sample === true,
    };
  }
  const newId = () => (globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2));

  function makeBackup(items, now) {
    return { app: 'up-next', version: 1, exportedAt: now, items };
  }
  function readBackup(text, now) {
    let d;
    try { d = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error('That file isn’t an Up Next backup. Look for one named “up-next-backup”.'); }
    if (!d || d.app !== 'up-next' || !Array.isArray(d.items)) throw new Error('That file isn’t an Up Next backup. Look for one named “up-next-backup”.');
    const seen = new Set();
    const items = d.items.map((x) => clean(x, now)).filter((i) => i && !seen.has(i.id) && seen.add(i.id));
    return { items, exportedAt: time(d.exportedAt), skipped: d.items.length - items.length };
  }
  // Newest version of each title wins; same-named titles are not doubled up.
  function mergeBackup(current, incoming) {
    const map = new Map(current.map((i) => [i.id, i]));
    let added = 0, updated = 0, same = 0;
    for (const i of incoming) {
      const mine = map.get(i.id);
      if (mine) { if (i.updated > mine.updated) { map.set(i.id, i); updated += 1; } else same += 1; continue; }
      const twin = current.find((c) => c.type === i.type && normTitle(c.title) === normTitle(i.title) && (!c.year || !i.year || c.year === i.year));
      if (twin) { same += 1; continue; }
      map.set(i.id, i); added += 1;
    }
    return { items: [...map.values()], added, updated, same };
  }

  function samples(now) {
    return [
      { id: 'sample-1', title: 'Paddington 2', type: 'movie', status: 'want', year: 2017, runtime: 103, genres: ['Comedy', 'Family'], tags: ['Family'], priority: 'must', by: 'Everyone, honestly', added: now },
      { id: 'sample-2', title: 'Severance', type: 'series', status: 'watching', year: 2022, runtime: 50, genres: ['Drama', 'Sci-Fi', 'Mystery'], service: 'Apple TV+', tags: ['Partner'], season: 1, episode: 3, seasonEps: [9, 10], added: now - 20 * DAY },
      { id: 'sample-3', title: 'Arrival', type: 'movie', status: 'want', year: 2016, runtime: 116, genres: ['Sci-Fi', 'Drama'], tags: ['Solo'], notes: 'Watch with the lights off.', added: now - 215 * DAY },
    ].map((s) => clean({ ...s, sample: true }, now));
  }

  /* ---------- TMDB ---------- */
  const TMDB_GENRES = {
    'Science Fiction': ['Sci-Fi'], 'Sci-Fi & Fantasy': ['Sci-Fi', 'Fantasy'], 'Action & Adventure': ['Action', 'Adventure'],
    'War & Politics': ['War'], Kids: ['Family'], 'TV Movie': [],
  };
  const TMDB_SERVICES = [[/^netflix/i, 'Netflix'], [/^(amazon )?prime video/i, 'Prime Video'], [/^disney/i, 'Disney+'], [/^apple tv(\+| plus|$)/i, 'Apple TV+'], [/^dstv/i, 'DStv']];
  function fromTmdb(d, type, now) {
    const za = (((d['watch/providers'] || {}).results || {}).ZA) || {};
    const streams = [...new Set([...(za.flatrate || []), ...(za.free || []), ...(za.ads || [])].map((p) => {
      const known = TMDB_SERVICES.find(([re]) => re.test(p.provider_name));
      return known ? known[1] : p.provider_name;
    }))];
    const out = {
      tmdbId: d.id, title: (type === 'series' ? d.name : d.title) || '',
      year: int(String((type === 'series' ? d.first_air_date : d.release_date) || '').slice(0, 4), 1870, 2200),
      genres: [...new Set((d.genres || []).flatMap((g) => TMDB_GENRES[g.name] || [g.name]))],
      poster: d.poster_path || '', streams, streamsAt: now, type,
      runtime: type === 'series'
        ? (d.episode_run_time || [])[0] || (d.last_episode_to_air || {}).runtime || null
        : d.runtime || null,
      seasonEps: [],
    };
    if (type === 'series') {
      const s = (d.seasons || []).filter((x) => x.season_number > 0).sort((a, b) => a.season_number - b.season_number).map((x) => x.episode_count);
      // Announced seasons with no episodes yet come last; stop at the first one.
      const gap = s.findIndex((n) => !n);
      out.seasonEps = gap < 0 ? s : s.slice(0, gap);
    }
    return out;
  }

  return { DAY, STATUSES, TAGS, GENRES, SERVICES, MOODS, TIMES, normTitle, findDuplicate, hash, totalEpisodes, episodesSeen, nextEpisode, prevEpisode, withStatus, filterSort, dusty, monthsAgo, pickPool, pickOne, stats, clean, newId, makeBackup, readBackup, mergeBackup, samples, fromTmdb };
})();
if (typeof module !== 'undefined') module.exports = Logic;
