/* =========================================================
   The Mater League — live data from the Sleeper API,
   plus match results from data/matchups.csv + data/cup.csv
   ========================================================= */
(function () {
  const LEAGUE_ID = "1390750210698780672";
  const SPORT = "clubsoccer:epl";
  const API = "https://api.sleeper.app/v1";
  const PLAYOFF_SPOTS = 6;
  const PLAYER_CACHE_KEY = "nym-players-v3";
  const PLAYER_CACHE_TTL = 12 * 60 * 60 * 1000;
  const PHOTO_CACHE = "nym-photo-";
  const LORE = window.MATER_LEAGUE || {};

  // categorical order validated for dark surfaces (CVD-safe adjacent pairs); colour follows roster ID
  const SERIES = ["#00a35a", "#9460c9", "#b8860b", "#4a78d0", "#d0601c", "#1592b0", "#d6246f", "#8c8c2a"];

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // scores move in quarter-points, so keep up to two decimals (541.0, 79.75); d = 0 rounds to whole numbers
  const num = (n, d = 1) => Number(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d === 0 ? 0 : Math.max(d, 2) });
  const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  const state = {
    league: null, teams: [], byRoster: {}, players: {}, txns: [], week: 0,
    results: [], hasResults: false, derbies: [], projections: {}, seasonPts: {}, rankHistory: null, cupLevels: [],
  };

  // ---------- fetch helpers ----------
  async function get(path) {
    const r = await fetch(API + path);
    if (!r.ok) throw new Error(`${path} → ${r.status}`);
    return r.json();
  }

  // Players file is ~2 MB; keep a trimmed copy for 12h so repeat visits are instant.
  // data/player-fixes.json: corrections to Sleeper's player list (e.g. a keeper filed as a team defence)
  async function playerFixes(p) {
    try {
      const fx = await fetch("data/player-fixes.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : {}));
      for (const [id, x] of Object.entries(fx)) {
        if (id.startsWith("_")) continue;
        p[id] = { ...(p[id] || {}), n: x.full_name, l: x.last_name, c: x.team_abbr, p: x.fantasy_positions[0], ps: x.fantasy_positions, t: x.team, i: (p[id] && p[id].i) || "" };
      }
    } catch (_) {}
    return p;
  }
  async function loadPlayers() {
    try {
      const cached = JSON.parse(localStorage.getItem(PLAYER_CACHE_KEY) || "null");
      if (cached && Date.now() - cached.t < PLAYER_CACHE_TTL) return playerFixes(cached.p);
    } catch (_) {}
    const raw = await get(`/players/${SPORT}`);
    const p = {};
    for (const [id, x] of Object.entries(raw)) {
      // primary position first: Sleeper's "position" (Saka is a midfielder who can also play forward)
      const fp = x.fantasy_positions || [], prim = fp.includes(x.position) ? x.position : fp[0] || x.position || "";
      p[id] = {
        n: x.full_name || [x.first_name, x.last_name].filter(Boolean).join(" ") || "Unknown",
        l: x.last_name || x.full_name || "",
        c: x.team_abbr || "",
        p: prim,
        ps: fp.length ? [prim, ...fp.filter((q) => q !== prim)] : [],
        t: x.team || "",
        i: x.injury_status || "",
      };
    }
    try { localStorage.setItem(PLAYER_CACHE_KEY, JSON.stringify({ t: Date.now(), p })); } catch (_) {}
    return playerFixes(p);
  }

  // Season points + per-90 projection for every player, from weekly Sleeper stats and league scoring.
  // Per-90 needs at least 90 minutes played, otherwise a 5-minute cameo would project absurdly high.
  function buildProjections(statsByWeek, scoring) {
    const agg = {};
    for (const week of statsByWeek) {
      for (const [pid, line] of Object.entries(week || {})) {
        let pts = 0;
        for (const [k, v] of Object.entries(line)) if (k.startsWith("pos_") && scoring[k] !== undefined) pts += Number(v) * Number(scoring[k]);
        const a = (agg[pid] ||= { pts: 0, min: 0, gp: 0 });
        a.pts += pts; a.min += Number(line.min) || 0; a.gp += 1;
      }
    }
    const proj = {}, season = {};
    for (const [pid, a] of Object.entries(agg)) {
      season[pid] = a.pts;
      proj[pid] = a.min >= 90 ? { v: (a.pts / a.min) * 90, per90: true } : { v: a.pts / a.gp, per90: false };
    }
    return { proj, season };
  }

  // Wikipedia headshots, cached (hits for 30 days, misses for 3)
  async function playerPhoto(name) {
    const key = PHOTO_CACHE + name;
    try {
      const c = JSON.parse(localStorage.getItem(key) || "null");
      if (c && Date.now() - c.t < (c.u ? 30 : 3) * 864e5) return c.u;
    } catch (_) {}
    let url = null;
    try {
      const s = await fetch(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(name + " footballer")}&srlimit=1&format=json&origin=*`).then((r) => r.json());
      const title = s.query && s.query.search && s.query.search[0] && s.query.search[0].title;
      if (title) {
        const sum = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`).then((r) => (r.ok ? r.json() : null));
        url = (sum && sum.thumbnail && sum.thumbnail.source) || null;
      }
    } catch (_) { return null; }
    try { localStorage.setItem(key, JSON.stringify({ u: url, t: Date.now() })); } catch (_) {}
    return url;
  }
  const sleeperHeadshot = (pid) => `https://sleepercdn.com/content/clubsoccer/players/${pid}.jpg`;
  const clubLogo = (teamId) => (teamId ? `<img class="club-logo" src="https://sleepercdn.com/images/team_logos/clubsoccer/${esc(teamId)}.png" alt="" width="16" height="16" loading="lazy" onerror="this.remove()">` : "");
  const loadImage = (url) => new Promise((res) => { const img = new Image(); img.onload = () => res(img); img.onerror = () => res(null); img.src = url; });
  // Sleeper headshots come in several framings. 350x350 and tall 220x280 are half-body shots (face small at
  // the top: the CSS default zooms in on it). Other squares (300, 360, the odd big one) are face close-ups and
  // wide ones (400x268, 300x201) are head-and-shoulders; neither may be zoomed like the half-body shots.
  // Wikipedia fallbacks can be any photo, so they just fill the circle from the top.
  const photoKind = (img, sleeper = true) => {
    const w = img.naturalWidth, h = img.naturalHeight;
    if (!sleeper) return "is-portrait";
    if (w > h * 1.2) return "is-wide";
    if (Math.abs(w - h) <= w * 0.12 && w !== 350) return "is-closeup";
    return "";
  };
  // Sleeper's headshot first; fall back to Wikipedia (a few lookups at a time) for the handful Sleeper lacks
  async function loadPhotos(pids, root) {
    const queue = [...pids];
    const paint = (pid, url, img) => $$(`[data-photo="${pid}"]`, root).forEach((el) => {
      el.style.backgroundImage = `url("${url}")`;
      el.classList.add("has-photo");
      const kind = photoKind(img, url.includes("sleepercdn.com"));
      if (kind) el.classList.add(kind);
    });
    const worker = async () => {
      while (queue.length) {
        const pid = queue.shift();
        const p = state.players[pid];
        if (!p || !root.isConnected) continue;
        const img = await loadImage(sleeperHeadshot(pid));
        if (img) { paint(pid, sleeperHeadshot(pid), img); continue; }
        const url = await playerPhoto(p.n);
        const alt = url && root.isConnected ? await loadImage(url) : null;
        if (alt) paint(pid, url, alt);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }

  // ---------- club identity ----------
  // classic kit pairs (both dark enough for white text on the banner gradient)
  const KITS = [
    ["#0b1f3a", "#c8102e"], ["#670e36", "#2a6db0"], ["#034694", "#0b1f3a"], ["#1b5e3b", "#9a7a34"],
    ["#8b0d1a", "#1a1a1a"], ["#132257", "#5a6f9c"], ["#7a263a", "#b08a3e"], ["#274488", "#c8102e"],
  ];
  function hash(s) { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; }
  function initials(name) {
    const words = String(name).replace(/[^\p{L}\p{N}\s]/gu, "").split(/\s+/).filter(Boolean);
    return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || "?").slice(0, 2)).toUpperCase();
  }
  function crestSVG(t) {
    const [a, b] = t.kit;
    return `<svg viewBox="0 0 64 64" aria-hidden="true">
      <rect width="64" height="64" fill="${a}"/>
      <path d="M0 64 L64 0 L64 22 L22 64 Z" fill="${b}" opacity="0.9"/>
      <circle cx="32" cy="32" r="21" fill="rgba(14,0,19,0.78)" stroke="#fff" stroke-width="2"/>
      <text x="32" y="39" text-anchor="middle" font-family="Anton, Impact, sans-serif" font-size="20" fill="#fff">${esc(initials(t.name))}</text>
    </svg>`;
  }
  function crest(t, size = "") {
    const cls = `crest ${size ? "crest--" + size : ""}`;
    if (!t) return `<span class="${cls}"></span>`;
    if (t.logo) return `<span class="${cls}"><img src="${esc(t.logo)}" alt="" loading="lazy" width="96" height="96" data-fallback="${t.rosterId}"></span>`;
    return `<span class="${cls}">${crestSVG(t)}</span>`;
  }
  // swap broken logo images for the generated crest
  document.addEventListener("error", (e) => {
    const img = e.target;
    if (img.tagName === "IMG" && img.dataset.fallback) {
      const t = state.byRoster[img.dataset.fallback];
      if (t) img.parentElement.innerHTML = crestSVG(t);
    }
  }, true);
  const teamName = (id) => (state.byRoster[id] ? state.byRoster[id].name : "TBD");
  // power-rankings emblem: crown for No. 1, poo for last, from the latest public round
  const EMBLEM = { top: ["\u{1F451}", "No. 1 in the power rankings"], bottom: ["\u{1F4A9}", "Last in the power rankings"] };
  const emblem = (t) => {
    const e = t && t.prTag && EMBLEM[t.prTag];
    return e ? `<span class="pr-emblem pr-emblem--${t.prTag}" role="img" aria-label="${e[1]}" title="${e[1]} (Gameweek ${state.prEmblemWeek})">${e[0]}</span>` : "";
  };
  const club = (t) => (t ? esc(t.name) + emblem(t) : "TBD");           // club name as HTML, with emblem
  const clubById = (id) => club(state.byRoster[id]);
  // "Supports <badge> Chelsea" from data/league.js (favourite Premier League club)
  const EPL_ABBR = { "Arsenal": "ARS", "Aston Villa": "AVL", "Bournemouth": "BOU", "Brentford": "BRE", "Brighton": "BHA", "Chelsea": "CHE",
    "Crystal Palace": "CRY", "Everton": "EVE", "Fulham": "FUL", "Liverpool": "LIV", "Manchester City": "MCI", "Manchester United": "MUN",
    "Newcastle": "NEW", "Nottingham Forest": "NFO", "Spurs": "TOT", "Tottenham": "TOT", "West Ham": "WHU", "Wolves": "WOL",
    "Leeds": "LEE", "Burnley": "BUR", "Sunderland": "SUN", "Hull": "HUL", "Hull City": "HUL", "Coventry": "COV", "Coventry City": "COV", "Ipswich": "IPS" };
  // the Premier League club a manager supports, and its Sleeper team id (for the crest image)
  function favClub(t) {
    const fav = ((window.MATER_LEAGUE && window.MATER_LEAGUE.favourites) || {})[t.manager.toLowerCase()];
    if (!fav) return null;
    const abbr = EPL_ABBR[fav];
    const p = abbr && Object.values(state.players || {}).find((x) => x.c === abbr && x.t);
    return { name: fav, team: p ? p.t : null };
  }
  const favCrest = (t) => { const f = favClub(t); return f && f.team ? `https://sleepercdn.com/images/team_logos/clubsoccer/${f.team}.png` : null; };
  function supports(t) {
    const f = favClub(t);
    if (!f) return "";
    return `<span class="badge badge--fav">${f.team ? clubLogo(f.team) : ""}Supports ${esc(f.name)}</span>`;
  }
  const clubText = (t) => t.name + (t.prTag ? " " + EMBLEM[t.prTag][0] : ""); // plain text (dropdowns)

  // ---------- build model ----------
  function buildTeams(users, rosters) {
    const userById = Object.fromEntries(users.map((u) => [u.user_id, u]));
    return rosters.map((r) => {
      const u = userById[r.owner_id] || {};
      const md = u.metadata || {};
      const s = r.settings || {};
      const manager = u.display_name || "Vacant";
      const name = md.team_name || `${manager} FC`;
      const logo = md.avatar || (u.avatar ? `https://sleepercdn.com/avatars/thumbs/${u.avatar}` : "");
      return {
        rosterId: r.roster_id,
        color: SERIES[(r.roster_id - 1) % SERIES.length],
        name, manager, logo,
        kit: KITS[hash(name) % KITS.length],
        w: s.wins || 0, l: s.losses || 0, d: s.ties || 0,
        pf: (s.fpts || 0) + (s.fpts_decimal || 0) / 100,
        pa: (s.fpts_against || 0) + (s.fpts_against_decimal || 0) / 100,
        pp: (s.ppts || 0) + (s.ppts_decimal || 0) / 100,
        faabUsed: s.waiver_budget_used || 0,
        record: (r.metadata && r.metadata.record) || "",
        streak: (r.metadata && r.metadata.streak) || "",
        starters: (r.starters || []).filter((id) => id && id !== "0"),
        slots: r.starters || [],
        formations: parseFormations(r.metadata && r.metadata.formation),
        players: r.players || [],
        reserve: r.reserve || [],
      };
    });
  }

  // roster metadata stores {"gameweek": "D-M-F"} for each week the manager changed shape
  function parseFormations(raw) {
    try {
      const obj = typeof raw === "string" ? JSON.parse(raw) : raw || {};
      return Object.entries(obj).map(([wk, f]) => ({ wk: +wk, f: String(f) })).filter((x) => /^\d-\d-\d$/.test(x.f)).sort((a, b) => a.wk - b.wk);
    } catch (_) { return []; }
  }
  // the formation in force for a week is the latest one set on or before it
  const formationFor = (t, week) => [...t.formations].reverse().find((x) => x.wk <= week) || t.formations[0] || null;

  // Put the XI on the lines the way Sleeper does: fixed slots stay put, flex slots
  // fill whatever the chosen formation still needs, preferring the player's own position.
  const FLEX = { FM_FLEX: ["F", "M"], MD_FLEX: ["M", "D"], FMD_FLEX: ["F", "M", "D"] };
  function lineUp(t, formation) {
    const lines = { GK: [], D: [], M: [], F: [] };
    const pl = (pid) => state.players[pid] || { n: `Player ${pid}`, l: pid, c: "", p: "", ps: [], i: "" };
    const slotNames = ((state.league && state.league.roster_positions) || []).filter((s) => s !== "BN" && s !== "IR");
    if (!formation || !slotNames.length) {
      t.starters.forEach((pid) => { const p = pl(pid); (lines[p.p] || lines.M).push({ ...p, id: pid }); });
      return lines;
    }
    const [d, m, f] = formation.split("-").map(Number);
    const need = { GK: 1, D: d, M: m, F: f };
    const flex = [];
    t.slots.forEach((pid, i) => {
      if (!pid || pid === "0") return;
      const slot = slotNames[i];
      if (lines[slot]) { lines[slot].push({ ...pl(pid), id: pid }); need[slot]--; }
      else flex.push({ pid, allowed: FLEX[slot] || ["M"] });
    });
    flex.forEach(({ pid, allowed }) => {
      const p = pl(pid);
      const own = (p.ps && p.ps.length ? p.ps : [p.p]).filter((x) => allowed.includes(x) && need[x] > 0);
      const line = own[0] || allowed.find((x) => need[x] > 0) || (lines[p.p] ? p.p : "M");
      lines[line].push({ ...p, id: pid });
      need[line]--;
    });
    return lines;
  }

  function rank(teams) {
    return [...teams].sort((a, b) => b.w - a.w || b.d - a.d || b.pf - a.pf).map((t, i) => Object.assign(t, { pos: i + 1 }));
  }

  // Streak runs straight from Sleeper's per-week record string ("WWLWW"), so they're live today.
  function streakRuns(t, startWeek) {
    const runs = [];
    t.record.split("").forEach((r, i) => {
      const wk = startWeek + i, last = runs[runs.length - 1];
      if (last && last.type === r) { last.len++; last.end = wk; } else runs.push({ type: r, len: 1, start: wk, end: wk });
    });
    return runs;
  }

  // Everything that needs real matchups: splits, h2h, all-play, consistency, optimal lineups.
  // ---------- WEEKLY RECAP IMAGE ----------
  // One shareable picture per gameweek for the Sleeper group chat (a bot can't post there): podium,
  // records broken that week, and six headline numbers. Phones get the share sheet (straight into
  // Sleeper); computers download the PNG.
  function recapData(week) {
    const games = state.results.filter((m) => m.week === week);
    if (!games.length) return null;
    const before = state.results.filter((m) => m.week < week);
    const T = (id) => state.byRoster[id];
    const sides = (ms) => ms.flatMap((m) => [
      { id: m.home, s: m.homePts, o: m.awayPts, opp: m.away, best: m.homeBest },
      { id: m.away, s: m.awayPts, o: m.homePts, opp: m.home, best: m.awayBest },
    ]);
    const now = sides(games), past = sides(before);
    const margin = (m) => Math.abs(m.homePts - m.awayPts);
    const winLose = (m) => (m.homePts >= m.awayPts ? [m.home, m.homePts, m.away, m.awayPts] : [m.away, m.awayPts, m.home, m.homePts]);
    const pick = (arr, f, dir = 1) => arr.reduce((a, b) => (dir * (f(b) - f(a)) > 0 ? b : a));
    const blow = pick(games, margin), close = pick(games, margin, -1);
    const decided = games.filter((m) => m.homePts !== m.awayPts);
    const lowWin = decided.length ? pick(decided, (m) => Math.max(m.homePts, m.awayPts), -1) : null;
    const highLoss = decided.length ? pick(decided, (m) => Math.min(m.homePts, m.awayPts)) : null;
    const benchers = now.filter((x) => Number.isFinite(x.best));
    const bench = benchers.length ? pick(benchers, (x) => x.best - x.s) : null;
    // player of the week: best starter in the logged XIs
    const xi = (state.lineups || []).filter((r) => +r.week === week && r.slot !== "BN");
    const star = xi.length ? xi.reduce((a, b) => (+b.pts > +a.pts ? b : a)) : null;
    // records: this week beats every earlier week (needs at least one earlier week)
    const records = [];
    if (before.length) {
      const pd = decided.length ? before.filter((m) => m.homePts !== m.awayPts) : [];
      const chk = (label, val, prev, higher, who, ids = []) => { if (prev.length && (higher ? val > Math.max(...prev) : val < Math.min(...prev))) records.push({ label, val, who, ids }); };
      const hi = pick(now, (x) => x.s), lo = pick(now, (x) => x.s, -1);
      chk("Highest score of the season", hi.s, past.map((x) => x.s), true, T(hi.id).name, [hi.id]);
      chk("Lowest score of the season", lo.s, past.map((x) => x.s), false, T(lo.id).name, [lo.id]);
      chk("Biggest blowout of the season", margin(blow), before.map(margin), true, T(winLose(blow)[0]).name, [winLose(blow)[0]]);
      chk("Closest game of the season", margin(close), before.map(margin), false, `${T(close.home).name} v ${T(close.away).name}`, [winLose(close)[0]]);
      const comb = pick(games, (m) => m.homePts + m.awayPts);
      chk("Highest-scoring matchup", comb.homePts + comb.awayPts, before.map((m) => m.homePts + m.awayPts), true, `${T(comb.home).name} v ${T(comb.away).name}`, [comb.home]);
      if (lowWin) chk("Lowest winning score", winLose(lowWin)[1], pd.map((m) => Math.max(m.homePts, m.awayPts)), false, T(winLose(lowWin)[0]).name, [winLose(lowWin)[0]]);
      if (highLoss) chk("Highest losing score", winLose(highLoss)[3], pd.map((m) => Math.min(m.homePts, m.awayPts)), true, T(winLose(highLoss)[2]).name, [winLose(highLoss)[2]]);
      if (bench) chk("Most points left on the bench", bench.best - bench.s, past.filter((x) => Number.isFinite(x.best)).map((x) => x.best - x.s), true, T(bench.id).name, [bench.id]);
    }
    return { week, podium: weekFinishes(week).slice(0, 3), blow, close, lowWin, highLoss, bench, star, records, winLose, margin };
  }

  // Four 1080x1350 cards, shared together: results, players of the week, left on the bench, the week in numbers.
  // Style: bold blocks on deep purple, neon pitch green / hot pink / gold, Anton headlines, a ball watermark.
  const RC = { W: 1080, H: 1350, green: "#00ff85", pink: "#ff2d6f", gold: "#f5c84c", cream: "#fbf7ee", soft: "#cfc6e0", ink: "#14001a",
    pos: { GK: ["#f5c84c", "Goalkeeper"], DEF: ["#4da3ff", "Defender"], MID: ["#00ff85", "Midfielder"], FWD: ["#ff2d6f", "Forward"] } };
  const RC_POS = ["GK", "DEF", "MID", "FWD"];
  async function recapSlides(week) {
    const d = recapData(week);
    if (!d) return [];
    await Promise.all(["400 96px Anton", "700 30px 'Barlow Condensed'", "700 30px Barlow", "600 30px Barlow", "500 30px Barlow"].map((f) => document.fonts.load(f).catch(() => {})));
    const { W, H } = RC;
    const T = (id) => { const t = state.byRoster[id]; return t ? { ...t, name: t.name.trim() } : t; };
    const cache = {};
    // a fresh CORS copy: the page's own <img> tags cached these without CORS, which would block drawing them
    const img = (src) => (cache[src] ||= new Promise((res) => { if (!src) return res(null); const i = new Image(); i.crossOrigin = "anonymous"; i.onload = () => res(i); i.onerror = () => res(null); i.src = src + (src.includes("?") ? "&" : "?") + "recap=1"; }));
    // media/soccerball.png, cut out of its grey backdrop along the ball's outline (centre 431,267, radius ~228)
    const ball = await new Promise((res) => {
      const i = new Image();
      i.onload = () => { const k = document.createElement("canvas"); k.width = k.height = 512; const q = k.getContext("2d");
        q.beginPath(); q.arc(256, 256, 255, 0, Math.PI * 2); q.clip(); q.drawImage(i, 431 - 229, 267 - 229, 458, 458, 0, 0, 512, 512); res(k); };
      i.onerror = () => res(null);
      i.src = "media/soccerball.png";
    });

    // each section is drawn on a transparent card-sized canvas: just its kicker, title and content
    const slide = (n, total, kicker, title) => {
      const c = document.createElement("canvas"); c.width = W; c.height = H;
      const x = c.getContext("2d");
      text(x, kicker.toUpperCase(), 60, 196, "700 30px 'Barlow Condensed'", RC.pink);
      const ts = shrink(x, title.toUpperCase(), W - 120, 112, 70, "Anton, Impact, sans-serif", "400");
      text(x, title.toUpperCase(), 56, 300, ts, RC.cream);
      return { c, x };
    };
    function text(x, s, px, py, font, color, align = "left") { x.font = font; x.fillStyle = color; x.textAlign = align; x.textBaseline = "alphabetic"; x.fillText(s, px, py); }
    // largest font (down to min) that fits maxW
    function shrink(x, s, maxW, size, min, family, weight = "700") {
      let f = size;
      for (; f > min; f -= 2) { x.font = `${weight} ${f}px ${family}`; if (x.measureText(s).width <= maxW) break; }
      return `${weight} ${f}px ${family}`;
    }
    // wrap into at most `max` lines at the given font; shrinks the font first so a full name is never cut
    function lines(x, s, maxW, size, min, family, weight, max = 2) {
      for (let f = size; f >= min; f -= 2) {
        x.font = `${weight} ${f}px ${family}`;
        const words = String(s).split(" "), out = [];
        let cur = "";
        for (const w of words) { const t = cur ? cur + " " + w : w; if (x.measureText(t).width > maxW && cur) { out.push(cur); cur = w; } else cur = t; }
        if (cur) out.push(cur);
        if (out.length <= max && out.every((l) => x.measureText(l).width <= maxW)) return { font: x.font, out, size: f };
      }
      x.font = `${weight} ${min}px ${family}`;
      return { font: x.font, out: [s], size: min };
    }
    function rrect(x, px, py, w, h, r, fill) { x.fillStyle = fill; x.beginPath(); x.roundRect ? x.roundRect(px, py, w, h, r) : x.rect(px, py, w, h); x.fill(); }
    async function avatar(x, t, cx, cy, r, ring = RC.cream) {
      x.save(); x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.fillStyle = t.kit[0]; x.fill(); x.clip();
      const im = await img(t.logo);
      if (im) x.drawImage(im, cx - r, cy - r, r * 2, r * 2);
      else { x.fillStyle = RC.cream; x.font = `400 ${Math.round(r * 0.8)}px Anton, Impact, sans-serif`; x.textAlign = "center"; x.fillText(initials(t.name), cx, cy + r * 0.28); }
      x.restore();
      x.lineWidth = Math.max(3, r * 0.08); x.strokeStyle = ring; x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.stroke();
    }
    async function headshot(x, pid, cx, cy, r, ring) {
      x.save(); x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.fillStyle = "#fff"; x.fill(); x.clip();
      const ph = await img(sleeperHeadshot(pid));
      if (ph) {
        const w = ph.naturalWidth, h = ph.naturalHeight;
        // half-body shots (350 square, 220x280): zoom on the face at the top; close-ups and wide shots: cover
        if ((w === 350 && h === 350) || h > w * 1.15) { const s = w * 0.62; x.drawImage(ph, (w - s) / 2, h * 0.02, s, s, cx - r, cy - r, r * 2, r * 2); }
        else { const sc = Math.max((r * 2) / w, (r * 2) / h); x.drawImage(ph, cx - (w * sc) / 2, cy - (h * sc) * 0.42, w * sc, h * sc); }
      } else { x.fillStyle = "#3a2a4a"; x.fillRect(cx - r, cy - r, r * 2, r * 2); }
      x.restore();
      x.lineWidth = 6; x.strokeStyle = ring; x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.stroke();
    }

    const total = 4, out = [];
    // ---- 1. results: podium + every scoreline ----
    {
      const { c, x } = slide(1, total, "Results", "Matchday recap");
      const spots = [[d.podium[1], 2, 220, "#dfe4ec", "2ND"], [d.podium[0], 1, 540, RC.gold, "1ST"], [d.podium[2], 3, 860, "#e0955a", "3RD"]];
      for (const [r, place, cx, col, lab] of spots) {
        if (!r) continue;
        const t = T(r.id), rad = place === 1 ? 92 : 70, cy = place === 1 ? 450 : 482;
        await avatar(x, t, cx, cy, rad, col);
        rrect(x, cx - 38, cy + rad - 18, 76, 36, 18, col);
        text(x, lab, cx, cy + rad + 9, "700 24px 'Barlow Condensed'", RC.ink, "center");
        const nm = lines(x, t.name, 290, 30, 22, "Barlow", "700", 2);
        nm.out.forEach((l, i) => text(x, l, cx, cy + rad + 60 + i * (nm.size + 4), nm.font, RC.cream, "center"));
        text(x, num(r.s, 2), cx, 718, `400 ${place === 1 ? 58 : 46}px Anton, Impact, sans-serif`, col, "center");   // scores share one baseline
      }
      // scoreboard
      let y = 770;
      const games = state.results.filter((m) => m.week === week);
      // a derby gets a gold strip under its scoreline naming the derby and who won it
      const derbyOf = (m) => { const h = state.byRoster[m.home], a = state.byRoster[m.away]; return h && h.derby && derbyRival(h) === a ? h.derby : null; };
      const nDerby = games.filter(derbyOf).length, STRIP = 34, GAP = 12;
      const rowH = Math.min(104, (500 - GAP * (games.length - 1) - STRIP * nDerby) / games.length);
      for (const m of games) {
        const H1 = T(m.home), A1 = T(m.away), hw = m.homePts > m.awayPts, aw = m.awayPts > m.homePts;
        const dz = derbyOf(m), boxH = rowH + (dz ? STRIP : 0);
        rrect(x, 60, y, W - 120, boxH, 22, dz ? "rgba(245,200,76,0.14)" : "rgba(255,255,255,0.07)");
        if (dz) {
          x.strokeStyle = RC.gold; x.lineWidth = 3; x.beginPath(); x.roundRect ? x.roundRect(60, y, W - 120, boxH, 22) : x.rect(60, y, W - 120, boxH); x.stroke();
          const who = hw ? H1.name : aw ? A1.name : null;
          const msg = `★  ${dz.name.toUpperCase()}  ·  ${who ? `${who.toUpperCase()} WIN THE DERBY` : "HONOURS EVEN"}`;
          text(x, msg, W / 2, y + rowH + 22, shrink(x, msg, W - 180, 22, 15, "'Barlow Condensed'", "700"), RC.gold, "center");
        }
        const cy0 = y + rowH / 2 - 52;   // centre the scoreline within the row (rows shrink when derbies need room)
        await avatar(x, H1, 112, cy0 + 52, 32);
        await avatar(x, A1, W - 112, cy0 + 52, 32);
        const hn = lines(x, H1.name, 205, 26, 18, "Barlow", "700", 2), an = lines(x, A1.name, 205, 26, 18, "Barlow", "700", 2);
        hn.out.forEach((l, i) => text(x, l, 160, cy0 + 52 + (i - (hn.out.length - 1) / 2) * (hn.size + 2) + hn.size * 0.35, hn.font, RC.cream));
        an.out.forEach((l, i) => text(x, l, W - 160, cy0 + 52 + (i - (an.out.length - 1) / 2) * (an.size + 2) + an.size * 0.35, an.font, RC.cream, "right"));
        text(x, num(m.homePts, 2), W / 2 - 20, cy0 + 66, "400 40px Anton, Impact, sans-serif", hw ? RC.green : RC.soft, "right");
        text(x, "–", W / 2, cy0 + 64, "400 32px Anton, Impact, sans-serif", RC.soft, "center");
        text(x, num(m.awayPts, 2), W / 2 + 20, cy0 + 66, "400 40px Anton, Impact, sans-serif", aw ? RC.green : RC.soft);
        y += boxH + GAP;
      }
      out.push(c);
    }

    // ---- 2 & 3. best starter / best benched player at each position ----
    const rows = (state.lineups || []).filter((r) => +r.week === week);
    const posOfRow = (r) => (r.slot !== "BN" ? r.slot : G_POS[((state.players[r.player_id] || {}).ps || [])[0] || (state.players[r.player_id] || {}).p]);
    const bestAt = (pool) => RC_POS.map((p) => { const c = pool.filter((r) => posOfRow(r) === p); return [p, c.length ? c.reduce((a, b) => (+b.pts > +a.pts ? b : a)) : null]; });
    async function playerSlide(n, kicker, title, picks, verb) {
      const { c, x } = slide(n, total, kicker, title);
      let y = 350;
      const rh = 230;
      for (const [p, r] of picks) {
        const [col, label] = RC.pos[p];
        rrect(x, 60, y, W - 120, rh - 22, 26, "rgba(255,255,255,0.07)");
        rrect(x, 60, y, 16, rh - 22, 8, col);
        if (!r) { text(x, `${label}: nobody this week`, 110, y + 112, "600 30px Barlow", RC.soft); y += rh; continue; }
        const t = T(rosterOf(r.manager));
        await headshot(x, r.player_id, 180, y + (rh - 22) / 2, 78, col);
        rrect(x, 286, y + 30, 54 + label.length * 13, 34, 17, col);
        text(x, label.toUpperCase(), 304, y + 56, "700 22px 'Barlow Condensed'", RC.ink);
        const nm = lines(x, r.player, 470, 46, 30, "Anton, Impact, sans-serif", "400", 1);
        text(x, nm.out[0], 286, y + 118, nm.font, RC.cream);
        const pl = state.players[r.player_id] || {};
        if (t) {
          await avatar(x, t, 304, y + 160, 20);
          const sub = `${verb} ${t.name}${pl.c ? ` · ${pl.c}` : ""}`;
          const sf = shrink(x, sub, 440, 24, 18, "Barlow", "600");
          text(x, sub, 334, y + 168, sf, RC.soft);
        }
        text(x, gp(+r.pts), W - 100, y + 130, "400 92px Anton, Impact, sans-serif", col, "right");
        text(x, "PTS", W - 100, y + 168, "700 22px 'Barlow Condensed'", RC.soft, "right");
        y += rh;
      }
      return c;
    }
    out.push(await playerSlide(2, "Best starter at every position", "Players of the week", bestAt(rows.filter((r) => r.slot !== "BN")), "Started by"));
    out.push(await playerSlide(3, "Best player left out at every position", "Left on the bench", bestAt(rows.filter((r) => r.slot === "BN" && +r.min > 0)), "Benched by"));

    // ---- 4. the week in numbers ----
    {
      const { c, x } = slide(4, total, "Superlatives", "The week in numbers");
      let y = 340;

      const wl = (m) => d.winLose(m);
      const items = [];
      items.push(["Biggest blowout", `by ${num(d.margin(d.blow), 2)}`, `${T(wl(d.blow)[0]).name} beat ${T(wl(d.blow)[2]).name}, ${num(wl(d.blow)[1], 2)}–${num(wl(d.blow)[3], 2)}`, [wl(d.blow)[0], wl(d.blow)[2]], RC.green]);
      items.push(["Closest game", `by ${num(d.margin(d.close), 2)}`, `${T(wl(d.close)[0]).name} edged ${T(wl(d.close)[2]).name}, ${num(wl(d.close)[1], 2)}–${num(wl(d.close)[3], 2)}`, [wl(d.close)[0], wl(d.close)[2]], RC.pink]);
      if (d.lowWin) items.push(["Lowest winning score", num(wl(d.lowWin)[1], 2), `${T(wl(d.lowWin)[0]).name} got away with it`, [wl(d.lowWin)[0]], RC.gold]);
      if (d.highLoss) items.push(["Highest losing score", num(wl(d.highLoss)[3], 2), `${T(wl(d.highLoss)[2]).name} were robbed`, [wl(d.highLoss)[2]], "#4da3ff"]);
      if (d.bench) items.push(["Bench blunder", `−${num(d.bench.best - d.bench.s, 2)}`, `${T(d.bench.id).name} scored ${num(d.bench.s, 2)} but could have scored ${num(d.bench.best, 2)}`, [d.bench.id], RC.pink]);
      const rh = Math.min(170, (H - 90 - y) / items.length);
      for (const [label, big, sub, ids, col] of items) {
        rrect(x, 60, y, W - 120, rh - 16, 24, "rgba(255,255,255,0.07)");
        rrect(x, 60, y, 14, rh - 16, 7, col);
        const cy = y + (rh - 16) / 2;
        if (ids.length > 1) { await avatar(x, T(ids[1]), 160, cy + 6, 30); await avatar(x, T(ids[0]), 126, cy - 6, 36, col); }
        else await avatar(x, T(ids[0]), 136, cy, 38, col);
        text(x, label.toUpperCase(), 204, cy - 22, "700 24px 'Barlow Condensed'", col);
        const sb = lines(x, sub, 500, 26, 19, "Barlow", "600", 2);
        sb.out.forEach((l, k) => text(x, l, 204, cy + 14 + k * (sb.size + 4), sb.font, RC.cream));
        text(x, big, W - 92, cy + 22, shrink(x, big, 230, 60, 40, "Anton, Impact, sans-serif", "400"), RC.cream, "right");
        y += rh;
      }
      out.push(c);
    }
    out.ball = ball;
    // records broken: a gold band that goes right under the header
    if (d.records.length) {
      const rec = d.records.slice(0, 3), bh = 70 + rec.length * 74;
      const c = document.createElement("canvas"); c.width = W; c.height = bh + 30;
      const x = c.getContext("2d"), y = 0;
          rrect(x, 60, y, W - 120, bh, 26, "rgba(245,200,76,0.16)");
          x.strokeStyle = RC.gold; x.lineWidth = 3; x.beginPath(); x.roundRect ? x.roundRect(60, y, W - 120, bh, 26) : x.rect(60, y, W - 120, bh); x.stroke();
          text(x, `★  RECORD${rec.length > 1 ? "S" : ""} BROKEN`, 92, y + 48, "700 30px 'Barlow Condensed'", RC.gold);
          for (let i = 0; i < rec.length; i++) {
            const r = rec[i], yy = y + 96 + i * 74;
            if (r.ids && r.ids[0]) await avatar(x, T(r.ids[0]), 116, yy, 26, RC.gold);
            const lab = lines(x, `${r.label}: ${r.who}`, 680, 26, 19, "Barlow", "600", 2);
            lab.out.forEach((l, k) => text(x, l, 158, yy + 9 + (k - (lab.out.length - 1) / 2) * (lab.size + 3), lab.font, RC.cream));
            text(x, num(r.val, 2), W - 92, yy + 16, "400 44px Anton, Impact, sans-serif", RC.gold, "right");
          }
      out.records = c;
    }
    return out;
  }
  // two pictures: results (records broken on top) + players of the week, then left on the bench + the
  // week in numbers. Each has the same header and footer.
  const RECAP_PAGES = [[0, 1], [2, 3]];
  async function recapImages(week) {
    const secs = await recapSlides(week);
    if (!secs.length) return [];
    const { W, H } = RC, CROP = 150, SEC = H - 70 - CROP, TOP = 190, FOOT = 110, ball = secs.ball;
    const pages = RECAP_PAGES.map((ids) => ids.filter((i) => secs[i]));
    return pages.map((ids, pi) => {
      const rec = ids.includes(0) && secs.records ? secs.records : null, REC = rec ? rec.height : 0;
      const c = document.createElement("canvas"); c.width = W; c.height = TOP + REC + ids.length * SEC + FOOT - 40;
      const x = c.getContext("2d");
      const g = x.createLinearGradient(0, 0, W * 0.4, c.height); g.addColorStop(0, "#2b0036"); g.addColorStop(1, "#0d0a2b");
      x.fillStyle = g; x.fillRect(0, 0, W, c.height);
      ids.forEach((_, k) => {
        if (ball) { x.globalAlpha = 0.09; x.drawImage(ball, k % 2 ? -240 : W - 480, TOP + REC + k * SEC - 120, 720, 720); x.globalAlpha = 1; }
        if (k) { x.fillStyle = "rgba(255,255,255,0.08)"; x.fillRect(60, TOP + REC + k * SEC - 30, W - 120, 2); }
      });
      x.strokeStyle = "rgba(255,255,255,0.05)"; x.lineWidth = 4;
      x.beginPath(); x.arc(W / 2, c.height + 40, 300, Math.PI, 2 * Math.PI); x.stroke();
      // header
      x.fillStyle = RC.green; x.fillRect(0, 0, W, 12);
      if (ball) x.drawImage(ball, 56, 50, 92, 92);
      const t = (str, px, py, font, color, align = "left") => { x.font = font; x.fillStyle = color; x.textAlign = align; x.fillText(str, px, py); };
      t("THE MATER LEAGUE", 168, 92, "700 32px 'Barlow Condensed'", RC.cream);
      t(`GAMEWEEK ${week} · WEEKLY RECAP`, 168, 130, "700 30px 'Barlow Condensed'", RC.green);
      t(`${pi + 1}/${pages.length}`, W - 60, 110, "700 30px 'Barlow Condensed'", "rgba(251,247,238,0.55)", "right");
      if (rec) x.drawImage(rec, 0, TOP - 10);
      ids.forEach((i, k) => x.drawImage(secs[i], 0, CROP, W, SEC, 0, TOP + REC + k * SEC - 40, W, SEC));
      // footer
      x.fillStyle = "rgba(255,255,255,0.06)"; x.fillRect(0, c.height - FOOT + 20, W, FOOT - 20);
      t("nicogee01.github.io/mater-league", W / 2, c.height - 38, "600 26px Barlow", "rgba(251,247,238,0.6)", "center");
      return c;
    });
  }
  async function shareRecap(week, btn) {
    const old = btn.textContent; btn.disabled = true; btn.textContent = "Building…";
    try {
      const cards = await recapImages(week);
      if (!cards.length) return;
      const blobs = await Promise.all(cards.map((c) => new Promise((r) => c.toBlob(r, "image/png"))));
      const files = blobs.map((b, i) => new File([b], `mater-league-gw${week}-recap-${i + 1}.png`, { type: "image/png" }));
      // phones: one share sheet with both pictures (save them, or send them straight to Sleeper)
      if (navigator.canShare && navigator.canShare({ files })) {
        try { await navigator.share({ files, title: `Mater League · Gameweek ${week} recap` }); return; } catch (e) { if (e && e.name === "AbortError") return; }
      }
      // computers: download both (a short pause between them so the browser doesn't drop any)
      for (const [i, b] of blobs.entries()) {
        const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = files[i].name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 8000);
        await new Promise((r) => setTimeout(r, 400));
      }
    } finally { btn.disabled = false; btn.textContent = old; }
  }

  // pitch markings drawn to real proportions (see .pitch__lines in styles.css)
  const PITCH_LINES = `<span class="pitch__lines" aria-hidden="true"><span class="pm-field"></span><span class="pm-cc"></span><span class="pm-cs"></span><span class="pm-box"></span><span class="pm-six"></span><span class="pm-spot"></span><span class="pm-d"></span><span class="pm-goal"></span><span class="pm-cor pm-cor--l"></span><span class="pm-cor pm-cor--r"></span></span>`;

  // ---------- SQUAD BY CLUB + MAN OF THE MATCH (club profile) ----------
  // Squad by club: one row per real club, one photo tile per player (a pictograph bar: longest row = most players).
  const CLUB_NAME = Object.fromEntries(Object.entries(EPL_ABBR).reverse().map(([name, abbr]) => [abbr, name]));
  function squadByClubCard(t) {
    const groups = {};
    for (const pid of t.players) {
      const p = state.players[pid];
      if (!p) continue;
      const k = p.c || "—";
      (groups[k] ||= { abbr: k, team: p.t, pids: [] }).pids.push(pid);
    }
    const name = (r) => CLUB_NAME[r.abbr] || r.abbr;
    const all = Object.values(groups).sort((a, b) => b.pids.length - a.pids.length || name(a).localeCompare(name(b)));
    if (!all.length) return "";
    const total = all.reduce((a, r) => a + r.pids.length, 0);
    // top five clubs keep their own slice; everything else folds into "Other"
    const top = all.slice(0, 5), rest = all.slice(5);
    const slices = top.map((r, i) => ({ ...r, color: SERIES[i] }));
    if (rest.length) slices.push({ other: true, abbr: "", pids: rest.flatMap((r) => r.pids), clubs: rest, color: "var(--faint)" });
    // donut: one circle per slice, drawn with dash offsets, a 2px gap between slices
    const R = 62, C = 2 * Math.PI * R;
    let at = 0;
    const arcs = slices.map((s) => {
      const len = (s.pids.length / total) * C, gap = slices.length > 1 ? 2.5 : 0;
      const arc = `<circle r="${R}" cx="80" cy="80" fill="none" stroke="${s.color}" stroke-width="26" stroke-dasharray="${Math.max(0, len - gap).toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-at).toFixed(2)}"><title>${esc(s.other ? `Other: ${s.clubs.length} clubs` : name(s))}, ${s.pids.length} of ${total}</title></circle>`;
      at += len;
      return arc;
    }).join("");
    const crestImg = (team, size = 22) => (team ? `<img src="https://sleepercdn.com/images/team_logos/clubsoccer/${esc(team)}.png" alt="" width="${size}" height="${size}" loading="lazy" onerror="this.remove()">` : "");
    const faces = (pids) => `<span class="sbc__faces">${pids.slice(0, 5).map((pid) => { const p = state.players[pid]; return `<span class="sbc__tile" data-photo="${esc(pid)}" data-player="${esc(pid)}" data-name="${esc(p.n)}" role="button" tabindex="0" title="${esc(p.n)}" aria-label="${esc(p.n)}"><span>${esc(initials(p.n))}</span></span>`; }).join("")}${pids.length > 5 ? `<em>+${pids.length - 5}</em>` : ""}</span>`;
    return `<section class="cp-card sbc"><h4 class="cp-card__title">Squad by club</h4>
      <div class="sbc__wrap">
        <figure class="sbc__donut" role="img" aria-label="${esc(slices.map((s) => `${s.other ? "Other" : name(s)} ${s.pids.length}`).join(", "))} (of ${total} players)">
          <svg viewBox="0 0 160 160"><g transform="rotate(-90 80 80)">${arcs}</g></svg>
          <figcaption><b>${total}</b><small>players<br>${all.length} clubs</small></figcaption>
        </figure>
        <ol class="sbc__legend">${slices.map((s) => `<li>
          <i class="sbc__sw" style="background:${s.color}"></i>
          <span class="sbc__club">${s.other ? `<span class="sbc__mini">${s.clubs.slice(0, 6).map((r) => crestImg(r.team, 16)).join("")}</span><b>Other</b><small>${s.clubs.length} club${s.clubs.length > 1 ? "s" : ""}</small>` : `${crestImg(s.team)}<b>${esc(name(s))}</b>`}</span>
          <span class="sbc__n">${s.pids.length}<small>${Math.round((s.pids.length / total) * 100)}%</small></span>
          ${faces(s.pids)}
        </li>`).join("")}</ol>
      </div>
    </section>`;
  }
  // Man of the Match (league rule): the top scorer on the winning team, so every win brings one.
  // A draw goes to the best player on the pitch from either side.
  function motmCard(t) {
    const tally = {};
    let logged = 0, won = 0;
    for (const g of t.games) {
      const opp = state.byRoster[g.opp];
      const xi = (state.lineups || []).filter((r) => +r.week === g.week && r.slot !== "BN" && (rosterOf(r.manager) === t.rosterId || rosterOf(r.manager) === g.opp));
      if (!xi.length || !opp) continue;
      logged++;
      if (g.res === "L") continue;
      const pool = g.res === "W" ? xi.filter((r) => rosterOf(r.manager) === t.rosterId) : xi;
      if (!pool.length) continue;
      const best = pool.reduce((a, b) => (+b.pts > +a.pts ? b : a));
      if (rosterOf(best.manager) !== t.rosterId) continue;
      won++;
      const x = (tally[best.player_id] ||= { pid: best.player_id, name: best.player, n: 0, top: 0, sum: 0, weeks: [] });
      x.n++; x.top = Math.max(x.top, +best.pts); x.sum += +best.pts; x.weeks.push(g.week);
    }
    if (!logged) return "";
    // top three only (a season is 38 weeks); ties go to whoever scored more across those matches
    const list = Object.values(tally).sort((a, b) => b.n - a.n || b.sum - a.sum).slice(0, 3);
    return `<section class="cp-card motm"><h4 class="cp-card__title">Man of the Match</h4>
      <p class="sbc__sub">Top scorer on the winning side · <b>${won}</b> in ${logged} match${logged > 1 ? "es" : ""}</p>
      ${list.length ? `<ol class="motm__list">${list.map((x) => `<li data-player="${esc(x.pid)}" data-name="${esc(x.name)}" role="button" tabindex="0">
          <span class="motm__photo" data-photo="${esc(x.pid)}" aria-hidden="true"><span>${esc(initials(x.name))}</span></span>
          <span class="motm__name"><b>${esc(x.name)}</b><small>${x.weeks.length > 4 ? `${x.weeks.length} games` : `GW${x.weeks.join(", GW")}`} · ${gp(Math.round(x.sum * 100) / 100)} pts in them</small></span>
          <span class="motm__n">${"★".repeat(Math.min(x.n, 5))}<b>×${x.n}</b></span>
        </li>`).join("")}</ol>` : `<p class="dim">No wins yet, so no Man of the Match awards.</p>`}
    </section>`;
  }

  // ---------- PLAYER STATS DATABASE (players.html) ----------
  // Every player with Premier League minutes: season totals from Sleeper's weekly stats (fantasy points
  // scored with this league's settings). Per game (default) divides by games played. Click a header to sort.
  const PDB_COLS = [
    // key, label, title, groups, decimals
    ["g", "G", "Goals", "att", 0], ["at", "A", "Assists", "att", 0], ["xg", "xG", "Expected goals", "att", 2], ["xa", "xA", "Expected assists", "att", 2],
    ["sat", "SH", "Shots", "att", 0], ["sot", "SOT", "Shots on target", "att", 0], ["xgot", "xGOT", "Expected goals on target", "att", 2],
    ["kp", "KP", "Key passes", "att", 0], ["p_att", "PASS", "Passes attempted", "att", 0], ["dis", "DIS", "Times dispossessed", "att", 0],
    ["tk", "TK", "Tackles", "def", 0], ["tkw", "TKW", "Tackles won", "def", 0], ["int", "INT", "Interceptions", "def", 0], ["clr", "CLR", "Clearances", "def", 0],
    ["bs", "BS", "Blocked shots", "def", 0], ["aer", "AER", "Aerial duels won", "def", 0],
    ["cs", "CS", "Clean sheets", "def gk", 0], ["ga", "GA", "Goals conceded", "def gk", 0], ["xgc", "xGC", "Expected goals conceded", "def gk", 2],
    ["sv", "SV", "Saves", "gk", 0], ["pks", "PKS", "Penalties saved", "gk", 0],
    ["yc", "YC", "Yellow cards", "", 0], ["rc", "RC", "Red cards", "", 0], ["og", "OG", "Own goals", "", 0],
  ];
  const pdb = { group: "all", mode: "avg", sort: "fpts", dir: -1, q: "", pos: "", multi: true, club: "", owner: "", minGp: 1, limit: 100, built: false };
  function pdbRows() {
    const owner = {};
    state.teams.forEach((t) => t.players.forEach((pid) => (owner[pid] = t)));
    return Object.entries(state.playerTotals || {})
      .filter(([pid, x]) => state.players[pid] && state.players[pid].p !== "DEF" && (x.min || 0) > 0   // DEF = team defences, not players
        && (!pdb.epl || pdb.epl.has(state.players[pid].c)))                                          // only players still at a Premier League club
      .map(([pid, x]) => ({ pid, p: state.players[pid], x, gp: x.gp || 0, owner: owner[pid] || null }));
  }
  async function initPlayerDb() {
    if (!$("#playerDb") || pdb.built || !state.playerTotals) return;
    pdb.built = true;
    // rest-of-season values from scripts/build-model.mjs (rebuilt nightly)
    try { state.model = await fetch("data/model.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)); } catch (_) { state.model = null; }
    // this season's 20 Premier League clubs, from Sleeper's fixture list: players who've left the league
    // (e.g. sold abroad mid-season) drop out of the database
    try {
      const games = await fetch(`https://api.sleeper.app/schedule/${SPORT}/regular/${state.league.season}`).then((r) => (r.ok ? r.json() : []));
      const clubs = new Set(games.flatMap((g) => [g.home && g.home.abbr, g.away && g.away.abbr]).filter(Boolean));
      if (clubs.size >= 18) pdb.epl = clubs;
    } catch (_) {}
    const rows = pdbRows();
    const clubs = [...new Set(rows.map((r) => r.p.c).filter(Boolean))].sort((a, b) => (CLUB_NAME[a] || a).localeCompare(CLUB_NAME[b] || b));
    $("#pdbClub").insertAdjacentHTML("beforeend", clubs.map((c) => `<option value="${esc(c)}">${esc(CLUB_NAME[c] || c)}</option>`).join(""));
    $("#pdbOwner").insertAdjacentHTML("beforeend", state.teams.map((t) => `<option value="${t.rosterId}">${esc(t.name)}</option>`).join(""));
    const re = () => { pdb.limit = 100; renderPlayerDb(); };
    $("#pdbSearch").addEventListener("input", (e) => { pdb.q = e.target.value.trim().toLowerCase(); re(); });
    $("#pdbPos").addEventListener("change", (e) => { pdb.pos = e.target.value; re(); });
    $("#pdbMulti").addEventListener("change", (e) => { pdb.multi = e.target.checked; re(); });
    $("#pdbClub").addEventListener("change", (e) => { pdb.club = e.target.value; re(); });
    $("#pdbOwner").addEventListener("change", (e) => { pdb.owner = e.target.value; re(); });
    $("#pdbGp").addEventListener("change", (e) => { pdb.minGp = +e.target.value; re(); });
    $("#pdbMore").addEventListener("click", () => { pdb.limit += 100; renderPlayerDb(); });
    // column guide: every abbreviation, grouped, folded away until asked for
    const grp = (g) => PDB_COLS.filter(([, , , gs]) => gs.split(" ")[0] === g).map(([, l, t]) => [l, t]);
    const sections = [
      ["Basics", [["GP", "Games played"], ["GS", "Games started"], ["MIN", "Minutes (MIN/G per game)"],
        ["PTS", "Fantasy points, this league's scoring"], ["GH PTS", "Ghost points: fantasy points without goals, assists, clean sheets, own goals and cards (yellow or red)"]]],
      ["Attack", grp("att")], ["Defence", grp("def")], ["Goalkeeping", grp("gk")], ["Discipline", grp("")],
      ["Outlook", [["EXP/GW", "Expected points per gameweek: how good he is when he plays × how often he plays"], ["ROS", "Expected points for the rest of the season, after injuries and fixtures"],
        ["FLOOR / CEIL", "A bad week and a great week for him (10th and 90th percentile scores)"], ["LAST SZN", "Points per game last season"], ["NEXT 5", "Next five opponents; green = easier, red = harder"]]],
    ];
    $(".pdb-guide__body").innerHTML = sections.map(([h, rows]) => `<section><h3>${h}</h3><dl>${rows.map(([l, t]) => `<div><dt>${esc(l)}</dt><dd>${esc(t)}</dd></div>`).join("")}</dl></section>`).join("")
      + `<p>Per game divides each total by games played; per 90 divides by minutes played over 90. Tap any header to sort; tap again to flip the order.</p>`;
    document.addEventListener("click", (e) => {
      const g = e.target.closest("#pdbGroup [data-group]"), m = e.target.closest("#pdbMode [data-mode]"), s = e.target.closest("#playerDb [data-sort]");
      if (g) { pdb.group = g.dataset.group; $$("#pdbGroup .chip").forEach((c) => { const on = c === g; c.classList.toggle("is-active", on); c.setAttribute("aria-pressed", String(on)); }); renderPlayerDb(); }
      if (m) { pdb.mode = m.dataset.mode; $$("#pdbMode .chip").forEach((c) => { const on = c === m; c.classList.toggle("is-active", on); c.setAttribute("aria-pressed", String(on)); }); renderPlayerDb(); }
      if (s) { const k = s.dataset.sort; pdb.dir = pdb.sort === k ? -pdb.dir : (k === "name" ? 1 : -1); pdb.sort = k; renderPlayerDb(); }
    });
    renderPlayerDb();
  }
  // position badge, primary position first; a player listed at two positions shows both (M/F)
  const posBadge = (pl) => { const ps = (pl.ps || []).filter((q) => ["GK", "D", "M", "F"].includes(q));
    return ps.length > 1 ? `<span class="posb posb--multi posb--${esc(ps.join(""))}" title="Can play ${esc(ps.join(" or "))}">${esc(ps.join("/"))}</span>` : `<span class="posb ${esc(pl.p)}">${esc(pl.p || "–")}</span>`; };
  // injury badge: out (with expected return gameweek) or a doubt (chance of playing)
  const injBadge = (m) => (!m ? "" : m.back ? `<span class="pdb-inj" title="${esc(m.note || "Injured")}">${m.back === 99 ? "OUT" : `GW${m.back}`}</span>`
    : m.chance != null ? `<span class="pdb-inj pdb-inj--doubt" title="${esc(m.note || "")}">${Math.round(m.chance * 100)}%</span>` : "");
  // an upcoming opponent, linking to what that club gives up to the player's position (opponents.html)
  const oppHref = (abbr, pos) => `opponents.html#${encodeURIComponent(abbr)}${["GK", "D", "M", "F"].includes(pos) ? `-${pos}` : ""}`;
  function outlookCells(m, pos) {
    if (!m) return `<td>–</td><td>–</td><td>–</td><td>–</td><td>–</td><td class="pdb-c-fx">–</td>`;
    const fx = m.next5.map(([gw, opp, home, d]) => `<a class="fx fx--${d}" href="${oppHref(opp, pos)}" title="GW${gw}: ${home ? "vs" : "at"} ${esc(CLUB_NAME[opp] || opp)} (difficulty ${d}). Tap for what they give up">${esc(opp)}${home ? "" : "<i>a</i>"}</a>`).join("");
    return `<td>${num(m.rate * m.share, 2)}</td><td><b>${num(m.ros, 0)}</b></td><td>${num(m.floor, 1)}</td><td>${num(m.ceil, 1)}</td><td>${m.prev != null ? num(m.prev, 2) : "–"}</td><td class="pdb-c-fx">${fx || "–"}</td>`;
  }
  function renderPlayerDb() {
    const box = $("#playerDb");
    if (!box || !state.playerTotals) return;
    const avg = pdb.mode === "avg", p90 = pdb.mode === "p90", rate = avg || p90;
    const suf = avg ? "/G" : p90 ? "/90" : "";
    const outlook = pdb.group === "out";
    const cols = outlook ? [] : PDB_COLS.filter(([, , , g]) => pdb.group === "all" || g.split(" ").includes(pdb.group));
    const M = (r) => (state.model && state.model.players[r.pid]) || null;
    const val = (r, k) => {
      if (k === "name") return r.p.n;
      if (k === "exp") { const m = M(r); return m ? m.rate * m.share : -1; }
      if (["ros", "floor", "ceil", "prev"].includes(k)) { const m = M(r); return m && m[k] != null ? m[k] : -1; }
      if (k === "fdr") { const m = M(r); return m && m.next5.length ? -m.next5.reduce((s, f) => s + f[3], 0) / m.next5.length : -9; }
      if (k === "gp") return r.gp;
      if (k === "gs") return r.x.gs || 0;
      const v = r.x[k] || 0;
      if (k === "min") return avg ? (r.gp ? v / r.gp : 0) : v;   // minutes: per game, or season total (per 90 of minutes is just 90)
      if (avg) return r.gp ? v / r.gp : 0;
      if (p90) return r.x.min ? (v / r.x.min) * 90 : 0;
      return v;
    };
    let rows = pdbRows().filter((r) =>
      (!pdb.q || r.p.n.toLowerCase().includes(pdb.q)) &&
      // a position filter takes players listed there first, plus (if ticked) those who can also play there
      (!pdb.pos || (pdb.multi ? playsIn(r.p, [{ GK: "GK", DEF: "D", MID: "M", FWD: "F" }[pdb.pos]]) : r.p.p === { GK: "GK", DEF: "D", MID: "M", FWD: "F" }[pdb.pos])) &&
      (!pdb.club || r.p.c === pdb.club) &&
      (!pdb.owner || (pdb.owner === "fa" ? !r.owner : r.owner && String(r.owner.rosterId) === pdb.owner)) &&
      r.gp >= pdb.minGp &&
      (!p90 || (r.x.min || 0) >= 90));   // per 90 only counts players with at least 90 minutes (tiny samples blow up per-90 numbers)
    rows.sort((a, b) => (pdb.sort === "name" ? a.p.n.localeCompare(b.p.n) * pdb.dir : (val(a, pdb.sort) - val(b, pdb.sort)) * pdb.dir || b.x.fpts - a.x.fpts));
    $("#pdbCount").textContent = `${rows.length} player${rows.length === 1 ? "" : "s"} · ${avg ? "per game" : p90 ? "per 90 minutes" : "season totals"}`;
    const shown = rows.slice(0, pdb.limit);
    $("#pdbMore").hidden = rows.length <= pdb.limit;
    const th = (k, label, title, cls = "") => `<th scope="col" class="${cls}${pdb.sort === k ? " is-sorted" : ""}" aria-sort="${pdb.sort === k ? (pdb.dir < 0 ? "descending" : "ascending") : "none"}"><button type="button" data-sort="${k}" title="${esc(title)}">${label}${pdb.sort === k ? (pdb.dir < 0 ? " ▾" : " ▴") : ""}</button></th>`;
    const fmt = (v, dp) => (v === 0 ? `<span class="pdb-zero">·</span>` : rate ? num(v, dp || 2) : num(v, dp));
    box.innerHTML = `<table class="pdb">
      <thead><tr><th scope="col" class="pdb-c-rk" title="Rank in this list, as sorted and filtered">RK</th>${th("name", "Player", "Player", "pdb-c-name")}<th scope="col" class="pdb-c-own"><span class="pdb-full">Fantasy club</span><span class="pdb-last">Club</span></th>${th("gp", "GP", "Games played")}${th("gs", "GS", "Games started")}${th("min", avg ? "MIN/G" : "MIN", "Minutes")}${th("fpts", "PTS" + suf, "Fantasy points (this league's scoring)", "pdb-c-pts")}${th("ghost", "GH PTS" + suf, "Ghost points: fantasy points without goals, assists, clean sheets, own goals and cards (yellow or red)", "pdb-c-ghost")}
        ${cols.map(([k, l, t]) => th(k, l, t)).join("")}${outlook ? th("exp", "EXP/GW", "Expected points per gameweek") + th("ros", "ROS", "Expected points, rest of season") + th("floor", "FLOOR", "A bad week (10th percentile)") + th("ceil", "CEIL", "A great week (90th percentile)") + th("prev", "LAST SZN", "Points per game last season") + th("fdr", "NEXT 5", "Next five opponents (sort: easiest first)", "pdb-c-fx") : ""}</tr></thead>
      <tbody>${shown.map((r, i) => `<tr>
        <td class="pdb-c-rk">${i + 1}</td>
        <th scope="row" class="pdb-c-name"><span class="pdb-player" data-player="${esc(r.pid)}" data-name="${esc(r.p.n)}" role="button" tabindex="0">
          <span class="pdb-photo" data-photo="${esc(r.pid)}" aria-hidden="true"><span>${esc(initials(r.p.n))}</span></span>
          <span><b><span class="pdb-full">${esc(r.p.n)}</span><span class="pdb-last">${esc(surname(r.pid, r.p.n))}</span>${injBadge(M(r))}</b><small>${posBadge(r.p)}${clubLogo(r.p.t)}${esc(r.p.c || "")}</small></span></span></th>
        <td class="pdb-c-own">${r.owner ? `${crest(r.owner)}<span class="pdb-own-name">${club(r.owner)}</span>` : `<span class="fa-tag"><span class="pdb-full">Free agent</span><span class="pdb-last">FA</span></span>`}</td>
        <td>${r.gp}</td><td>${r.x.gs || 0}</td><td>${Math.round(val(r, "min"))}</td>
        <td class="pdb-c-pts">${num(val(r, "fpts"), avg ? 2 : 2)}</td>
        <td class="pdb-c-ghost">${num(val(r, "ghost"), 2)}</td>
        ${cols.map(([k, , , , dp]) => `<td>${fmt(val(r, k), dp)}</td>`).join("")}
        ${outlook ? outlookCells(M(r), r.p.p) : ""}
      </tr>`).join("")}</tbody></table>`;
    loadPhotos(shown.map((r) => r.pid), box);
  }

  // ---------- POINTS ALLOWED (opponents.html) ----------
  // For every Premier League club: the fantasy points it has given up to opposing goalkeepers, defenders,
  // midfielders and forwards. Only players who played 70+ minutes count, each under his primary position only
  // (Saka counts as a midfielder, never as a forward). A player's club is his current one.
  const OPP_POS = [["GK", "Goalkeepers", "GK"], ["D", "Defenders", "DEF"], ["M", "Midfielders", "MID"], ["F", "Forwards", "FWD"]];
  const opp = { data: null, club: null, sort: null, metric: "pts", span: "season", cache: {} };
  // ghost points: everything but goals, assists, clean sheets, own goals and cards (yellow or red) (as on Player stats)
  const ghostPts = (line) => { const sc = state.league.scoring_settings || {}; let p = 0; for (const [k, v] of Object.entries(line || {})) if (k.startsWith("pos_") && sc[k] !== undefined && typeof v === "number" && !/_(g|at|cs|cs90|og|yc|yc2|rc)$/.test(k)) p += v * sc[k]; return Math.round(p * 100) / 100; };
  async function initOpponents() {
    const root = $("#oppRoot");
    if (!root || opp.ready || !Object.keys(state.players || {}).length) return;
    opp.ready = true;
    let games = [], weeks = [];
    try {
      [games, weeks] = await Promise.all([fetch(`https://api.sleeper.app/schedule/${SPORT}/regular/${state.league.season}`).then((r) => (r.ok ? r.json() : [])), loadWeeklyStats()]);
    } catch (_) {}
    if (!games.length || !weeks.length) { root.innerHTML = `<p class="pending-note">Couldn't load the match data. Try refreshing.</p>`; return; }
    const clubs = {};   // Sleeper team id -> { id, abbr, name }
    for (const g of games) for (const side of [g.home, g.away]) if (side && side.team) clubs[side.team] = { id: side.team, abbr: side.abbr, name: side.name };
    const oppOf = {};   // week|team -> opponent team
    for (const g of games) if (g.home && g.away && g.status === "complete") { oppOf[`${g.week}|${g.home.team}`] = g.away.team; oppOf[`${g.week}|${g.away.team}`] = g.home.team; }
    const rows = [];    // one per player-game: { opp, pos, pts, pid, week }
    for (const { week, stats } of weeks) for (const [pid, l] of Object.entries(stats || {})) {
      const p = state.players[pid];
      if (!p || !l || (l.min || 0) < 70 || !["GK", "D", "M", "F"].includes(p.p)) continue;
      const o = oppOf[`${week}|${p.t}`];
      if (o) rows.push({ opp: o, pos: p.p, pts: scorePts(l), ghost: ghostPts(l), pid, week });
    }
    const next = {};    // the next fixture for every club
    for (const g of games.filter((x) => x.status !== "complete").sort((a, b) => a.week - b.week || String(a.date).localeCompare(String(b.date)))) {
      if (g.home && !next[g.home.team]) next[g.home.team] = { week: g.week, opp: g.away.team, home: true };
      if (g.away && !next[g.away.team]) next[g.away.team] = { week: g.week, opp: g.home.team, home: false };
    }
    // each club's last four completed matches (form view)
    const played = {};
    for (const g of games) if (g.status === "complete" && g.home && g.away) for (const t of [g.home.team, g.away.team]) (played[t] ||= []).push(g.week);
    opp.recent = Object.fromEntries(Object.entries(played).map(([t, ws]) => [t, new Set([...ws].sort((a, b) => b - a).slice(0, 4))]));
    opp.rows = rows; opp.clubs = clubs; opp.next = next;
    opp.data = oppSummary();
    const list = opp.data.list;
    const fromHash = () => {
      const [abbr, pos] = decodeURIComponent(location.hash.slice(1)).toUpperCase().split("-");
      const c = list.find((x) => x.abbr === abbr);
      return { club: (c || [...list].sort((a, b) => a.name.localeCompare(b.name))[0]).id, pos: c && ["GK", "D", "M", "F"].includes(pos) ? pos : null };
    };
    ({ club: opp.club, pos: opp.focus } = fromHash());
    window.addEventListener("hashchange", () => { ({ club: opp.club, pos: opp.focus } = fromHash()); renderOpponents(); });
    root.addEventListener("click", (e) => {
      const c = e.target.closest("[data-oppclub]");
      if (c) { opp.club = c.dataset.oppclub; opp.focus = null; history.replaceState(null, "", `#${opp.data.clubs[opp.club].abbr}`); renderOpponents(); if (c.closest(".opp-heat")) $("#oppPanel").scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" }); return; }
      const m = e.target.closest("[data-oppmetric]");
      if (m) { opp.metric = m.dataset.oppmetric; opp.data = oppSummary(); renderOpponents(); return; }
      const sp = e.target.closest("[data-oppspan]");
      if (sp) { opp.span = sp.dataset.oppspan; opp.data = oppSummary(); renderOpponents(); return; }
      const s = e.target.closest("[data-oppsort]");
      if (s) { opp.sort = opp.sort === s.dataset.oppsort ? null : s.dataset.oppsort; renderOpponents(); }
    });
    renderOpponents();
  }
  // per club and position: average points (or ghost points) given up, the 3 best games against them, and ranks
  function oppSummary() {
    const f = opp.metric, key = `${f}|${opp.span}`;
    if (opp.cache[key]) return opp.cache[key];
    // last 4: only each opponent's four most recent matches
    const rows = opp.span === "last4" ? opp.rows.filter((r) => opp.recent[r.opp] && opp.recent[r.opp].has(r.week)) : opp.rows, agg = {};
    for (const r of rows) { const a = ((agg[r.opp] ||= {})[r.pos] ||= { sum: 0, n: 0, games: new Set(), top: [] }); a.sum += r[f]; a.n++; a.games.add(r.week); a.top.push(r); }
    const league = Object.fromEntries(OPP_POS.map(([k]) => { const rs = rows.filter((r) => r.pos === k); return [k, rs.length ? rs.reduce((t, r) => t + r[f], 0) / rs.length : 0]; }));
    const list = Object.values(opp.clubs).filter((c) => agg[c.id]).map((c) => ({ ...c, pos: Object.fromEntries(OPP_POS.map(([k]) => { const a = agg[c.id][k]; return [k, a ? { avg: a.sum / a.n, n: a.n, games: a.games.size, top: [...a.top].sort((x, y) => y[f] - x[f]).slice(0, 3) } : null]; })) }));
    // rank per position: 1 = gives up the most
    for (const [k] of OPP_POS) [...list].filter((c) => c.pos[k]).sort((a, b) => b.pos[k].avg - a.pos[k].avg).forEach((c, i) => (c.pos[k].rank = i + 1));
    return (opp.cache[key] = { list, league, clubs: opp.clubs, next: opp.next, n: list.length, metric: f, span: opp.span });
  }
  function renderOpponents() {
    const root = $("#oppRoot"), d = opp.data;
    if (!root || !d) return;
    const logo = (id, size = 28) => `<img class="opp-logo" src="https://sleepercdn.com/images/team_logos/clubsoccer/${esc(id)}.png" alt="" width="${size}" height="${size}" loading="lazy" onerror="this.style.visibility='hidden'">`;
    const c = d.list.find((x) => x.id === opp.club) || d.list[0];
    const sorted = [...d.list].sort((a, b) => a.name.localeCompare(b.name));
    const ghost = d.metric === "ghost", unit = ghost ? "ghost pts" : "pts";
    const metricSw = `<div class="opp-bar"><div class="filters" role="group" aria-label="Which points">
        <button type="button" class="chip${ghost ? "" : " is-active"}" data-oppmetric="pts" aria-pressed="${!ghost}">Fantasy points</button>
        <button type="button" class="chip${ghost ? " is-active" : ""}" data-oppmetric="ghost" aria-pressed="${ghost}">Ghost points</button></div>
        <div class="filters" role="group" aria-label="Which matches">
        <button type="button" class="chip${d.span === "last4" ? "" : " is-active"}" data-oppspan="season" aria-pressed="${d.span !== "last4"}">Season</button>
        <button type="button" class="chip${d.span === "last4" ? " is-active" : ""}" data-oppspan="last4" aria-pressed="${d.span === "last4"}">Last 4 matches</button></div>
        <p class="chart-note">${ghost ? "Ghost points (no goals, assists, clean sheets, own goals or cards)" : "Fantasy points"} per player-game · 70+ minutes · primary position only${d.span === "last4" ? " · each club's last 4 matches" : ""}</p></div>`;
    const picker = `<div class="opp-pick" role="radiogroup" aria-label="Premier League club">${sorted.map((x) => `<button type="button" role="radio" aria-checked="${x.id === c.id}" class="opp-pick__club${x.id === c.id ? " is-on" : ""}" data-oppclub="${esc(x.id)}" title="${esc(x.name)}">${logo(x.id, 30)}<span>${esc(x.abbr)}</span></button>`).join("")}</div>`;
    const nx = d.next[c.id];
    const tone = (rank) => (rank <= Math.ceil(d.n / 4) ? "is-soft" : rank > d.n - Math.ceil(d.n / 4) ? "is-tough" : "");
    const verdict = (rank) => (rank <= Math.ceil(d.n / 4) ? "Generous" : rank > d.n - Math.ceil(d.n / 4) ? "Stingy" : "Middling");
    const card = ([k, label]) => {
      const x = c.pos[k];
      if (!x) return `<div class="opp-card"><p class="opp-card__pos">${label}</p><p class="dim">No ${label.toLowerCase()} have played 70+ minutes against them yet.</p></div>`;
      const vals = d.list.filter((y) => y.pos[k]).map((y) => ({ y, v: y.pos[k].avg }));
      const hi = vals.reduce((a, b) => (b.v > a.v ? b : a)), lo = vals.reduce((a, b) => (b.v < a.v ? b : a));
      const diff = x.avg - d.league[k];
      // a strip from the stingiest club to the most generous, with this club and the league average marked
      const pct = (v) => (hi.v === lo.v ? 50 : ((v - lo.v) / (hi.v - lo.v)) * 100);
      return `<div class="opp-card ${tone(x.rank)}${opp.focus === k ? " is-focus" : ""}" id="opp-${k}">
        <p class="opp-card__pos">${label}<span class="opp-card__tag">${verdict(x.rank)}</span></p>
        <p class="opp-card__big">${num(x.avg, 2)}<small>${unit} per player-game</small></p>
        <p class="opp-card__vs ${diff >= 0 ? "up" : "down"}">${diff >= 0 ? "+" : "−"}${num(Math.abs(diff), 2)} vs league average (${num(d.league[k], 2)}) · <b>${ordinal(x.rank)}</b> most of ${d.n}</p>
        <div class="opp-strip" role="img" aria-label="Range across clubs: ${num(lo.v, 2)} to ${num(hi.v, 2)}">
          <span class="opp-strip__track"></span>
          <span class="opp-strip__avg" style="left:${pct(d.league[k])}%" title="League average ${num(d.league[k], 2)}"></span>
          <span class="opp-strip__me" style="left:${pct(x.avg)}%"></span>
        </div>
        <p class="opp-card__range"><span>Low · ${esc(lo.y.abbr)} ${num(lo.v, 2)}</span><span>High · ${esc(hi.y.abbr)} ${num(hi.v, 2)}</span></p>
        <p class="opp-card__n">${x.n} player-game${x.n === 1 ? "" : "s"} over ${x.games} match${x.games === 1 ? "" : "es"}</p>
        ${x.top.length ? `<ol class="opp-top">${x.top.map((r) => { const pl = state.players[r.pid] || { n: r.pid }; return `<li data-player="${esc(r.pid)}" data-name="${esc(pl.n)}" role="button" tabindex="0"><span class="pdb-photo" data-photo="${esc(r.pid)}"><span>${esc(initials(pl.n))}</span></span><span class="opp-top__name">${esc(surname(r.pid, pl.n))}<small>GW${r.week}</small></span><b>${gp(r[d.metric])}</b></li>`; }).join("")}</ol>` : ""}
      </div>`;
    };
    const panel = `<section class="opp-panel" id="oppPanel" aria-live="polite">
        <div class="opp-panel__head">${logo(c.id, 56)}<h2>${esc(c.name)}</h2></div>
        ${nx && d.clubs[nx.opp] ? `<a class="opp-next" href="#${esc(d.clubs[nx.opp].abbr)}">${logo(nx.opp, 34)}<span><span class="opp-next__k">Next up · GW${nx.week} · ${nx.home ? "home" : "away"}</span><b>${esc(d.clubs[nx.opp].name)}</b></span><span class="opp-next__go">Their numbers →</span></a>` : ""}
        <div class="opp-cards">${OPP_POS.map(card).join("")}</div>
      </section>`;
    // every club at a glance: green = gives up a lot (good to start against), red = gives up little
    const cols = OPP_POS;
    const heatRows = [...d.list].sort((a, b) => (opp.sort ? (b.pos[opp.sort] ? b.pos[opp.sort].avg : -1) - (a.pos[opp.sort] ? a.pos[opp.sort].avg : -1) : a.name.localeCompare(b.name)));
    const heat = `<section class="opp-heat-wrap" aria-labelledby="oppHeatTitle">
        <h2 class="subhead" id="oppHeatTitle">Every club</h2>
        <p class="chart-note">${ghost ? "Ghost points" : "Points"} per player-game given up, by position. Green = among the most generous (good to start your players against), red = among the stingiest. Tap a column to sort, a club to open it.</p>
        <div class="table-scroll"><table class="opp-heat">
          <thead><tr><th scope="col">Club</th>${cols.map(([k, , short]) => `<th scope="col"><button type="button" data-oppsort="${k}" aria-pressed="${opp.sort === k}">${short}${opp.sort === k ? " ▾" : ""}</button></th>`).join("")}</tr></thead>
          <tbody>${heatRows.map((x) => `<tr class="${x.id === c.id ? "is-on" : ""}"><th scope="row"><button type="button" data-oppclub="${esc(x.id)}">${logo(x.id, 22)}<span>${esc(x.name)}</span></button></th>
            ${cols.map(([k]) => { const v = x.pos[k]; return v ? `<td class="${tone(v.rank)}" title="${ordinal(v.rank)} most of ${d.n} · ${v.n} player-games">${num(v.avg, 2)}</td>` : `<td class="dim">–</td>`; }).join("")}</tr>`).join("")}
            <tr class="opp-heat__avg"><th scope="row">League average</th>${cols.map(([k]) => `<td>${num(d.league[k], 2)}</td>`).join("")}</tr></tbody>
        </table></div>
      </section>`;
    root.innerHTML = metricSw + picker + panel + heat;
    loadPhotos($$("[data-photo]", root).map((e) => e.dataset.photo), root);
    // arriving from a player's fixture: bring that position's card into view
    if (opp.focus && $(`#opp-${opp.focus}`)) { const el = $(`#opp-${opp.focus}`); requestAnimationFrame(() => el.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "center", inline: "start" })); opp.focus = null; }
  }

  // ---------- TRADE CALCULATOR (trade.html) ----------
  // Judges teams, not players: for every remaining gameweek it picks each club's best legal XI
  // (1 GK, 3+ D, 3+ M, 1+ F and the FM / MD / FMD flex spots, from data/model.json's expected
  // points for that week) and adds them up, before and after. A club that ends up short of
  // players fills the gap with the best free agent; one with too many drops its least useful man.
  const tc = { a: null, b: null, ga: new Set(), gb: new Set(), past: null };
  // a club's roster for the calculator: today's, or, when checking a past trade, put back to just before it
  function tcRoster(k) {
    const t = state.byRoster[tc[k]];
    if (!t) return [];
    if (!tc.past) return t.players;
    const id = t.rosterId, got = Object.entries(tc.past.adds || {}).filter(([, r]) => r === id).map(([p]) => p);
    const sent = Object.entries(tc.past.drops || {}).filter(([, r]) => r === id).map(([p]) => p);
    return [...new Set(t.players.filter((p) => !got.includes(p)).concat(sent))];
  }
  const tradeTxns = () => (state.txns || []).filter((x) => x.type === "trade" && x.status === "complete" && x.roster_ids.length === 2);
  const TC_FORMS = [];
  for (let d = 3; d <= 5; d++) for (let m = 3; m <= 6; m++) for (let f = 1; f <= 3; f++) {
    const ed = d - 3, ef = f - 1;
    if (d + m + f === 10 && ed <= 2 && ef <= 2 && ed + ef <= 3) TC_FORMS.push({ DEF: d, MID: m, FWD: f });
  }
  const TC_PS = { D: "DEF", M: "MID", F: "FWD", GK: "GK" };
  const tcM = (pid) => (state.model && state.model.players[pid]) || null;
  // best XI for one gameweek: tries every legal shape, fills it greedily from the best players down
  function tcBestXI(pids, wk) {
    const pool = pids.map((pid) => ({ pid, m: tcM(pid) })).filter((x) => x.m)
      .map((x) => ({ pid: x.pid, v: x.m.w[wk] || 0, ps: x.m.ps.map((q) => TC_PS[q]).filter(Boolean) }))
      .sort((a, b) => b.v - a.v);
    let best = { total: 0, lines: { GK: 0, DEF: 0, MID: 0, FWD: 0 }, xi: [] };
    for (const form of TC_FORMS) {
      const room = { GK: 1, ...form }, lines = { GK: 0, DEF: 0, MID: 0, FWD: 0 }, xi = [];
      let total = 0;
      for (const p of pool) {
        const slot = p.ps.filter((q) => room[q] > 0).sort((a, b) => room[b] - room[a])[0];
        if (!slot) continue;
        room[slot]--; lines[slot] += p.v; total += p.v; xi.push(p.pid);
      }
      if (total > best.total) best = { total, lines, xi };
    }
    return best;
  }
  function tcValue(pids) {
    const weeks = state.model ? state.model.players[Object.keys(state.model.players)[0]].w.length : 0;
    const lines = { GK: 0, DEF: 0, MID: 0, FWD: 0 };
    let total = 0;
    for (let w = 0; w < weeks; w++) { const b = tcBestXI(pids, w); total += b.total; for (const k in lines) lines[k] += b.lines[k]; }
    return { total, per: weeks ? total / weeks : 0, weeks, lines: Object.fromEntries(Object.entries(lines).map(([k, v]) => [k, weeks ? v / weeks : 0])) };
  }
  // keep the roster size: drop the least useful players, or sign the most useful free agents
  function tcBalance(pids, size, keep) {
    let cur = [...pids];
    const dropped = [], added = [];
    while (cur.length > size) {
      let best = null;
      for (const pid of cur) {
        if (keep.has(pid)) continue;
        const v = tcValue(cur.filter((x) => x !== pid)).total;
        if (!best || v > best.v) best = { pid, v };
      }
      if (!best) break;
      cur = cur.filter((x) => x !== best.pid); dropped.push(best.pid);
    }
    if (cur.length < size) {
      const owned = new Set(state.teams.flatMap((t) => t.players));
      const fa = Object.entries(state.model.players).filter(([pid]) => !owned.has(pid));
      const pool = [];
      for (const pos of ["GK", "DEF", "MID", "FWD"]) pool.push(...fa.filter(([, m]) => m.pos === pos).sort((a, b) => b[1].ros - a[1].ros).slice(0, 5).map(([pid]) => pid));
      while (cur.length < size) {
        let best = null;
        for (const pid of pool) {
          if (cur.includes(pid)) continue;
          const v = tcValue([...cur, pid]).total;
          if (!best || v > best.v) best = { pid, v };
        }
        if (!best) break;
        cur.push(best.pid); added.push(best.pid);
      }
    }
    return { pids: cur, dropped, added };
  }
  // the free agents a club could sign instead of playing a weak backup: the best two at each position.
  // They're in the pool both before and after, so a club's "next best option" is whichever is better,
  // its own backup or the waiver wire.
  function tcFreeAgents(exclude) {
    const owned = new Set(state.teams.flatMap((t) => t.players));
    const fa = Object.entries(state.model.players).filter(([pid]) => !owned.has(pid) && !exclude.has(pid));
    return ["GK", "DEF", "MID", "FWD"].flatMap((pos) => fa.filter(([, m]) => m.pos === pos).sort((a, b) => b[1].ros - a[1].ros).slice(0, 2).map(([pid]) => pid));
  }
  function tcSide(team, give, get, roster) {
    const fa = tcFreeAgents(new Set([...give, ...get]));
    const before = tcValue([...roster, ...fa]);
    const raw = roster.filter((p) => !give.has(p)).concat([...get]);
    const bal = tcBalance(raw, roster.length, new Set(get));
    const after = tcValue([...bal.pids, ...fa]);
    return { team, before, after, bal, delta: after.per - before.per, deltaTot: after.total - before.total };
  }

  async function initTrade() {
    const root = $("#tradeRoot");
    if (!root || tc.ready || !Object.keys(state.players || {}).length) return;
    tc.ready = true;
    try { state.model = state.model || (await fetch("data/model.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null))); } catch (_) {}
    if (!state.model) { root.innerHTML = `<p class="pending-note">Player values aren't available right now. Try again later.</p>`; return; }
    // a shared link carries the trade: #a=1&b=3&ga=pid,pid&gb=pid
    const h = new URLSearchParams(location.hash.slice(1));
    tc.a = state.byRoster[+h.get("a")] ? +h.get("a") : null;
    tc.b = state.byRoster[+h.get("b")] ? +h.get("b") : null;
    tc.ga = new Set((h.get("ga") || "").split(",").filter(Boolean));
    tc.gb = new Set((h.get("gb") || "").split(",").filter(Boolean));
    if (h.get("tx")) tc.past = tradeTxns().find((x) => x.transaction_id === h.get("tx")) || null;
    root.addEventListener("change", (e) => {
      const sel = e.target.closest("[data-tcteam]");
      if (sel) { const k = sel.dataset.tcteam; tc[k] = +sel.value || null; tc["g" + k].clear(); tc.past = null; renderTrade(); return; }
      const cb = e.target.closest("[data-tcgive]");
      if (cb) { const set = tc["g" + cb.dataset.tcgive]; cb.checked ? set.add(cb.value) : set.delete(cb.value); renderTrade(); }
    });
    root.addEventListener("click", (e) => {
      const pick = e.target.closest("[data-tcpick]");
      if (pick && !pick.disabled) { const k = pick.dataset.tcpick, id = +pick.dataset.id; if (tc[k] !== id) { tc[k] = id; tc["g" + k].clear(); tc.past = null; renderTrade(); } return; }
      const x = e.target.closest("[data-tcremove]");
      if (x) { tc["g" + x.dataset.side].delete(x.dataset.tcremove); renderTrade(); }
      if (e.target.closest("#tcReset")) { tc.ga.clear(); tc.gb.clear(); tc.past = null; renderTrade(); }
      const pt = e.target.closest("[data-pasttrade]");
      if (pt) {
        const x = tradeTxns().find((y) => y.transaction_id === pt.dataset.pasttrade);
        if (!x) return;
        const [a, b] = x.roster_ids;
        tc.a = a; tc.b = b; tc.past = x;
        tc.ga = new Set(Object.entries(x.drops || {}).filter(([, r]) => r === a).map(([p]) => p));
        tc.gb = new Set(Object.entries(x.drops || {}).filter(([, r]) => r === b).map(([p]) => p));
        renderTrade();
        $("#tradeRoot").scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
      }
      const sh = e.target.closest("#tcShare");
      if (sh) { navigator.clipboard && navigator.clipboard.writeText(location.href).then(() => flash(sh, "Link copied"), () => {}); }
    });
    renderTrade();
  }

  function renderTrade() {
    const root = $("#tradeRoot");
    if (!root) return;
    const T = state.teams;
    const P = (pid) => state.players[pid] || { n: pid, p: "", c: "", t: "" };
    const ros = (pid) => (tcM(pid) ? tcM(pid).ros : 0);
    const tv = (pid) => (tcM(pid) ? tcM(pid).tv || 0 : 0);
    // position badge; a player Sleeper lists at two positions shows both (he can fill either line)
    const posTag = (pid) => { const p = P(pid), m = tcM(pid), ps = m && m.ps.length > 1 ? m.ps : null;
      return ps ? `<span class="posb posb--multi posb--${esc(ps.join(""))}" title="Can play ${esc(ps.join(" or "))}">${esc(ps.join("/"))}</span>` : `<span class="posb ${esc(p.p)}">${esc(p.p || "–")}</span>`; };
    const badge = (pid) => { const m = tcM(pid); return m ? injBadge(m) : ""; };
    // pick a club by tapping its crest (the club already on the other side is greyed out)
    const picker = (k) => `<div class="tc-pick" role="radiogroup" aria-label="${k === "a" ? "Club A" : "Club B"}">${T.map((t) => { const on = tc[k] === t.rosterId, off = tc[k === "a" ? "b" : "a"] === t.rosterId;
      return `<button type="button" role="radio" aria-checked="${on}" class="tc-pick__club${on ? " is-on" : ""}" data-tcpick="${k}" data-id="${t.rosterId}"${off ? " disabled" : ""} title="${esc(t.name)}">${crest(t)}<span>${esc(t.name)}</span></button>`; }).join("")}</div>`;
    const panel = (k) => {
      const t = state.byRoster[tc[k]], give = tc["g" + k];
      const roster = t ? [...tcRoster(k)].sort((a, b) => tv(b) - tv(a) || ros(b) - ros(a)) : [];
      return `<div class="tc-side">
        <p class="tc-side__label">${k === "a" ? "Club A sends" : "Club B sends"}${t ? ` · <b>${esc(t.name)}</b>` : ""}</p>${picker(k)}
        ${t ? `<div class="tc-sends">${give.size ? [...give].map((pid) => `<span class="tc-chip"><span class="pdb-photo" data-photo="${esc(pid)}"><span>${esc(initials(P(pid).n))}</span></span>${esc(surname(pid, P(pid).n))}<button type="button" data-tcremove="${esc(pid)}" data-side="${k}" aria-label="Remove ${esc(P(pid).n)}">×</button></span>`).join("") : `<span class="dim">Tick the players ${esc(t.name)} sends</span>`}</div>
        <ul class="tc-roster">${roster.map((pid) => { const p = P(pid), m = tcM(pid); return `<li><label>
          <input type="checkbox" data-tcgive="${k}" value="${esc(pid)}"${give.has(pid) ? " checked" : ""}>
          ${posTag(pid)}
          <span class="pdb-photo" data-photo="${esc(pid)}"><span>${esc(initials(p.n))}</span></span>
          <span class="tc-name">${esc(p.n)}${badge(pid)}<small>${clubLogo(p.t)}${esc(p.c || "")}</small></span>
          <span class="tc-ros" title="Trade value: how much he'd add to the average club's best XI over the rest of the season">${m ? num(m.tv || 0, 0) : "–"}<small>VALUE</small></span></label></li>`; }).join("")}</ul>` : ""}
      </div>`;
    };
    let result = "";
    const A = state.byRoster[tc.a], B = state.byRoster[tc.b];
    if (A && B && (tc.ga.size || tc.gb.size)) {
      const sa = tcSide(A, tc.ga, tc.gb, tcRoster("a")), sb = tcSide(B, tc.gb, tc.ga, tcRoster("b"));
      const verdict = (s) => (s.delta >= 0.4 ? ["win", "Wins"] : s.delta <= -0.4 ? ["loss", "Loses"] : ["even", "About even"]);
      const lineRow = (s) => ["GK", "DEF", "MID", "FWD"].map((k) => { const d = s.after.lines[k] - s.before.lines[k]; return `<li><span>${k}</span><b>${num(s.after.lines[k], 1)}</b><em class="${d > 0.05 ? "up" : d < -0.05 ? "down" : ""}">${d > 0.05 ? "+" : d < -0.05 ? "−" : "±"}${num(Math.abs(d), 1)}</em></li>`; }).join("");
      const moves = (s) => [
        ...s.bal.added.map((pid) => `Fills the open spot with free agent <b>${plink(pid, P(pid).n)}</b> (${num(ros(pid), 0)} ROS).`),
        ...s.bal.dropped.map((pid) => `Has to drop <b>${plink(pid, P(pid).n)}</b> to make room (${num(ros(pid), 0)} ROS).`),
      ];
      const card = (s) => { const [cls, word] = verdict(s); return `<div class="tc-res tc-res--${cls}">
        <p class="tc-res__club">${crest(s.team)}<b>${club(s.team)}</b><span class="tc-res__tag">${word}</span></p>
        <p class="tc-res__big">${s.delta >= 0 ? "+" : "−"}${num(Math.abs(s.delta), 2)}<small>points per gameweek</small></p>
        <p class="tc-res__sub">${num(s.before.per, 1)} → ${num(s.after.per, 1)} a week · ${s.deltaTot >= 0 ? "+" : "−"}${num(Math.abs(s.deltaTot), 0)} over the ${s.after.weeks} gameweeks left</p>
        <ul class="tc-lines">${lineRow(s)}</ul>
        ${moves(s).length ? `<ul class="tc-notes">${moves(s).map((m) => `<li>${m}</li>`).join("")}</ul>` : ""}
      </div>`; };
      const gap = sa.delta - sb.delta;
      const headline = Math.abs(sa.delta) < 0.4 && Math.abs(sb.delta) < 0.4 ? "A fair trade: neither side moves much."
        : sa.delta > 0 && sb.delta > 0 ? "Both clubs get better: a genuine win-win."
        : gap > 0 ? `${A.name} win this trade.` : `${B.name} win this trade.`;
      // the players in the deal, side by side
      const pl = (pid) => { const p = P(pid), m = tcM(pid); if (!m) return ""; return `<li>
        <span class="pdb-player" data-player="${esc(pid)}" data-name="${esc(p.n)}" role="button" tabindex="0"><span class="pdb-photo" data-photo="${esc(pid)}"><span>${esc(initials(p.n))}</span></span>
        <span><b>${esc(p.n)}${injBadge(m)}</b><small>${posTag(pid)}${clubLogo(p.t)}${esc(p.c)}${m.note ? ` · ${esc(m.note)}` : ""}</small></span></span>
        <span class="tc-p__stats"><span><b>${num(m.tv || 0, 0)}</b><small>value</small></span><span><b>${num(m.rate * m.share, 1)}</b><small>exp/GW</small></span><span><b>${num(m.ros, 0)}</b><small>ROS</small></span><span><b>${num(m.floor, 0)}–${num(m.ceil, 0)}</b><small>floor–ceil</small></span><span><b>${m.prev != null ? num(m.prev, 1) : "–"}</b><small>last szn</small></span></span>
        <span class="tc-p__fx">${m.next5.map(([gw, opp, home, d]) => `<a class="fx fx--${d}" href="${oppHref(opp, p.p)}" title="GW${gw}: tap for what they give up">${esc(opp)}${home ? "" : "<i>a</i>"}</a>`).join("")}</span>
      </li>`; };
      result = `<section class="tc-result" aria-live="polite">
        <h2 class="subhead">${esc(headline)}</h2>
        <div class="tc-res-grid">${card(sa)}${card(sb)}</div>
        <div class="tc-deal">
          <div><h3>${esc(A.name)} send</h3><ul class="tc-players">${[...tc.ga].map(pl).join("") || `<li class="dim">Nobody</li>`}</ul></div>
          <div><h3>${esc(B.name)} send</h3><ul class="tc-players">${[...tc.gb].map(pl).join("") || `<li class="dim">Nobody</li>`}</ul></div>
        </div>
        <div class="tc-actions"><button type="button" class="gz-btn" id="tcShare">Copy link to this trade</button><button type="button" class="gz-btn gz-btn--ghost" id="tcReset">Clear players</button></div>
        <details class="pdb-guide tc-how"><summary>How it works</summary><div class="tc-how__body">
          <p>Each club's value is its <b>best possible starting XI in every remaining gameweek</b>, added up. Each player's expected points for a week come from how good he is when he plays (this season and last, half on xG and xA), how often he plays, injuries (0 until his expected return), and that week's fixture: goals, assists and clean sheets come from how many goals his club should score and concede against that opponent, home or away, and his share of his club's goals and assists.</p>
          <p><b>Value</b> next to each player is what he'd add to the average other club's best XI over the rest of the season. It's the fair way to compare positions: a player listed at two positions (shown as F/M or D/M) counts for whichever line needs him more.</p>
          <p>So it judges fit, not just names: a fourth good striker who wouldn't start adds little, a defender who walks into a weak back line adds a lot, and a 2-for-1 for a star works when the star plus the best free agent beats the two you gave up.</p>
          <p>Values update every night. Floor and ceiling show a bad and a great week for each player. Projections, not promises.</p>
        </div></details>
      </section>`;
    } else if (A && B) result = `<p class="pending-note">Tick the players each club sends to see who wins.</p>`;
    const faabOf = (x) => (x.waiver_budget || []).map((w) => `$${w.amount} FAAB from ${esc(state.byRoster[w.sender] ? state.byRoster[w.sender].name : "?")}`).join(", ");
    const pastBanner = tc.past ? `<div class="tc-past">
        <b>Checking a past trade</b> · ${new Date(tc.past.status_updated || tc.past.created).toLocaleDateString(undefined, { month: "short", day: "numeric" })}, Gameweek ${tc.past.leg}${faabOf(tc.past) ? ` · ${faabOf(tc.past)} (not counted)` : ""}
        <small>Both rosters are put back to just before the trade. Values are today's rest-of-season projections, so this asks "how does it look now?", not "was it fair at the time?".</small>
      </div>` : "";
    const past = tradeTxns();
    const pastList = past.length ? `<section class="tc-history" aria-labelledby="tcHistTitle">
        <h2 class="subhead" id="tcHistTitle">Past trades</h2>
        <ol>${past.map((x) => { const [a, b] = x.roster_ids, side = (r) => Object.entries(x.drops || {}).filter(([, q]) => q === r).map(([p]) => esc(P(p).n)).join(", ") || "nothing";
          return `<li class="${tc.past && tc.past.transaction_id === x.transaction_id ? "is-on" : ""}">
            <span class="tc-history__when">GW${x.leg}<small>${new Date(x.status_updated || x.created).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</small></span>
            <span class="tc-history__deal"><span>${crest(state.byRoster[a])}<b>${club(state.byRoster[a])}</b> send ${side(a)}</span><span>${crest(state.byRoster[b])}<b>${club(state.byRoster[b])}</b> send ${side(b)}</span>${faabOf(x) ? `<small>+ ${faabOf(x)}</small>` : ""}</span>
            <button type="button" class="gz-btn gz-btn--ghost" data-pasttrade="${esc(x.transaction_id)}">Check it</button>
          </li>`; }).join("")}</ol>
      </section>` : "";
    root.innerHTML = `${pastBanner}<div class="tc-sides">${panel("a")}<div class="tc-swap" aria-hidden="true">⇄</div>${panel("b")}</div>${result}${pastList}`;
    const parts = [tc.a && `a=${tc.a}`, tc.b && `b=${tc.b}`, tc.ga.size && `ga=${[...tc.ga].join(",")}`, tc.gb.size && `gb=${[...tc.gb].join(",")}`, tc.past && `tx=${tc.past.transaction_id}`].filter(Boolean);
    history.replaceState(null, "", parts.length ? `#${parts.join("&")}` : location.pathname);
    loadPhotos([...new Set($$("[data-photo]", root).map((e) => e.dataset.photo))], root);
  }

  // ---------- TACTICS (club profile) ----------
  // Formations come from Sleeper's per-week formation history (it matched every logged XI). For each
  // logged gameweek: the shape this club played, and the shape its opponent played, with the result.
  const TAC_COLORS = ["var(--ink)", "var(--accent)", "var(--gold)", "var(--blue)", "var(--faint)", "var(--line-2)"];
  function tacticsCard(t) {
    const shapeOf = (team, week) => { const x = team && formationFor(team, week); return x ? x.f : null; };
    const games = t.games.filter((g) => shapeOf(t, g.week));
    if (!games.length) return "";
    const use = {};
    games.forEach((g) => { const f = shapeOf(t, g.week); use[f] = (use[f] || 0) + 1; });
    const used = Object.entries(use).sort((a, b) => b[1] - a[1]);
    const pct = (n) => Math.round((n / games.length) * 100);
    const vs = {};
    games.forEach((g) => {
      const f = shapeOf(state.byRoster[g.opp], g.week);
      if (!f) return;
      const v = (vs[f] ||= { f, n: 0, w: 0, d: 0, l: 0, margin: 0 });
      v.n++; v[g.res.toLowerCase()]++; v.margin += g.score - g.oppScore;
    });
    // worst first: lowest win share (draws count half), then the heaviest average margin of defeat
    const rate = (v) => (v.w + v.d / 2) / v.n;
    const faced = Object.values(vs).sort((a, b) => rate(a) - rate(b) || a.margin / a.n - b.margin / b.n);
    // only call it a struggle if it's a losing record, and "best" only if it's a winning one
    const worst = faced.length > 1 && rate(faced[0]) < 0.5 ? faced[0] : null;
    const top = faced[faced.length - 1], best = faced.length > 1 && rate(top) > 0.5 ? top : null;
    const sign = (x) => (x > 0 ? "+" : x < 0 ? "−" : "") + num(Math.abs(x), 2);
    return `<section class="cp-card tac"><h4 class="cp-card__title">Tactics</h4>
      <p class="tac__sub">Preferred formation</p>
      <div class="tac-bar" role="img" aria-label="${esc(used.map(([f, n]) => `${f} ${pct(n)}%`).join(", "))}">
        ${used.map(([f, n], i) => `<span style="flex:${n};background:${TAC_COLORS[i % TAC_COLORS.length]}"></span>`).join("")}
      </div>
      <ul class="tac-legend">${used.map(([f, n], i) => `<li><i style="background:${TAC_COLORS[i % TAC_COLORS.length]}"></i><b>${esc(f)}</b> ${pct(n)}%<small>${n} of ${games.length}</small></li>`).join("")}</ul>
      ${faced.length ? `<p class="tac__sub">Against each formation</p>
      <ol class="tac-vs">${faced.map((v) => `<li class="${v === worst ? "is-worst" : v === best ? "is-best" : ""}">
          <b>${esc(v.f)}</b>
          <span class="tac-vs__rec">${v.w}-${v.d}-${v.l}<small>${v.n} game${v.n > 1 ? "s" : ""}</small></span>
          <span class="tac-vs__m">${sign(v.margin / v.n)}<small>avg margin</small></span>
          ${v === worst ? `<em>Struggles most</em>` : v === best ? `<em>Best against</em>` : ""}
        </li>`).join("")}</ol>` : ""}
      <p class="tac__note">From ${games.length} logged gameweek${games.length > 1 ? "s" : ""}, formations as set in Sleeper. Small samples swing fast.</p>
    </section>`;
  }

  function deriveFromResults() {
    const T = state.teams;
    T.forEach((t) => Object.assign(t, { games: [], home: { w: 0, l: 0, d: 0 }, away: { w: 0, l: 0, d: 0 }, h2h: {}, allPlay: null, stdDev: null, optimal: null, robbed: 0 }));
    const res = (a, b) => (a > b ? "W" : a < b ? "L" : "D");
    for (const m of [...state.results].sort((a, b) => a.week - b.week)) {
      const H = state.byRoster[m.home], A = state.byRoster[m.away];
      const hr = res(m.homePts, m.awayPts), ar = res(m.awayPts, m.homePts);
      H.games.push({ week: m.week, score: m.homePts, oppScore: m.awayPts, opp: m.away, res: hr, best: m.homeBest });
      A.games.push({ week: m.week, score: m.awayPts, oppScore: m.homePts, opp: m.home, res: ar, best: m.awayBest });
      H.home[hr.toLowerCase()]++; A.away[ar.toLowerCase()]++;
      const hh = (H.h2h[m.away] ||= { w: 0, l: 0, d: 0 }), ah = (A.h2h[m.home] ||= { w: 0, l: 0, d: 0 });
      hh[hr.toLowerCase()]++; ah[ar.toLowerCase()]++;
    }
    if (!state.hasResults) return;
    const byWeek = {};
    T.forEach((t) => t.games.forEach((g) => (byWeek[g.week] ||= []).push({ id: t.rosterId, s: g.score })));
    T.forEach((t) => {
      const ap = { w: 0, l: 0, d: 0 };
      t.games.forEach((g) => byWeek[g.week].forEach((o) => { if (o.id !== t.rosterId) ap[o.s < g.score ? "w" : o.s > g.score ? "l" : "d"]++; }));
      t.allPlay = t.games.length ? ap : null;
      if (t.games.length > 1) {
        const mean = t.games.reduce((a, g) => a + g.score, 0) / t.games.length;
        t.stdDev = Math.sqrt(t.games.reduce((a, g) => a + (g.score - mean) ** 2, 0) / t.games.length);
      }
      const lg = t.games.filter((g) => Number.isFinite(g.best));
      if (lg.length) {
        t.optimal = { w: 0, l: 0, d: 0 };
        lg.forEach((g) => { const r = res(g.best, g.oppScore); t.optimal[r.toLowerCase()]++; if (g.res === "L" && r === "W") t.robbed++; });
      }
      const opps = Object.entries(t.h2h).map(([id, r]) => ({ id: +id, ...r, diff: r.w - r.l, n: r.w + r.l + r.d }));
      t.nemesis = opps.length ? [...opps].sort((a, b) => a.diff - b.diff || b.n - a.n)[0] : null;
      t.cupcake = opps.length ? [...opps].sort((a, b) => b.diff - a.diff || b.n - a.n)[0] : null;
      if (t.nemesis && t.cupcake && t.nemesis.id === t.cupcake.id) t.cupcake = null;
    });
  }

  // League position after each week. With logged matchups it's exact (wins, then points);
  // until then it's wins from the record string, ties split by season points for.
  function buildRankHistory() {
    const start = (state.league.settings && state.league.settings.start_week) || 1;
    const weeks = state.hasResults
      ? [...new Set(state.results.map((m) => m.week))].sort((a, b) => a - b)
      : Array.from({ length: Math.max(...state.teams.map((t) => t.record.length), 0) }, (_, i) => start + i);
    const hist = Object.fromEntries(state.teams.map((t) => [t.rosterId, []]));
    weeks.forEach((wk, i) => {
      const snap = state.teams.map((t) => {
        if (state.hasResults) {
          const g = t.games.filter((x) => x.week <= wk);
          return { id: t.rosterId, w: g.filter((x) => x.res === "W").length, pf: g.reduce((a, x) => a + x.score, 0) };
        }
        return { id: t.rosterId, w: (t.record.slice(0, i + 1).match(/W/g) || []).length, pf: t.pf };
      }).sort((a, b) => b.w - a.w || b.pf - a.pf);
      snap.forEach((s, r) => hist[s.id].push(r + 1));
    });
    return { weeks, hist, exact: state.hasResults };
  }

  // ---------- HERO ----------
  function renderHero() {
    $$(".js-week").forEach((el) => (el.textContent = state.week));
    if (!$("#sbTop")) return;
    const T = state.teams;
    const row = (t) => `<li class="sb__row"><span class="sb__pos">${t.pos}</span><span class="sb__name">${club(t)}</span><strong>${t.w}-${t.l}${t.d ? "-" + t.d : ""}</strong></li>`;
    $("#sbTop").innerHTML = T.slice(0, 3).map(row).join("");
    $("#sbBottom").innerHTML = T.slice(-2).map(row).join("");
    $("#heroEyebrow").textContent = `The Mater League · Gameweek ${state.week}`;
  }
  function streakLeader() {
    const val = (t) => (t.streak.endsWith("W") ? parseInt(t.streak, 10) : 0);
    const best = [...state.teams].sort((a, b) => val(b) - val(a))[0];
    return best && val(best) > 0 ? best : null;
  }

  // ---------- TABLE ----------
  const winPct = (t) => { const g = t.w + t.l + t.d; return g ? (t.w + t.d / 2) / g : 0; };
  const eff = (t) => (t.pp ? t.pf / t.pp : 0);
  const SORTS = {
    rank: (t) => -t.pos,
    winpct: winPct,
    pf: (t) => t.pf,
    pa: (t) => t.pa,
    diff: (t) => t.pf - t.pa,
    allplay: (t) => (t.allPlay ? t.allPlay.w - t.allPlay.l : -Infinity),
    eff,
  };
  let tableSort = { key: "rank", dir: -1 };
  function renderTable() {
    if (!$("#tableBody")) return;
    const n = state.teams.length;
    const rows = [...state.teams].sort((a, b) => (SORTS[tableSort.key](b) - SORTS[tableSort.key](a)) * -tableSort.dir || a.pos - b.pos);
    const byRank = tableSort.key === "rank" && tableSort.dir === -1;
    $("#tableBody").innerHTML = rows.map((t) => {
      const diff = t.pf - t.pa;
      const form = t.record.slice(-5).split("").map((r) => `<i class="${r}" title="${r === "W" ? "Win" : r === "L" ? "Loss" : "Draw"}">${r === "T" ? "D" : r}</i>`).join("");
      const cls = [t.pos <= PLAYOFF_SPOTS ? "is-po" : "", t.pos === n ? "is-spoon" : "", byRank && t.pos === PLAYOFF_SPOTS + 1 ? "cut" : ""].join(" ");
      const ap = t.allPlay ? `${t.allPlay.w}-${t.allPlay.l}${t.allPlay.d ? "-" + t.allPlay.d : ""}` : `<span class="dim" title="Needs logged matchups">–</span>`;
      return `<tr class="${cls}" data-roster="${t.rosterId}">
        <td class="c-pos"><span class="pos">${t.pos}</span></td>
        <td class="c-club"><div class="club-cell"><button type="button" data-open="${t.rosterId}" aria-label="Open ${esc(t.name)} club profile">${crest(t)}<span><span class="name">${club(t)}</span><span class="mgr">${esc(t.manager)}</span></span></button></div></td>
        <td class="rec">${t.w}-${t.d}-${t.l}</td>
        <td class="hide-sm">${(winPct(t) * 100).toFixed(1)}%</td>
        <td class="pf">${num(t.pf)}</td>
        <td class="hide-sm">${num(t.pa)}</td>
        <td class="hide-md">${diff > 0 ? "+" : ""}${num(diff)}</td>
        <td class="hide-md">${ap}</td>
        <td class="hide-md">${Math.round(eff(t) * 100)}%</td>
        <td class="c-form hide-sm"><span class="form" aria-label="Last five: ${esc(t.record.slice(-5))}">${form}</span></td>
      </tr>`;
    }).join("");
    $$(".league-table th").forEach((th) => {
      const b = $(".sort", th);
      if (!b) return;
      const on = b.dataset.sort === tableSort.key;
      th.setAttribute("aria-sort", on ? (tableSort.dir === -1 ? "descending" : "ascending") : "none");
      b.classList.toggle("is-on", on);
    });
  }
  $$(".league-table .sort").forEach((b) => b.addEventListener("click", () => {
    const key = b.dataset.sort;
    tableSort = tableSort.key === key ? { key, dir: -tableSort.dir } : { key, dir: -1 };
    renderTable();
  }));
  $("#tableBody")?.addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-roster]");
    if (tr && !e.target.closest("button")) location.href = `clubs.html#club-${tr.dataset.roster}`;
  });


  // ---- scoring splits (League table page): how each club scores and concedes in wins and in losses ----
  const SPLIT_COLS = [
    ["avgPf", "Avg PF", "Points scored per gameweek"], ["avgPa", "Avg PA", "Points scored against them per gameweek"],
    ["pfW", "PF in wins", "Average score in their wins"], ["pfL", "PF in losses", "Average score in their losses"],
    ["paW", "PA in wins", "What opponents averaged in their wins"], ["paL", "PA in losses", "What opponents averaged in their losses"],
    ["hi", "High", "Best score"], ["lo", "Low", "Worst score"],
    ["sd", "Swing", "Standard deviation of their scores: lower is more consistent"],
    ["lucky", "Lucky W", "Wins while scoring below that week's median"], ["hard", "Hard-luck L", "Losses while scoring above that week's median"],
  ];
  let splitSort = { key: "avgPf", dir: -1 };
  function splitRows() {
    const med = weekMedians();
    const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
    return state.teams.map((t) => {
      const g = t.games, w = g.filter((x) => x.res === "W"), l = g.filter((x) => x.res === "L"), sc = g.map((x) => x.score);
      const m = mean(sc);
      return { t, n: g.length, avgPf: mean(sc), avgPa: mean(g.map((x) => x.oppScore)),
        pfW: mean(w.map((x) => x.score)), pfL: mean(l.map((x) => x.score)), paW: mean(w.map((x) => x.oppScore)), paL: mean(l.map((x) => x.oppScore)),
        hi: sc.length ? Math.max(...sc) : null, lo: sc.length ? Math.min(...sc) : null,
        sd: sc.length > 1 ? Math.sqrt(sc.reduce((a, x) => a + (x - m) ** 2, 0) / sc.length) : null,
        lucky: w.filter((x) => x.score < med[x.week]).length, hard: l.filter((x) => x.score > med[x.week]).length };
    });
  }
  function renderSplits() {
    const el = $("#tableSplits");
    if (!el || !state.hasResults) return;
    const rows = splitRows().sort((a, b) => ((b[splitSort.key] ?? -Infinity) - (a[splitSort.key] ?? -Infinity)) * -splitSort.dir || a.t.pos - b.t.pos);
    // per column: who leads (gold) and who trails (red); for PA, Swing and hard-luck, lower is better
    const lowGood = new Set(["sd"]), plain = new Set(["avgPa", "paW", "paL", "lucky", "hard"]);   // points against and luck aren't achievements: no colour
    const ext = Object.fromEntries(SPLIT_COLS.map(([k]) => { const v = rows.map((r) => r[k]).filter((x) => x != null); return [k, [Math.max(...v), Math.min(...v)]]; }));
    const cell = (r, k) => { const v = r[k]; if (v == null) return `<td class="dim">–</td>`;
      const [hi, lo] = ext[k], best = plain.has(k) ? null : lowGood.has(k) ? lo : hi, worst = plain.has(k) ? null : lowGood.has(k) ? hi : lo;
      const txt = ["lucky", "hard"].includes(k) ? v : num(v, 1);
      return `<td class="${hi !== lo && v === best ? "is-best" : hi !== lo && v === worst ? "is-worst" : ""}">${txt}</td>`; };
    el.innerHTML = `<div class="split-head"><h2 class="subhead">Scoring splits</h2><p>How each club scores, and what they face, in wins and in losses. In the scoring columns gold is the best and red the worst. Tap a header to sort.</p></div>
      <div class="table-scroll"><table class="split-table">
        <thead><tr><th scope="col" class="c-club">Club</th>${SPLIT_COLS.map(([k, lab, tip]) => { const on = splitSort.key === k;
          return `<th scope="col" aria-sort="${on ? (splitSort.dir < 0 ? "descending" : "ascending") : "none"}"><button type="button" class="sort${on ? " is-on" : ""}" data-split="${k}" title="${esc(tip)}">${lab}</button></th>`; }).join("")}</tr></thead>
        <tbody>${rows.map((r) => `<tr><th scope="row" class="c-club" title="${esc(r.t.name)}"><span class="split-club">${crest(r.t)}<span>${club(r.t)}<small>${r.t.w}-${r.t.d}-${r.t.l}</small></span></span></th>${SPLIT_COLS.map(([k]) => cell(r, k)).join("")}</tr>`).join("")}</tbody>
      </table></div>
      <p class="chart-note">Swing is the standard deviation of a club's weekly scores. Lucky wins and hard-luck losses use each gameweek's median score (the middle of all eight).</p>`;
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-split]");
    if (!b) return;
    const key = b.dataset.split;
    splitSort = splitSort.key === key ? { key, dir: -splitSort.dir } : { key, dir: -1 };
    renderSplits();
  });

  // swiping a wide table sideways collapses its pinned club column to crests
  document.addEventListener("scroll", (e) => {
    const sc = e.target;
    if (sc && sc.classList && sc.classList.contains("table-scroll")) sc.classList.toggle("is-scrolled", sc.scrollLeft > 8);
  }, true);

  // ---- goals, assists and more by club (League table page): what each club's starters produced in counted lineups ----
  const GA_STATS = [["g", "Goals"], ["at", "Assists"], ["ga", "Goals + assists"], ["cs", "Clean sheets"], ["sv", "Saves"], ["kp", "Key passes"], ["cards", "Cards"]];
  const ga = { stat: "g", data: null, loading: false };
  async function loadGA() {
    if (ga.data || ga.loading) return;
    ga.loading = true;
    let weeks = [];
    try { weeks = await loadWeeklyStats(); } catch (_) {}
    const val = (l, k) => (k === "ga" ? (l.g || 0) + (l.at || 0) : k === "cards" ? (l.yc || 0) + (l.rc || 0) : l[k] || 0);
    const byWeek = Object.fromEntries(weeks.map((x) => [x.week, x.stats || {}]));
    const data = {};
    for (const r of state.lineups || []) {
      if (r.slot === "BN") continue;
      const t = state.byRoster[rosterOf(r.manager)], l = (byWeek[+r.week] || {})[r.player_id];
      if (!t || !l) continue;
      const d = (data[t.rosterId] ||= { tot: {}, players: {} });
      const pl = (d.players[r.player_id] ||= { pid: r.player_id, name: r.player });
      for (const [k] of GA_STATS) { const v = val(l, k); if (!v) continue; d.tot[k] = (d.tot[k] || 0) + v; pl[k] = (pl[k] || 0) + v; }
    }
    ga.data = data;
    renderGA();
  }
  function renderGA() {
    const el = $("#tableGA");
    if (!el) return;
    if (!ga.data) { el.innerHTML = `<h2 class="subhead">Goals, assists and more</h2><div class="skeleton" style="height:240px"></div>`; loadGA(); return; }
    const k = ga.stat, lab = GA_STATS.find((x) => x[0] === k)[1];
    const rows = state.teams.map((t) => { const d = ga.data[t.rosterId] || { tot: {}, players: {} };
      const top = Object.values(d.players).filter((p) => p[k]).sort((a, b) => b[k] - a[k])[0];
      return { t, v: d.tot[k] || 0, top }; }).sort((a, b) => b.v - a.v || a.t.pos - b.t.pos);
    const max = Math.max(1, ...rows.map((r) => r.v));
    el.innerHTML = `<div class="split-head"><h2 class="subhead">Goals, assists and more</h2><p>What each club's starters have produced this season, counting only players in the XI that week.</p></div>
      <div class="filters ga-pick" role="group" aria-label="Stat">${GA_STATS.map(([key, l]) => `<button type="button" class="chip${key === k ? " is-active" : ""}" data-gastat="${key}" aria-pressed="${key === k}">${l}</button>`).join("")}</div>
      <ol class="ga-list">${rows.map((r, i) => `<li class="ga-row${i === 0 && r.v ? " is-top" : ""}">
          <span class="ga-rank">${i + 1}</span>
          <span class="ga-club">${crest(r.t)}<span><b>${club(r.t)}</b><small>${r.top ? `Top: ${plink(r.top.pid, r.top.name)} (${r.top[k]})` : "–"}</small></span></span>
          <span class="ga-bar" aria-hidden="true"><i style="width:${((r.v / max) * 100).toFixed(1)}%"></i></span>
          <b class="ga-val">${r.v}</b></li>`).join("")}</ol>
      <p class="chart-note">${lab} by starters in each club's counted XI, from Sleeper's match stats. Bench players don't count.${k === "cs" ? " Every starter who kept a clean sheet counts once, so a back four that keeps one adds four or five." : ""} Cards are yellow plus red.</p>`;
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-gastat]");
    if (!b) return;
    ga.stat = b.dataset.gastat;
    renderGA();
  });

  // ---------- HEAD-TO-HEAD ----------
  // ---------- CSV DATA (data/matchups.csv, data/cup.csv) ----------
  // Small CSV reader: handles quoted fields, blank lines and a header row.
  function parseCSV(text) {
    const rows = [];
    let row = [], field = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (c === '"') q = false;
        else field += c;
      } else if (c === '"') q = true;
      else if (c === ",") { row.push(field); field = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(field); field = "";
        if (row.some((x) => x.trim() !== "")) rows.push(row);
        row = [];
      } else field += c;
    }
    row.push(field);
    if (row.some((x) => x.trim() !== "")) rows.push(row);
    const head = (rows.shift() || []).map((h) => h.trim().toLowerCase());
    return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] || "").trim()])));
  }
  async function getCSV(path) {
    try {
      const r = await fetch(path, { cache: "no-cache" });
      return r.ok ? parseCSV(await r.text()) : [];
    } catch (_) { return []; }
  }
  // rows name teams by Sleeper username; turn those into roster IDs
  const rosterOf = (username) => {
    const t = state.teams.find((x) => x.manager.toLowerCase() === String(username || "").trim().toLowerCase());
    return t ? t.rosterId : null;
  };
  const numOrNull = (v) => (v === "" || v == null || isNaN(+v) ? null : +v);
  function loadResults(rows) {
    return rows.map((r) => ({
      week: +r.week, home: rosterOf(r.home), away: rosterOf(r.away),
      homePts: numOrNull(r.home_pts), awayPts: numOrNull(r.away_pts),
      homeBest: numOrNull(r.home_best) ?? undefined, awayBest: numOrNull(r.away_best) ?? undefined,
    })).filter((m) => {
      const ok = m.week && m.home && m.away && m.homePts != null && m.awayPts != null;
      if (!ok) console.warn("Skipping matchups.csv row", m);
      return ok;
    });
  }
  // a club's league score in a given week (from matchups.csv), or null if not logged yet
  function weekScore(id, week) {
    const m = state.results.find((x) => x.week === week && (x.home === id || x.away === id));
    return m ? (m.home === id ? m.homePts : m.awayPts) : null;
  }
  // Cup legs are one "marquee" tie per gameweek, scored on each club's league score that week.
  // Typed scores in cup.csv win; otherwise they're filled from matchups.csv once that week is in.
  function loadCupRows(rows) {
    const seen = {};
    return rows.map((r) => {
      const key = `${r.round}|${r.leg}`;
      const tie = (seen[key] = (seen[key] || 0) + 1);
      const a = rosterOf(r.home), b = rosterOf(r.away), week = numOrNull(r.week);
      let aPts = numOrNull(r.home_pts), bPts = numOrNull(r.away_pts);
      if (a && b && week && aPts == null && bPts == null) { aPts = weekScore(a, week); bPts = weekScore(b, week); }
      return { round: r.round, leg: +r.leg || 1, week, tie, a, b, aPts: aPts ?? 0, bPts: bPts ?? 0, played: aPts != null && bPts != null };
    });
  }
  function h2h(a, b) {
    const games = state.results.filter((m) => (m.home === a && m.away === b) || (m.home === b && m.away === a));
    let wa = 0, wb = 0, dr = 0;
    for (const g of games) {
      const pa = g.home === a ? g.homePts : g.awayPts;
      const pb = g.home === a ? g.awayPts : g.homePts;
      pa > pb ? wa++ : pb > pa ? wb++ : dr++;
    }
    return { games, wa, wb, dr };
  }
  function renderH2HPicker() {
    if (!$("#h2hA")) return;
    const opts = state.teams.map((t) => `<option value="${t.rosterId}">${esc(clubText(t))}</option>`).join("");
    const A = $("#h2hA"), B = $("#h2hB");
    A.innerHTML = opts; B.innerHTML = opts;
    A.value = state.teams[0].rosterId;
    B.value = state.teams[1].rosterId;
    const update = (changed) => {
      if (A.value === B.value) (changed === A ? B : A).value = state.teams.find((t) => String(t.rosterId) !== changed.value).rosterId;
      renderH2H(+A.value, +B.value, changed === A ? "#h2hCrestA" : "#h2hCrestB");
    };
    A.addEventListener("change", () => update(A));
    B.addEventListener("change", () => update(B));
    renderH2H(+A.value, +B.value);
  }
  function renderH2H(a, b, popSel) {
    const r = h2h(a, b);
    $("#h2hCrestA").innerHTML = crest(state.byRoster[a], "lg");
    $("#h2hCrestB").innerHTML = crest(state.byRoster[b], "lg");
    if (popSel) { const el = $(popSel); el.classList.remove("pop"); void el.offsetWidth; el.classList.add("pop"); }
    $("#h2hWinsA").textContent = r.wa;
    $("#h2hWinsB").textContent = r.wb;
    $("#h2hMeta").textContent = r.games.length
      ? `${r.games.length} meeting${r.games.length > 1 ? "s" : ""}${r.dr ? ` · ${r.dr} draw${r.dr > 1 ? "s" : ""}` : ""}`
      : "No meetings logged yet";
    $("#h2hMeetings").innerHTML = r.games.sort((x, y) => y.week - x.week).map((g) => `<li><span class="wk">GW ${g.week}</span>
        <span class="a ${g.homePts > g.awayPts ? "win" : ""}">${clubById(g.home)}</span>
        <span class="sc">${num(g.homePts, 2)} – ${num(g.awayPts, 2)}</span>
        <span class="${g.awayPts > g.homePts ? "win" : ""}">${clubById(g.away)}</span></li>`).join("");
  }
  function renderMatrix() {
    if (!$("#h2hMatrix")) return;
    const T = state.teams;
    const head = `<thead><tr><th scope="col"><span class="visually-hidden">Club</span></th>${T.map((t) => `<th scope="col" title="${esc(t.name)}">${crest(t)}<span class="visually-hidden">${esc(t.name)}</span></th>`).join("")}</tr></thead>`;
    const body = T.map((row) => `<tr><th scope="row" title="${esc(row.name)}">${crest(row)}<span class="matrix__name">${club(row)}</span></th>${T.map((col) => {
      if (row === col) return `<td class="self" aria-label="Same club"></td>`;
      const r = h2h(row.rosterId, col.rosterId);
      const derby = row.derby && row.derby === col.derby;
      const d = derby ? ` is-derby" title="${esc(row.derby.name)}` : "";
      const dl = derby ? `<span class="visually-hidden"> (${esc(row.derby.name)})</span>` : "";
      if (!r.games.length) return `<td class="even${d}">–${dl}</td>`;
      const c = r.wa > r.wb ? "up" : r.wa < r.wb ? "down" : "even";
      return `<td class="${c}${d}">${r.wa}–${r.wb}${r.dr ? `–${r.dr}` : ""}${dl}</td>`;
    }).join("")}</tr>`).join("");
    $("#h2hMatrix").innerHTML = head + `<tbody>${body}</tbody>`;
    if (!state.hasResults) {
      const empty = $("#h2hEmpty");
      empty.hidden = false;
      empty.innerHTML = `Gold cells are derbies. Sleeper doesn't publish soccer matchups publicly, so head-to-heads fill in as results are added to <code>data/matchups.csv</code>.`;
    }
  }

  // ---------- DERBIES ----------
  // rivalries come from data/league.js, matched to clubs by Sleeper username
  function buildDerbies() {
    const byMgr = Object.fromEntries(state.teams.map((t) => [t.manager.toLowerCase(), t]));
    const list = (window.MATER_LEAGUE && window.MATER_LEAGUE.derbies) || [];
    return list.map((d) => {
      const [a, b] = d.managers.map((m) => byMgr[String(m).toLowerCase()]);
      if (!a || !b) return null;
      const derby = { ...d, a, b };
      a.derby = derby; b.derby = derby;
      return derby;
    }).filter(Boolean);
  }
  // themed derby surface; flags/halves follow whichever club is drawn on the left
  const dtClass = (d, left) => `dt dt--${esc(d.slug)}${left && left === d.b ? " dt--flip" : ""}`;
  // the Snow Belt banners get the looping snow clip behind them (big banners only; small badges keep the still)
  function attachDerbyVideos(root) {
    if (!root || reduceMotion()) return;
    $$(".dt--upstate.derby__head, .dt--upstate.mu-derby, .dt--upstate.cp-derby", root).forEach((el) => {
      if ($(".dt__video", el)) return;
      el.insertAdjacentHTML("afterbegin", `<video class="dt__video" src="media/derby-snow.mp4" poster="media/derby-snow.jpg" autoplay muted loop playsinline preload="metadata" aria-hidden="true"></video>`);
    });
  }
  const derbyRival = (t) => (t.derby ? (t.derby.a === t ? t.derby.b : t.derby.a) : null);
  // who holds bragging rights: derby wins first, then league position
  function derbyVerdict(d) {
    const r = h2h(d.a.rosterId, d.b.rosterId);
    if (r.wa !== r.wb) {
      const lead = r.wa > r.wb ? d.a : d.b;
      return { lead, r, text: `${lead.name} lead the derby ${Math.max(r.wa, r.wb)}–${Math.min(r.wa, r.wb)}` };
    }
    const lead = d.a.pos < d.b.pos ? d.a : d.b, trail = lead === d.a ? d.b : d.a;
    const pre = r.games.length ? `Level at ${r.wa}–${r.wb} in meetings. ` : "";
    return { lead, r, text: `${pre}${lead.name} hold the bragging rights for now: ${ordinal(lead.pos)} vs ${ordinal(trail.pos)} in the table` };
  }
  function renderDerbies() {
    const el = $("#derbies");
    if (!el) return;
    el.innerHTML = state.derbies.map((d) => {
      const { lead, r, text } = derbyVerdict(d);
      const share = d.a.pf + d.b.pf ? d.a.pf / (d.a.pf + d.b.pf) : 0.5;
      const kingId = r.wa > r.wb ? d.a.rosterId : r.wb > r.wa ? d.b.rosterId : null;
      const side = (t, cls) => `<div class="derby__side derby__side--${cls}${lead === t ? " is-lead" : ""}">
          <span class="derby__crestwrap">${crest(t, "lg")}${kingId === t.rosterId ? `<span class="derby__crown" role="img" aria-label="Most derby wins" title="Most derby wins">👑</span>` : ""}</span><b>${club(t)}</b><small>${esc(t.manager)} · ${ordinal(t.pos)}</small></div>`;
      const row = (a, label, b) => `<div class="derby__row"><span>${a}</span><small>${label}</small><span>${b}</span></div>`;
      return `<article class="derby reveal derby--${esc(d.slug)}" id="derby-${esc(d.slug)}">
        <header class="derby__head dt dt--${esc(d.slug)}"><h3>${esc(d.name)}</h3></header>
        <div class="derby__clash">${side(d.a, "a")}<span class="derby__vs" aria-hidden="true">VS</span>${side(d.b, "b")}</div>
        <p class="derby__story">${esc(d.story)}</p>
        <div class="derby__stats">
          ${row(`${d.a.w}-${d.a.d}-${d.a.l}`, "Record", `${d.b.w}-${d.b.d}-${d.b.l}`)}
          ${row(num(d.a.pf), "Points", num(d.b.pf))}
          ${row(r.wa, "Derby wins", r.wb)}
        </div>
        <div class="derby__bar" role="img" aria-label="Share of combined points: ${esc(d.a.name)} ${Math.round(share * 100)}%, ${esc(d.b.name)} ${100 - Math.round(share * 100)}%"><span style="--share:${share}"></span></div>
        <p class="derby__verdict">${esc(text)}.</p>
        ${derbyHistoryHTML(d)}
        <button type="button" class="derby__open" data-a="${d.a.rosterId}" data-b="${d.b.rosterId}">Full head-to-head</button>
      </article>`;
    }).join("");
    attachDerbyVideos(el);
    $$(".derby__open", el).forEach((b) => b.addEventListener("click", () => {
      const A = $("#h2hA"), B = $("#h2hB");
      if (!A || !B) return;
      A.value = b.dataset.a; B.value = b.dataset.b;
      renderH2H(+A.value, +B.value, "#h2hCrestA");
      $("#versus").scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "center" });
    }));
  }

  // every meeting of a derby, its man of the match (top scorer on the winning side), and the
  // derby's all-time top performers. Builds up on its own as seasons of lineups are logged.
  function derbyHistory(d) {
    const meets = state.results.filter((m) => (m.home === d.a.rosterId && m.away === d.b.rosterId) || (m.home === d.b.rosterId && m.away === d.a.rosterId))
      .sort((x, y) => x.week - y.week);
    const perf = {};
    const games = meets.map((m) => {
      const sq = weekSquads(m.week);
      const winId = m.homePts === m.awayPts ? null : m.homePts > m.awayPts ? m.home : m.away;
      const top = (id) => { const xi = (sq[id] || {}).xi || []; return xi.length ? xi.reduce((a, b) => (b.pts > a.pts ? b : a)) : null; };
      for (const id of [m.home, m.away]) for (const p of ((sq[id] || {}).xi || [])) {
        const r = (perf[p.pid + "|" + id] ||= { pid: p.pid, name: p.name, id, pts: 0, apps: 0, motm: 0 });
        r.pts += p.pts; r.apps++;
      }
      const motm = winId ? top(winId) : null;
      if (motm) perf[motm.pid + "|" + winId].motm++;
      return { m, winId, motm };
    });
    return { games, legends: Object.values(perf).sort((a, b) => b.pts - a.pts || b.motm - a.motm).slice(0, 5) };
  }
  function derbyHistoryHTML(d) {
    const { games, legends } = derbyHistory(d);
    if (!games.length) return `<div class="dh"><p class="dh__none">No meetings yet. The first one is still to come.</p></div>`;
    return `<div class="dh">
      <h4 class="dh__title">Derby history</h4>
      ${(() => {
        const row = (g) => {
        const H = state.byRoster[g.m.home], A = state.byRoster[g.m.away];
        return `<li class="dh__game">
          <span class="dh__wk">GW${g.m.week}</span>
          <span class="dh__score">${crest(H)}<b class="${g.winId === H.rosterId ? "is-win" : ""}">${num(g.m.homePts, 2)}</b><i>–</i><b class="${g.winId === A.rosterId ? "is-win" : ""}">${num(g.m.awayPts, 2)}</b>${crest(A)}</span>
          <span class="dh__motm">${g.motm ? `<span class="dh__photo" data-photo="${esc(g.motm.pid)}" aria-hidden="true"><span>${esc(initials(g.motm.name))}</span></span><span><small>Man of the match</small><b>${plink(g.motm.pid, g.motm.name)}</b> ${gp(g.motm.pts)} for ${club(state.byRoster[g.winId])}</span>` : `<span><small>Man of the match</small>${g.winId ? "Lineups not logged" : "Honours even"}</span>`}</span>
        </li>`;
        };
        // only the three most recent meetings, so the card never gets long
        return `<ol class="dh__list">${[...games].reverse().slice(0, 3).map(row).join("")}</ol>`;
      })()}
      ${legends.length ? `<h4 class="dh__title">Derby legends</h4>
      <ol class="dh__legends">${legends.map((p, i) => `<li><span class="dh__rank">${i + 1}</span><span class="dh__photo" data-photo="${esc(p.pid)}" aria-hidden="true"><span>${esc(initials(p.name))}</span></span><span class="dh__who"><b>${plink(p.pid, p.name)}</b><small>${club(state.byRoster[p.id])} · ${p.apps} ${p.apps === 1 ? "derby" : "derbies"}${p.motm ? ` · ${"★".repeat(p.motm)}` : ""}</small></span><span class="dh__pts">${gp(Math.round(p.pts * 100) / 100)}</span></li>`).join("")}</ol>` : ""}
    </div>`;
  }

  // ---------- CLUBS ----------
  const POS_ORDER = { GK: 0, D: 1, M: 2, F: 3 };
  // the club's top scorer this season (players currently on the roster)
  function starMan(t) {
    const pts = state.seasonPts || {};
    const pid = [...t.players].filter((x) => pts[x] != null).sort((a, b) => pts[b] - pts[a])[0];
    return pid ? { pid, pts: pts[pid], p: state.players[pid] || {} } : null;
  }
  function ticketSpark(t) {
    const g = [...t.games].sort((a, b) => a.week - b.week);
    if (g.length < 2) return "";
    const W = 120, H = 34, lo = Math.min(...g.map((x) => x.score)), hi = Math.max(...g.map((x) => x.score));
    const pts = g.map((x, i) => `${((i * W) / (g.length - 1)).toFixed(1)},${(H - 3 - ((x.score - lo) / (hi - lo || 1)) * (H - 6)).toFixed(1)}`);
    return `<svg class="tk__spark" viewBox="0 0 ${W} ${H}" aria-hidden="true"><polyline points="${pts.join(" ")}"/><circle cx="${pts[pts.length - 1].split(",")[0]}" cy="${pts[pts.length - 1].split(",")[1]}" r="3"/></svg>`;
  }
  function renderClubs() {
    const grid = $("#clubGrid");
    if (!grid) return;
    const open = +(($('.tk[aria-pressed="true"]') || {}).dataset || {}).open || null;
    grid.innerHTML = state.teams.map((t) => {
      const form = t.record.slice(-5).split("").map((r) => `<i class="${r}">${r === "T" ? "D" : r}</i>`).join("");
      const star = starMan(t);
      return `
      <button type="button" class="tk${open === t.rosterId ? " is-torn" : ""}" data-pos="${t.pos}" data-open="${t.rosterId}" aria-pressed="${open === t.rosterId}" aria-controls="clubProfile" style="--c1:${t.kit[0]};--c2:${t.kit[1]}">
        <span class="tk__kit"${favCrest(t) ? ` data-fav style="--fav:url('${favCrest(t)}')"` : ""}>${crest(t, "lg")}</span>
        <span class="tk__main">
          ${t.derby ? `<span class="tk__ribbon dt dt--${esc(t.derby.slug)}">${esc(t.derby.name)}</span>` : ""}
          <span class="tk__name">${club(t)}</span>
          <span class="tk__mgr">${esc(t.manager)}</span>
          <span class="tk__row">
            <span class="tk__stat"><b>${t.w}-${t.l}${t.d ? "-" + t.d : ""}</b><small>Record</small></span>
            <span class="tk__stat"><b>${num(t.pf, 0)}</b><small>Points</small></span>
            <span class="form tk__form" aria-label="Last five: ${esc(t.record.slice(-5))}">${form}</span>
          </span>
          <span class="tk__foot">
            ${star ? `<span class="tk__star"><span class="tk__photo" data-photo="${star.pid}" aria-hidden="true"><span>${esc(initials(star.p.n || ""))}</span></span><span><small>Star man</small><b>${plink(star.pid, star.p.n || "", star.p.l || star.p.n || "")}</b> ${num(star.pts, 0)} pts</span></span>` : `<span class="tk__star"></span>`}
            ${ticketSpark(t)}
          </span>
        </span>
        <span class="tk__seat" aria-hidden="true"><small>Now</small>viewing</span>
        <span class="tk__stub" aria-label="Position ${t.pos}"><small>Pos</small><b>${String(t.pos).padStart(2, "0")}</b><span class="tk__barcode" aria-hidden="true"></span></span>
      </button>`;
    }).join("");
    if (Object.keys(state.players || {}).length) loadPhotos($$("[data-photo]", grid).map((e) => e.dataset.photo), grid);
  }

  const rec = (r) => (r ? `${r.w}-${r.l}${r.d ? "-" + r.d : ""}` : "–");
  function recordTransfer(id) {
    const bids = state.txns.filter((t) => t.type === "waiver" && t.roster_ids[0] === id && t.settings && t.settings.waiver_bid);
    const top = bids.sort((a, b) => b.settings.waiver_bid - a.settings.waiver_bid)[0];
    if (!top) return null;
    const pid = Object.keys(top.adds || {})[0];
    return { pid, name: state.players[pid] ? state.players[pid].n : "Unknown", bid: top.settings.waiver_bid, when: top.status_updated || top.created };
  }
  function sparklineSVG(games) {
    const W = 520, H = 140, P = 22;
    const vals = games.flatMap((g) => [g.score, Number.isFinite(g.best) ? g.best : g.score]);
    const lo = Math.min(...vals) * 0.95, hi = Math.max(...vals) * 1.02;
    const x = (i) => P + (games.length === 1 ? (W - 2 * P) / 2 : (i * (W - 2 * P)) / (games.length - 1));
    const y = (v) => H - P - ((v - lo) / (hi - lo || 1)) * (H - 2 * P);
    const line = (key) => games.map((g, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(g[key]).toFixed(1)}`).join("");
    const hasBest = games.every((g) => Number.isFinite(g.best));
    return `<svg class="spark" viewBox="0 0 ${W} ${H}" role="img" aria-label="Points by week: ${games.map((g) => `GW${g.week} ${num(g.score)}`).join(", ")}">
      <line x1="${P}" x2="${W - P}" y1="${H - P}" y2="${H - P}" class="spark__axis"/>
      ${hasBest ? `<path d="${line("best")}" class="spark__best"/>` : ""}
      <path d="${line("score")}" class="spark__line"/>
      <line class="spark__guide" x1="0" x2="0" y1="${P - 8}" y2="${H - P}" visibility="hidden"/>
      ${games.map((g, i) => `<circle cx="${x(i)}" cy="${y(g.score)}" r="4" class="spark__dot" data-i="${i}"/>
        <text x="${x(i)}" y="${H - 4}" class="spark__lbl">GW${g.week}</text>`).join("")}
      ${games.map((g, i) => {
        const band = games.length === 1 ? W - 2 * P : (W - 2 * P) / (games.length - 1);
        return `<rect class="spark__hit" data-i="${i}" data-x="${x(i)}" x="${Math.max(0, x(i) - band / 2)}" y="0" width="${band}" height="${H}" tabindex="0" aria-label="Gameweek ${g.week}: ${num(g.score)} points"/>`;
      }).join("")}
    </svg>
    <p class="spark__key"><span class="k k--act"></span> Actual${hasBest ? ` <span class="k k--best"></span> Best possible` : ""}</p>`;
  }

  function openClub(id, scroll) {
    const t = state.byRoster[id];
    if (!t) return;
    const P = state.players;
    const pl = (pid) => P[pid] || { n: `Player ${pid}`, l: pid, c: "", p: "", i: "" };
    const pj = (pid) => { const x = state.projections[pid]; return x ? `${num(x.v)}${x.per90 ? "/90" : "/gm"}` : ""; };
    const starters = new Set(t.starters), reserve = new Set(t.reserve);

    // group the XI by line, GK at the bottom of the pitch
    const current = formationFor(t, state.week);
    const lines = lineUp(t, current && current.f);
    const shape = current ? current.f : [lines.D.length, lines.M.length, lines.F.length].filter(Boolean).join("-");
    // "3-4-3 (GW1–4) · 3-5-2 (GW5–)" style history of the shapes this manager has used
    // merge back-to-back weeks with the same shape into one span
    const spans = t.formations.reduce((acc, x) => {
      if (acc.length && acc[acc.length - 1].f === x.f) return acc;
      acc.push({ ...x });
      return acc;
    }, []);
    const shapeHistory = spans.map((x, i) => {
      const next = spans[i + 1];
      const end = next ? next.wk - 1 : null;
      return `${x.f} <small>(GW${x.wk}${end === x.wk ? "" : end ? `–${end}` : "–"})</small>`;
    }).join(" · ");
    let delay = 0;
    const row = (arr) => `<div class="pitch__row">${arr.map((p) => `
      <div class="pl" style="animation-delay:${(delay++) * 45}ms" data-player="${esc(p.id)}" data-name="${esc(p.n)}" role="button" tabindex="0" aria-label="${esc(p.n)}: open his season">
        <span class="pl__photo" data-photo="${p.id}"><span>${esc(initials(p.n))}</span></span>
        ${pj(p.id) ? `<span class="pl__proj">${pj(p.id)}</span>` : ""}
        <span class="pl__name">${esc(p.l)}</span><span class="pl__club">${clubLogo(p.t)}${esc(p.c)}</span>
      </div>`).join("")}</div>`;

    const squad = [...t.players].sort((a, b) => {
      const pa = pl(a), pb = pl(b);
      return (starters.has(b) - starters.has(a)) || ((POS_ORDER[pa.p] ?? 9) - (POS_ORDER[pb.p] ?? 9)) || pa.l.localeCompare(pb.l);
    });
    const rt = recordTransfer(id);
    const cs = t.cupStatus;
    const cupBadge = !cs ? `<span class="badge badge--tbd">McQueen Cup · not yet drawn</span>`
      : cs.result === "won" ? `<span class="badge badge--won">McQueen Cup · won ${esc(cs.round)} vs ${esc(teamName(cs.opp))}</span>`
      : cs.result === "lost" ? `<span class="badge badge--lost">McQueen Cup · out in ${esc(cs.round)} to ${esc(teamName(cs.opp))}</span>`
      : `<span class="badge badge--live">McQueen Cup · ${esc(cs.round)} vs ${esc(teamName(cs.opp))}</span>`;
    const form = t.record.slice(-5).split("").map((r) => `<i class="${r}" title="${r === "W" ? "Win" : r === "L" ? "Loss" : "Draw"}">${r === "T" ? "D" : r}</i>`).join("");
    const kpi = (v, l, note) => `<div class="kpi"><b>${v}</b><small>${l}</small>${note ? `<span class="kpi__note">${note}</span>` : ""}</div>`;
    const needs = state.hasResults ? "" : "Needs matchups";
    const h2hRows = state.teams.filter((o) => o !== t).map((o) => {
      const r = t.h2h[o.rosterId];
      return `<tr><td>${crest(o)}<span>${club(o)}</span></td><td class="r">${r ? rec(r) : "–"}</td></tr>`;
    }).join("");

    const el = $("#clubProfile");
    el.style.setProperty("--c1", t.kit[0]);
    el.style.setProperty("--c2", t.kit[1]);
    const ledger = faabLedger()[t.rosterId];
    const chip = (v, l) => `<span class="cp-chip"><b>${v}</b><small>${l}</small></span>`;
    // this club's Gazette headlines, newest first
    const story = Object.keys(state.players || {}).length ? gazetteData().slice().reverse().map((wk) => {
      const st = wk.stories.find((x) => x.W === t || x.L === t);
      if (!st) return "";
      const res = st.draw ? "D" : st.W === t ? "W" : "L";
      return `<li><a href="gazette.html#gw${st.week}-${st.match.home}-${st.match.away}"><span class="cp-story__res ${res}">${res}</span><span class="cp-story__wk">GW${st.week}</span><span class="cp-story__head">${esc(st.headline)}</span></a></li>`;
    }).join("") : "";
    const h2hChips = state.teams.filter((o) => o !== t).map((o) => {
      const r = t.h2h[o.rosterId];
      const cls = !r ? "" : r.w > r.l ? "up" : r.w < r.l ? "down" : "even";
      const isDerby = t.derby && derbyRival(t) === o;
      return `<li class="cp-h2h__item ${cls}${isDerby ? ` is-derby dt--${esc(t.derby.slug)}` : ""}" title="${esc(o.name)}">${crest(o)}<span class="cp-h2h__name">${club(o)}</span><b>${r ? rec(r) : "–"}</b></li>`;
    }).join("");
    const derbyCard = t.derby ? (() => {
      const rival = derbyRival(t), v = derbyVerdict(t.derby);
      const last = derbyHistory(t.derby).games.slice(-1)[0];
      return `<a class="cp-derby ${dtClass(t.derby, t)}" href="h2h.html#derby-${esc(t.derby.slug)}">
        <span class="cp-derby__label">Derby rival</span>
        <span class="cp-derby__name">${esc(t.derby.name)}</span>
        <span class="cp-derby__vs">${crest(t)}<b>vs</b>${crest(rival)}<span>${club(rival)}</span></span>
        <span class="cp-derby__verdict">${esc(v.text)}.</span>
        ${last ? `<span class="cp-derby__last">Last meeting GW${last.m.week}: ${num(last.m.homePts, 2)}–${num(last.m.awayPts, 2)}${last.motm ? ` · Man of the match <b>${esc(last.motm.name)}</b> (${gp(last.motm.pts)})` : ""}</span>` : `<span class="cp-derby__last">First meeting still to come.</span>`}
      </a>`;
    })() : "";
    el.innerHTML = `
      <div class="cp__banner">
        ${crest(t, "xl")}
        <div class="cp__id">
          <h3>${club(t)}</h3>
          <p>Managed by ${esc(t.manager)} · ${ordinal(t.pos)} place <span class="form" aria-label="Last five: ${esc(t.record.slice(-5))}">${form}</span></p>
          <p class="cp__badges">${cupBadge}${t.derby ? `<span class="badge badge--derby dt dt--${esc(t.derby.slug)}">${esc(t.derby.name)}</span>` : ""}${supports(t)}</p>
        </div>
        <button class="cp__close" type="button" aria-label="Close club profile"><svg viewBox="0 0 16 16"><path d="M3 3l10 10M13 3L3 13"/></svg></button>
      </div>
      <div class="cp-strip">
        ${chip(rec({ w: t.w, l: t.l, d: t.d }), "Record")}
        ${chip(num(t.pf), "Points for")}
        ${chip(num(t.pa), "Against")}
        ${chip(rec(t.allPlay), "All-Play")}
        ${chip(Math.round(eff(t) * 100) + "%", "Lineup efficiency")}
        ${chip("$" + faabLeft(t), "FAAB left")}
        <details class="cp-more">
          <summary>More numbers</summary>
          <div class="cp-more__grid">
            ${chip(state.hasResults ? rec(t.home) : "–", "Home")}
            ${chip(state.hasResults ? rec(t.away) : "–", "Away")}
            ${chip(t.stdDev != null ? num(t.stdDev) : "–", "Std dev (consistency)")}
            ${chip(num(t.pp - t.pf), "Bench points left")}
            ${chip(rec(t.optimal), "Optimal-lineup record")}
            ${chip(state.hasResults ? t.robbed : "–", "Losses a better lineup wins")}
            ${chip("$" + ledger.paid, "FAAB spent")}
            ${ledger.traded ? chip(`${ledger.traded > 0 ? "+" : "−"}$${Math.abs(ledger.traded)}`, "FAAB traded") : ""}
          </div>
        </details>
      </div>
      <div class="cp-main">
        <div class="cp-col cp-col--pitch">
          <div class="formation">
            <div class="formation__label"><h4 class="subhead" style="margin:0">Starting XI</h4><b>${shape || "–"}</b></div>
            <div class="pitch" role="img" aria-label="${esc(t.name)} starting eleven in a ${shape} formation: ${esc(t.starters.map((pid) => pl(pid).n).join(", "))}">
              ${PITCH_LINES}
              ${row(lines.GK)}${row(lines.D)}${row(lines.M)}${row(lines.F)}
            </div>
            ${shapeHistory ? `<p class="formation__hist"><b>Formations used:</b> ${shapeHistory}</p>` : ""}
            <p class="formation__note">Formation as set in Sleeper. Red tag = projected points per 90 minutes (per game for players under 90 minutes this season).</p>
          </div>
          <details class="squad">
            <summary><h4>Squad (${t.players.length})</h4><span>Show all players</span></summary>
            <ul>${squad.map((pid) => {
              const p = pl(pid);
              const tag = reserve.has(pid) ? `<span class="tag inj">IR</span>`
                : p.i ? `<span class="tag inj">${esc(p.i)}</span>`
                : starters.has(pid) ? `<span class="tag xi">XI</span>` : `<span class="tag">Bench</span>`;
              const sp = state.seasonPts[pid];
              return `<li data-player="${esc(pid)}" data-name="${esc(p.n)}" role="button" tabindex="0"><span class="posb ${esc(p.p)}">${esc(p.p || "–")}</span>
                <span class="sq__photo" data-photo="${pid}" aria-hidden="true"></span>
                <span class="nm">${esc(p.n)}<small>${clubLogo(p.t)}${esc(p.c)}${sp != null ? ` · ${num(sp)} pts` : ""}${pj(pid) ? ` · ${pj(pid)}` : ""}</small></span>${tag}</li>`;
            }).join("")}</ul>
          </details>
          ${tacticsCard(t)}
          ${motmCard(t)}
          <section class="cp-card cp-card--rt"><h4 class="cp-card__title">Club record transfer</h4>
            ${rt ? `<div class="rt"><span class="rt__fee">$${rt.bid}</span><b>${plink(rt.pid, rt.name)}</b><small>${new Date(rt.when).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</small></div>`
                 : `<p class="dim">No waiver fees paid yet.</p>`}
          </section>
        </div>
        <div class="cp-col">
          ${derbyCard}
          <section class="cp-card"><h4 class="cp-card__title">Head-to-head</h4><ul class="cp-h2h">${h2hChips}</ul></section>
          ${t.nemesis || t.cupcake ? `<div class="nc">
            ${t.nemesis ? `<div class="nc__item nc__item--nem"><small>Nemesis</small>${crest(state.byRoster[t.nemesis.id])}<b>${clubById(t.nemesis.id)}</b><span>${rec(t.nemesis)}</span></div>` : ""}
            ${t.cupcake ? `<div class="nc__item nc__item--cup"><small>Cupcake</small>${crest(state.byRoster[t.cupcake.id])}<b>${clubById(t.cupcake.id)}</b><span>${rec(t.cupcake)}</span></div>` : ""}
          </div>` : ""}
          ${t.games.length ? `<section class="cp-card"><h4 class="cp-card__title">Season sparkline</h4>${sparklineSVG(t.games)}</section>` : ""}
          ${story ? `<section class="cp-card"><h4 class="cp-card__title">Season story</h4><ol class="cp-story">${story}</ol></section>` : ""}
          ${squadByClubCard(t)}
        </div>
      </div>`;
    el.hidden = false;
    attachDerbyVideos(el);
    // unfold the summary in (after the ticket rip)
    el.classList.remove("cp-enter"); void el.offsetWidth; el.classList.add("cp-enter");
    // sparkline: hover or tap a gameweek for the numbers
    const spark = $(".spark", el);
    if (spark) {
      const guide = $(".spark__guide", spark);
      const hot = (i) => {
        $$(".spark__dot", spark).forEach((d) => d.classList.toggle("is-hot", d.dataset.i === String(i)));
        const hit = i == null ? null : $(`.spark__hit[data-i="${i}"]`, spark);
        guide.setAttribute("visibility", hit ? "visible" : "hidden");
        if (hit) { guide.setAttribute("x1", hit.dataset.x); guide.setAttribute("x2", hit.dataset.x); }
      };
      bindTip(spark.parentNode, ".spark__hit", (h) => {
        const g = t.games[+h.dataset.i];
        hot(h.dataset.i);
        const opp = state.byRoster[g.opp];
        const res = g.res === "W" ? "Won" : g.res === "L" ? "Lost" : "Drew";
        return `<b>Gameweek ${g.week}</b><span>${res} vs ${opp ? club(opp) : "–"}</span><span>Scored <strong>${num(g.score, 2)}</strong> · conceded <strong>${num(g.oppScore, 2)}</strong></span>${Number.isFinite(g.best) ? `<span>Best possible <strong>${num(g.best, 2)}</strong> (${num(g.best - g.score, 2)} left on the bench)</span>` : ""}`;
      });
      spark.addEventListener("pointerleave", () => hot(null));
      spark.addEventListener("focusout", () => hot(null));
    }
    $(".cp__close", el).addEventListener("click", closeClub);
    $$(".tk").forEach((c) => { const on = +c.dataset.open === id; c.setAttribute("aria-pressed", String(on)); c.classList.toggle("is-torn", on); });
    history.replaceState(null, "", `#club-${id}`);
    if (scroll) el.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
    loadPhotos([...new Set([...t.starters, ...squad.filter((p) => !starters.has(p)), ...$$("[data-photo]", el).map((e) => e.dataset.photo)])], el);
  }
  function closeClub() {
    const el = $("#clubProfile");
    const open = $('.tk[aria-pressed="true"]');
    el.hidden = true;
    $$(".tk").forEach((c) => { c.setAttribute("aria-pressed", "false"); c.classList.remove("is-torn"); });
    history.replaceState(null, "", location.pathname);
    open && open.focus();
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-open]");
    if (!b) return;
    if (!$("#clubProfile")) { location.href = `clubs.html#club-${b.dataset.open}`; return; }
    if (b.classList.contains("tk") && b.getAttribute("aria-pressed") === "true") return closeClub();
    if (b.classList.contains("tk")) {
      if (b.classList.contains("is-ripping")) return;
      $$(".tk.is-torn").forEach((x) => x.classList.remove("is-torn"));
      if (reduceMotion()) { b.classList.add("is-torn"); openClub(+b.dataset.open, true); return; }
      // tug, tear the stub off along the perforation, then unfold the club summary
      b.classList.add("is-ripping");
      setTimeout(() => { b.classList.remove("is-ripping"); b.classList.add("is-torn"); openClub(+b.dataset.open, true); }, 640);
      return;
    }
    openClub(+b.dataset.open, true);
  });
  const ordinal = (n) => n + (["th", "st", "nd", "rd"][(n % 100 > 10 && n % 100 < 14) ? 0 : n % 10] || "th");

  // ---------- TRANSFERS ----------
  let feedFilter = "all";
  const IN = `<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1l5 6H8v4H4V7H1z"/></svg>`;
  const OUT = `<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 11L1 5h3V1h4v4h3z"/></svg>`;
  function txnSummary(tx) {
    const nm = (pid) => ({ pid, n: state.players[pid] ? state.players[pid].n : `Player ${pid}` });
    const adds = tx.adds || {}, drops = tx.drops || {};
    const teams = tx.roster_ids.map((id) => state.byRoster[id]).filter(Boolean);
    const main = teams[0];
    const perTeam = teams.map((t) => ({
      t,
      ins: Object.keys(adds).filter((p) => adds[p] === t.rosterId).map(nm),
      outs: Object.keys(drops).filter((p) => drops[p] === t.rosterId).map(nm),
    }));
    let head;
    if (tx.type === "trade") head = `${teams.map(club).join(" and ")} agree a deal`;
    else {
      const ins = perTeam[0] ? perTeam[0].ins : [];
      head = ins.length
        ? `${club(main)} ${tx.type === "waiver" ? "win the race for" : "snap up"} ${ins.map((x) => plink(x.pid, x.n)).join(", ")}`
        : `${club(main)} release ${(perTeam[0] ? perTeam[0].outs : []).map((x) => plink(x.pid, x.n)).join(", ")}`;
    }
    const moves = perTeam.map(({ t, ins, outs }) => [
      ...ins.map((x) => `<span class="in">${IN}<b>${plink(x.pid, x.n)}</b>${tx.type === "trade" ? ` → ${club(t)}` : " in"}</span>`),
      ...(tx.type === "trade" ? [] : outs.map((x) => `<span class="out">${OUT}<b>${plink(x.pid, x.n)}</b> out</span>`)),
    ].join("")).join("");
    return { head, moves, main };
  }
  function when(ms) {
    const s = (Date.now() - ms) / 1000;
    if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    if (s < 86400 * 7) return `${Math.round(s / 86400)}d ago`;
    return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  // feed grouped by gameweek; the newest gameweek starts open, the rest collapse
  let openLegs = null;
  const TYPE_LABEL = { waiver: "Waiver", free_agent: "Free agent", trade: "Trade" };
  function feedItem(tx, i) {
    const { head, moves, main } = txnSummary(tx);
    const bid = tx.settings && tx.settings.waiver_bid;
    return `<li class="feed__item" style="animation-delay:${Math.min(i, 8) * 40}ms">
      ${main ? crest(main) : ""}
      <div class="body"><span class="feed__type ${tx.type}">${TYPE_LABEL[tx.type] || tx.type}</span><div class="feed__head">${head}</div><div class="moves">${moves}</div></div>
      <div class="feed__side">${bid != null && tx.type === "waiver" ? `<div class="feed__fee">$${bid}<small>FAAB fee</small></div>` : ""}<div class="feed__when">${when(tx.status_updated || tx.created)}</div></div>
    </li>`;
  }
  function renderFeed() {
    const el = $("#gwGroups");
    if (!el) return;
    const list = state.txns.filter((t) => feedFilter === "all" || t.type === feedFilter);
    const legs = [...new Set(state.txns.map((t) => t.leg))].sort((a, b) => b - a);
    if (!openLegs) openLegs = new Set(legs.slice(0, 1));
    const groups = legs.map((leg) => ({ leg, items: list.filter((t) => t.leg === leg) })).filter((g) => g.items.length);
    el.innerHTML = groups.length ? groups.map((g) => {
      const fees = g.items.reduce((s, t) => s + ((t.type === "waiver" && t.settings && t.settings.waiver_bid) || 0), 0);
      const trades = g.items.filter((t) => t.type === "trade").length;
      return `<details class="gw" data-leg="${g.leg}"${openLegs.has(g.leg) ? " open" : ""}>
        <summary class="gw__sum">
          <span class="gw__title">Gameweek ${g.leg}</span>
          <span class="gw__meta"><b>${g.items.length}</b> move${g.items.length > 1 ? "s" : ""}${fees ? ` · <b>$${fees}</b> in fees` : ""}${trades ? ` · <b>${trades}</b> trade${trades > 1 ? "s" : ""}` : ""}</span>
          <svg class="gw__chev" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>
        </summary>
        <ol class="feed">${g.items.map(feedItem).join("")}</ol>
      </details>`;
    }).join("") : `<p class="empty">Quiet window. No ${feedFilter === "all" ? "" : feedFilter.replace("_", " ") + " "}moves yet.</p>`;
    $$(".gw", el).forEach((d) => d.addEventListener("toggle", () => {
      d.open ? openLegs.add(+d.dataset.leg) : openLegs.delete(+d.dataset.leg);
    }));
  }
  $$("#transfers-filters .chip").forEach((c) => c.addEventListener("click", () => {
    feedFilter = c.dataset.filter;
    $$("#transfers-filters .chip").forEach((x) => { x.classList.toggle("is-active", x === c); x.setAttribute("aria-pressed", String(x === c)); });
    renderFeed();
  }));

  // FAAB can be traded in this league, so a club can bid past the starting budget.
  // Sleeper's waiver_budget_used is net (bids + FAAB sent - FAAB received): right for the
  // balance, wrong for "spent". Winning bids and traded FAAB come from the transactions.
  function faabLedger() {
    const L = Object.fromEntries(state.teams.map((t) => [t.rosterId, { paid: 0, signings: 0, traded: 0 }]));
    for (const tx of state.txns) {
      const bid = tx.type === "waiver" && tx.settings && tx.settings.waiver_bid;
      if (bid && L[tx.roster_ids[0]]) { L[tx.roster_ids[0]].paid += bid; L[tx.roster_ids[0]].signings++; }
      for (const m of tx.waiver_budget || []) {
        if (L[m.sender]) L[m.sender].traded -= m.amount;
        if (L[m.receiver]) L[m.receiver].traded += m.amount;
      }
    }
    return L;
  }
  const faabBudget = () => (state.league.settings && state.league.settings.waiver_budget) || 0;
  const faabLeft = (t) => faabBudget() - t.faabUsed;

  // sidebar: FAAB left, biggest spenders, busiest clubs, window totals
  function renderMarket() {
    if (!$("#mkFaab")) return;
    const budget = (state.league.settings && state.league.settings.waiver_budget) || 0;
    const T = state.teams;
    const moves = {};
    state.txns.forEach((t) => t.roster_ids.forEach((id) => (moves[id] = (moves[id] || 0) + 1)));
    const ledger = faabLedger();
    const spent = T.reduce((s, t) => s + ledger[t.rosterId].paid, 0);
    const topBid = Math.max(0, ...state.txns.map((t) => (t.type === "waiver" && t.settings && t.settings.waiver_bid) || 0));
    const stat = (v, l) => `<div class="mk-stat"><b>${v}</b><small>${l}</small></div>`;
    $("#mkTotals").innerHTML = stat("$" + spent.toLocaleString(), "FAAB spent") + stat(state.txns.length, "Moves") +
      stat(state.txns.filter((t) => t.type === "trade").length, "Trades") + stat("$" + topBid, "Top bid");

    const bar = (t, value, max, label, extra = "") => `<li class="mk-row">
        ${crest(t)}<span class="mk-row__name">${club(t)}</span><span class="mk-row__val">${label}</span>
        <span class="mk-bar" aria-hidden="true"><span style="--w:${max ? Math.max(0, Math.min(1, value / max)) : 0}"></span></span>${extra}
      </li>`;
    const signed = (t) => `${ledger[t.rosterId].signings} paid signing${ledger[t.rosterId].signings === 1 ? "" : "s"}`;
    const traded = (t) => { const x = ledger[t.rosterId].traded; return x ? ` · ${x > 0 ? "+" : "−"}$${Math.abs(x)} via trades` : ""; };
    const maxLeft = Math.max(budget, ...T.map(faabLeft));
    $("#mkFaab").innerHTML = [...T].sort((a, b) => faabLeft(b) - faabLeft(a))
      .map((t) => bar(t, faabLeft(t), maxLeft, `$${faabLeft(t)} left`, traded(t) ? `<small class="mk-row__sub">${traded(t).slice(3)}</small>` : "")).join("");
    const maxSpend = Math.max(1, ...T.map((t) => ledger[t.rosterId].paid));
    $("#mkSpend").innerHTML = [...T].sort((a, b) => ledger[b.rosterId].paid - ledger[a.rosterId].paid).slice(0, 5)
      .map((t) => bar(t, ledger[t.rosterId].paid, maxSpend, `$${ledger[t.rosterId].paid}`, `<small class="mk-row__sub">${signed(t)}${traded(t)}</small>`)).join("");
    const maxMoves = Math.max(1, ...Object.values(moves));
    $("#mkBusy").innerHTML = [...T].sort((a, b) => (moves[b.rosterId] || 0) - (moves[a.rosterId] || 0)).slice(0, 5)
      .map((t) => bar(t, moves[t.rosterId] || 0, maxMoves, `${moves[t.rosterId] || 0} moves`)).join("");
    $("#mkBudget").textContent = `of $${budget}`;
  }

  function renderTicker() {
    if (!$("#ticker")) return;
    const items = state.txns.slice(0, 10).map((tx) => {
      const bid = tx.type === "waiver" && tx.settings && tx.settings.waiver_bid ? ` for $${tx.settings.waiver_bid}` : "";
      return txnSummary(tx).head + bid;
    });
    const leader = state.teams[0];
    if (leader) items.unshift(`${club(leader)} top the table on ${leader.w} wins`);
    const hot = streakLeader();
    if (hot) items.push(`${club(hot)} on a ${esc(hot.streak)} streak`);
    state.derbies.forEach((d) => items.push(`${esc(d.name)}: ${esc(derbyVerdict(d).text)}`));
    const nextCup = (state.cupRows || []).find((r) => r.week >= state.week && !r.played);
    if (nextCup) items.push(`McQueen Cup: ${esc(nextCup.round.replace(/s$/, ""))} ${nextCup.round === "Final" ? "" : nextCup.tie + " "}leg ${nextCup.leg} is the Gameweek ${nextCup.week} marquee`);
    // two identical copies so the -50% marquee loop is seamless; the copy is hidden from screen readers
    $("#ticker").innerHTML = items.map((s) => `<span>${s}</span>`).join("") + items.map((s) => `<span aria-hidden="true">${s}</span>`).join("");
    $("#ticker").style.setProperty("--marquee", Math.max(30, items.length * 7) + "s");
  }

  // ---------- HALL OF RECORDS ----------
  const ICONS = {
    trophy: '<path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>',
    target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
    bench: '<path d="M19 9V6a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v3"/><path d="M3 16a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5a2 2 0 0 0-4 0v1.5a.5.5 0 0 1-.5.5h-9a.5.5 0 0 1-.5-.5V11a2 2 0 0 0-4 0z"/><path d="M5 18v2"/><path d="M19 18v2"/>',
    rain: '<path d="M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 8.24"/><path d="M16 14v6"/><path d="M8 14v6"/><path d="M12 16v6"/>',
    spoon: '<ellipse cx="12" cy="6.5" rx="4" ry="4.5"/><path d="M12 11v11"/>',
    cash: '<rect width="20" height="12" x="2" y="6" rx="2"/><circle cx="12" cy="12" r="2"/><path d="M6 12h.01M18 12h.01"/>',
    pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
    flame: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
    swap: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
    zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
    swords: '<path d="M14.5 17.5 3 6V3h3l11.5 11.5"/><path d="m13 19 6-6"/><path d="m16 16 4 4"/><path d="m19 21 2-2"/>',
    trend: '<path d="M22 7 13.5 15.5 8.5 10.5 2 17"/><path d="M16 7h6v6"/>',
    down: '<path d="M22 17 13.5 8.5 8.5 13.5 2 7"/><path d="M16 17h6v-6"/>',
    scale: '<path d="M12 3v18"/><path d="M5 7h14"/><path d="M5 7 2 14a3 3 0 0 0 6 0Z"/><path d="M19 7l-3 7a3 3 0 0 0 6 0Z"/>',
    wave: '<path d="M2 12c2-4 4-4 6 0s4 4 6 0 4-4 6 0"/>',
    ruler: '<path d="M3 12h18"/><path d="M7 8v8M12 6v12M17 8v8"/>',
  };
  // record categories drive the scoreboard colours and filters
  const CATS = { glory: "Glory", shame: "Shame", market: "Transfer market", matchday: "Matchday" };
  // Every record is a ranked list: the holder plus the next five closest. An entry tied to one match carries
  // { week, home, away } so it opens that match's team sheets.
  function renderRecords() {
    if (!$("#recRows")) return;
    const T = state.teams;
    const cards = [];
    const add = (cat, tone, icon, title, blurb, entries) => {
      const list = (entries || []).filter(Boolean).slice(0, 6);
      if (list.length) cards.push({ cat, tone, icon, title, blurb, entries: list, who: [].concat(list[0].who), val: list[0].val });
    };
    const rank = (items, f, dir = -1) => [...items].sort((a, b) => (f(b) - f(a)) * -dir);   // dir -1 = biggest first
    const teamEntry = (t, val, sub = "") => ({ who: [t], val, sub });

    // --- season-long, from Sleeper ---
    add("glory", "gold", "trophy", "Golden Boot", "Most points scored this season.", rank(T, (t) => t.pf).map((t) => teamEntry(t, num(t.pf), `${t.w}-${t.d}-${t.l}`)));
    add("glory", "cyan", "target", "Tactical Genius", "Best lineup efficiency: points scored against the best possible XI.", rank(T, eff).map((t) => teamEntry(t, Math.round(eff(t) * 100) + "%", `${num(t.pf)} of ${num(t.pp)} possible`)));
    add("shame", "pink", "bench", "Tinkerman Award", "Most points left on the bench this season. Rotate less.", rank(T, (t) => t.pp - t.pf).map((t) => teamEntry(t, num(t.pp - t.pf), `${Math.round(eff(t) * 100)}% efficiency`)));
    add("shame", "pink", "rain", "Hard Luck FC", "Most points conceded. Opponents always turn up against them.", rank(T, (t) => t.pa).map((t) => teamEntry(t, num(t.pa), `${t.w}-${t.d}-${t.l}`)));

    const startWk = (state.league.settings && state.league.settings.start_week) || 1;
    const runs = T.flatMap((t) => streakRuns(t, startWk).map((r) => ({ t, ...r })));
    const wkTxt = (r) => (r.start === r.end ? `Gameweek ${r.start}` : `Gameweeks ${r.start}–${r.end}`);
    const streak = (type) => rank(runs.filter((r) => r.type === type), (r) => r.len).map((r) => ({ who: [r.t], val: `${r.len} games`, sub: wkTxt(r) }));
    add("glory", "green", "trend", "Longest Winning Streak", "The most wins in a row.", streak("W"));
    add("shame", "pink", "down", "Longest Losing Streak", "The most defeats in a row.", streak("L"));
    const cur = (t) => (t.streak && t.streak.endsWith("W") ? parseInt(t.streak, 10) : 0);
    add("glory", "green", "flame", "In Form", "Longest current winning run.", rank(T.filter((t) => cur(t) > 0), cur).map((t) => teamEntry(t, t.streak, `${t.w}-${t.d}-${t.l}`)));
    add("shame", "pink", "spoon", "Wooden Spoon", "Bottom of the table. Plenty of season left, maybe.", [...T].reverse().map((t) => teamEntry(t, `${t.w}-${t.l}`, `${ordinal(t.pos)} · ${num(t.pf)} pts`)));

    const ledger = faabLedger();
    add("market", "gold", "cash", "Chequebook Manager", "Most FAAB paid in winning bids.", rank(T, (t) => ledger[t.rosterId].paid).filter((t) => ledger[t.rosterId].paid > 0)
      .map((t) => teamEntry(t, "$" + ledger[t.rosterId].paid, `${ledger[t.rosterId].signings} paid signing${ledger[t.rosterId].signings === 1 ? "" : "s"}`)));
    const bids = state.txns.filter((t) => t.type === "waiver" && t.settings && t.settings.waiver_bid);
    add("market", "gold", "pen", "Record Signing", "The most expensive signings of the season.", rank(bids, (t) => t.settings.waiver_bid).map((tx) => {
      const pid = Object.keys(tx.adds || {})[0], pl = state.players[pid];
      return { who: [state.byRoster[tx.roster_ids[0]]].filter(Boolean), val: "$" + tx.settings.waiver_bid, sub: pl ? plink(pid, pl.n) : "A mystery man" };
    }).filter((e) => e.who.length));
    const counts = {};
    state.txns.forEach((t) => t.roster_ids.forEach((id) => (counts[id] = (counts[id] || 0) + 1)));
    add("market", "cyan", "swap", "Super Agent", "Most active in the market. Never met a free agent they didn't like.",
      rank(T.filter((t) => counts[t.rosterId]), (t) => counts[t.rosterId]).map((t) => teamEntry(t, counts[t.rosterId] + " moves")));

    // --- from logged matchups (and lineups for the individual records) ---
    if (state.hasResults) {
      const M = state.results.map((m) => { const hw = m.homePts >= m.awayPts;
        return { ...m, win: hw ? m.home : m.away, loss: hw ? m.away : m.home, wp: Math.max(m.homePts, m.awayPts), lp: Math.min(m.homePts, m.awayPts) }; });
      const ref = (m) => ({ week: m.week, home: m.home, away: m.away });
      const gameTxt = (m) => `${teamName(m.win)} ${num(m.wp)}–${num(m.lp)} ${teamName(m.loss)} · GW${m.week}`;
      const byM = (m, val) => ({ who: [state.byRoster[m.win]], val, sub: esc(gameTxt(m)), match: ref(m) });
      // one row per club per gameweek
      const S = M.flatMap((m) => [[m.home, m.homePts, m.awayPts, m.homeBest], [m.away, m.awayPts, m.homePts, m.awayBest]]
        .map(([id, sc, op, best]) => ({ id, t: state.byRoster[id], s: sc, op, best, week: m.week, m })));
      const sTxt = (x) => `${x.s >= x.op ? "beat" : "lost to"} ${teamName(x.m.win === x.id ? x.m.loss : x.m.win)} ${num(x.s)}–${num(x.op)} · GW${x.week}`;
      const byS = (x, val) => ({ who: [x.t], val, sub: esc(sTxt(x)), match: ref(x.m) });

      add("glory", "green", "zap", "Highest Score of the Season", "The biggest single-gameweek totals.", rank(S, (x) => x.s).map((x) => byS(x, num(x.s))));
      add("shame", "pink", "rain", "Lowest Score of the Season", "The smallest single-gameweek totals.", rank(S, (x) => x.s, 1).map((x) => byS(x, num(x.s))));
      add("shame", "pink", "down", "Highest Losing Score", "Scored big and still lost.", rank(S.filter((x) => x.s < x.op), (x) => x.s).map((x) => byS(x, num(x.s))));
      add("matchday", "pink", "swords", "Biggest Blowout", "The widest winning margins.", rank(M, (m) => m.wp - m.lp).map((m) => byM(m, "+" + num(m.wp - m.lp))));
      add("matchday", "cyan", "ruler", "Closest Game", "The narrowest margins.", rank(M, (m) => m.wp - m.lp, 1).map((m) => byM(m, num(m.wp - m.lp))));
      add("matchday", "gold", "pen", "Lowest Winning Score", "Won it anyway.", rank(M, (m) => m.wp, 1).map((m) => byM(m, num(m.wp))));
      add("matchday", "green", "flame", "Highest Scoring Matchup", "Both sides together.", rank(M, (m) => m.wp + m.lp).map((m) => byM(m, num(m.wp + m.lp))));
      add("matchday", "pink", "rain", "Lowest Scoring Matchup", "Both sides together.", rank(M, (m) => m.wp + m.lp, 1).map((m) => byM(m, num(m.wp + m.lp))));

      // weekly highs and lows, 100-point weeks
      const weeks = [...new Set(S.map((x) => x.week))];
      const tally = (pick) => { const c = {}; weeks.forEach((w) => { const xs = S.filter((x) => x.week === w); pick(xs).forEach((x) => (c[x.id] = (c[x.id] || 0) + 1)); }); return c; };
      const tops = tally((xs) => { const v = Math.max(...xs.map((x) => x.s)); return xs.filter((x) => x.s === v); });
      const lows = tally((xs) => { const v = Math.min(...xs.map((x) => x.s)); return xs.filter((x) => x.s === v); });
      const hundred = {}; S.forEach((x) => { if (x.s >= 100) hundred[x.id] = (hundred[x.id] || 0) + 1; });
      const countRec = (c, unit) => rank(T.filter((t) => c[t.rosterId]), (t) => c[t.rosterId]).map((t) => teamEntry(t, `${c[t.rosterId]} ${unit}${c[t.rosterId] === 1 ? "" : "s"}`, `${t.w}-${t.d}-${t.l}`));
      add("glory", "gold", "trophy", "Top of the Week", "Most gameweeks with the league's highest score.", countRec(tops, "week"));
      add("shame", "pink", "spoon", "Bottom of the Week", "Most gameweeks with the league's lowest score.", countRec(lows, "week"));
      add("glory", "green", "zap", "Century Club", "Most 100-point gameweeks.", countRec(hundred, "time"));
      const apPct = (t) => (t.allPlay ? t.allPlay.w / Math.max(1, t.allPlay.w + t.allPlay.l + t.allPlay.d) : 0);
      add("glory", "cyan", "scale", "Best All-Play Record", "The record if every club played every other club every gameweek.",
        rank(T.filter((t) => t.allPlay), apPct).map((t) => teamEntry(t, `${t.allPlay.w}-${t.allPlay.l}`, `${Math.round(apPct(t) * 100)}% · actual ${t.w}-${t.l}`)));
      const med = weekMedians();
      const lucky = {}; S.forEach((x) => { if (x.s > x.op && x.s < med[x.week]) lucky[x.id] = (lucky[x.id] || 0) + 1; });
      add("matchday", "gold", "pen", "Lucky Escapes", "Wins while scoring below that gameweek's median.", countRec(lucky, "win"));

      const sd = T.filter((t) => t.stdDev != null);
      add("glory", "cyan", "scale", "Most Consistent Scorer", "Smallest week-to-week swings (standard deviation).", rank(sd, (t) => t.stdDev, 1).map((t) => teamEntry(t, num(t.stdDev) + " sd")));
      add("shame", "pink", "wave", "Most Inconsistent Scorer", "Biggest week-to-week swings (standard deviation).", rank(sd, (t) => t.stdDev).map((t) => teamEntry(t, num(t.stdDev) + " sd")));

      const withBest = S.filter((x) => Number.isFinite(x.best));
      add("shame", "pink", "bench", "Costliest Bench Blunder", "The most points left on the bench in one gameweek.",
        rank(withBest, (x) => x.best - x.s).map((x) => ({ who: [x.t], val: num(x.best - x.s), sub: esc(`Scored ${num(x.s)} with ${num(x.best)} available · GW${x.week}`), match: ref(x.m) })));
      add("glory", "cyan", "target", "Perfect Lineups", "Gameweeks where the XI picked was the best one available.",
        countRec(withBest.reduce((c, x) => { if (x.best - x.s < 0.01) c[x.id] = (c[x.id] || 0) + 1; return c; }, {}), "week"));
      add("shame", "pink", "down", "Robbed by the Bench", "Defeats that the best possible lineup would have won.",
        rank(T.filter((t) => t.robbed > 0), (t) => t.robbed).map((t) => teamEntry(t, `${t.robbed} loss${t.robbed > 1 ? "es" : ""}`)));

      // individual performances, from the logged starting XIs and benches
      const logged = new Set(M.map((m) => m.week));   // finished gameweeks only, not one still being played
      const L = (state.lineups || []).map((r) => ({ r, pts: +r.pts || 0, week: +r.week, id: rosterOf(r.manager) })).filter((x) => state.byRoster[x.id] && logged.has(x.week));
      const mOf = (x) => M.find((m) => m.week === x.week && (m.home === x.id || m.away === x.id));
      const pEntry = (x) => { const m = mOf(x); return { who: [state.byRoster[x.id]], val: num(x.pts), sub: `${plink(x.r.player_id, x.r.player)} · GW${x.week}${x.r.slot === "BN" ? " · on the bench" : ""}`, match: m ? ref(m) : null }; };
      const xi = L.filter((x) => x.r.slot !== "BN"), bn = L.filter((x) => x.r.slot === "BN");
      add("glory", "gold", "zap", "Best Individual Performance", "The biggest single-gameweek scores by a starter.", rank(xi, (x) => x.pts).map(pEntry));
      add("shame", "pink", "rain", "Worst Individual Performance", "The lowest single-gameweek scores by a starter.", rank(xi, (x) => x.pts, 1).map(pEntry));
      add("shame", "pink", "bench", "Biggest Bench Haul", "The most points scored by one player sitting on the bench.", rank(bn, (x) => x.pts).map(pEntry));
    }

    // ---- render as a stadium scoreboard: a spotlight plus a split-flap board ----
    recState.cards = cards;
    recState.rows = cards;
    renderRecordRows();
    setSpot(recState.spot < cards.length ? recState.spot : 0, false);
  }

  // --- split-flap tiles ---
  const FLAP_DIGITS = "0123456789", FLAP_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  function flaps(text) {
    return `<span class="flaps" aria-hidden="true">${String(text).toUpperCase().split("").map((ch) =>
      ch === " " ? `<span class="flap flap--gap"></span>` : `<span class="flap" data-c="${esc(ch)}">${esc(ch)}</span>`).join("")}</span>`;
  }
  // each tile cycles through random characters, then lands on its own, left to right
  function spinFlaps(root, delay = 0) {
    if (reduceMotion()) return;
    $$(".flap[data-c]", root).forEach((tile, i) => {
      const final = tile.dataset.c;
      const pool = /\d/.test(final) ? FLAP_DIGITS : /[A-Z]/.test(final) ? FLAP_LETTERS : null;
      if (!pool) return;
      clearTimeout(tile._t);
      let n = 5 + i * 2;
      tile.classList.add("is-spin");
      const tick = () => {
        if (n-- <= 0) { tile.textContent = final; tile.classList.remove("is-spin"); tile.classList.add("is-land"); setTimeout(() => tile.classList.remove("is-land"), 250); return; }
        tile.textContent = pool[(Math.random() * pool.length) | 0];
        tile._t = setTimeout(tick, 42);
      };
      tile._t = setTimeout(tick, delay + i * 28);
    });
  }

  const recState = { cards: [], rows: [], spot: 0, filter: "all" };
  const who = (c) => [...new Set(c.who)];
  function renderRecordRows() {
    const el = $("#recRows");
    if (!el) return;
    const rows = recState.rows.filter((r) => recState.filter === "all" || r.cat === recState.filter);
    el.innerHTML = rows.map((r) => r.locked
      ? `<li class="rec-row is-locked cat-${r.cat}">
          <span class="rec-row__light" aria-hidden="true"></span>
          <span class="rec-row__title">${esc(r.title)}</span>
          <span class="rec-row__who"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>Needs matchups</span>
          <span class="rec-row__val">${flaps("---")}</span>
        </li>`
      : `<li><button type="button" class="rec-row cat-${r.cat}${recState.cards.indexOf(r) === recState.spot ? " is-on" : ""}" data-i="${recState.cards.indexOf(r)}" aria-label="${esc(r.title)}: ${esc(who(r).map((t) => t.name).join(" and "))}, ${esc(r.val)}. Show in spotlight">
          <span class="rec-row__light" aria-hidden="true"></span>
          <span class="rec-row__title">${esc(r.title)}</span>
          <span class="rec-row__who">${who(r).slice(0, 2).map((t) => crest(t)).join("")}<span>${who(r).map(club).join(" & ")}</span></span>
          <span class="rec-row__val">${flaps(r.val)}</span>
        </button></li>`).join("");
    if (el.dataset.seen) $$(".rec-row", el).forEach((row, i) => spinFlaps(row, i * 70));
  }
  function setSpot(i, manual) {
    const spot = $("#recSpot");
    if (!spot || !recState.cards.length) return;
    recState.spot = (i + recState.cards.length) % recState.cards.length;
    const c = recState.cards[recState.spot];
    spot.dataset.cat = c.cat;
    $("#spotCat").textContent = CATS[c.cat];
    $("#spotTitle").textContent = c.title;
    $("#spotVal").innerHTML = flaps(c.val);
    $("#spotVal").setAttribute("aria-label", c.val);
    $("#spotWho").innerHTML = who(c).slice(0, 3).map((t) => crest(t, "lg")).join("") + `<b>${who(c).map(club).join(" & ")}</b>`;
    $("#spotBlurb").textContent = c.blurb;
    $("#spotRank").innerHTML = c.entries.map((e, i) => {
      const inner = `<span class="rec-rank__n">${i + 1}</span><span class="rec-rank__who">${e.who.slice(0, 2).map((t) => crest(t)).join("")}<span><b>${e.who.map(club).join(" & ")}</b>${e.sub ? `<small>${e.sub}</small>` : ""}</span></span><span class="rec-rank__val">${esc(e.val)}</span>`;
      return `<li class="${i === 0 ? "is-holder" : ""}">${e.match ? `<button type="button" class="rec-rank__row" data-match="${e.match.week}|${e.match.home}|${e.match.away}" title="Open the match">${inner}<span class="rec-rank__go" aria-hidden="true">›</span></button>` : `<div class="rec-rank__row">${inner}</div>`}</li>`;
    }).join("");
    $("#spotCount").textContent = `${recState.spot + 1} / ${recState.cards.length}`;
    $("#spotIcon").innerHTML = ICONS[c.icon] || "";
    spot.setAttribute("aria-live", manual ? "polite" : "off");
    const body = $(".rec-spot__body", spot);
    body.classList.remove("is-in"); void body.offsetWidth; body.classList.add("is-in");
    spinFlaps($("#spotVal"));
    $$(".rec-row[data-i]").forEach((r) => r.classList.toggle("is-on", +r.dataset.i === recState.spot));
  }
  function bindRecords() {
    const spot = $("#recSpot");
    if (!spot) return;
    $("#spotPrev").addEventListener("click", () => setSpot(recState.spot - 1, true));
    $("#spotNext").addEventListener("click", () => setSpot(recState.spot + 1, true));
    // an entry tied to a match opens that match's team sheets
    spot.addEventListener("click", (e) => {
      const m = e.target.closest("[data-match]");
      if (!m) return;
      const [w, h, a] = m.dataset.match.split("|").map(Number);
      openMatch(w, h, a);
    });
    $("#recRows").addEventListener("click", (e) => {
      const row = e.target.closest(".rec-row[data-i]");
      if (!row) return;
      setSpot(+row.dataset.i, true);
      const r = spot.getBoundingClientRect();
      if (r.top < 0 || r.bottom > innerHeight) spot.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "center" });
    });
    $$("#recFilters .chip").forEach((c) => c.addEventListener("click", () => {
      recState.filter = c.dataset.filter;
      $$("#recFilters .chip").forEach((x) => { x.classList.toggle("is-active", x === c); x.setAttribute("aria-pressed", String(x === c)); });
      renderRecordRows();
    }));
    // flip the whole board the first time it scrolls into view
    new IntersectionObserver(([e], io) => {
      if (!e.isIntersecting) return;
      $("#recRows").dataset.seen = "1";
      $$(".rec-row", $("#recRows")).forEach((row, i) => spinFlaps(row, i * 70));
      io.disconnect();
    }, { threshold: 0.15 }).observe($("#recRows"));
  }
  bindRecords();

  // one league match: score, man of the match and both team sheets (opened from the Hall of Records)
  const matchView = { week: 0, home: 0, away: 0 };
  function openMatch(week, home, away) {
    Object.assign(matchView, { week, home, away });
    let dlg = $("#matchDlg");
    if (!dlg) {
      document.body.insertAdjacentHTML("beforeend", `<dialog class="pd tie-dlg" id="matchDlg" aria-labelledby="matchDlgTitle"><button type="button" class="pd__close" aria-label="Close">×</button><div id="matchDlgBody"></div></dialog>`);
      dlg = $("#matchDlg");
      dlg.addEventListener("click", (e) => { if (e.target === dlg || e.target.closest(".pd__close")) dlg.close(); });
    }
    renderMatchDlg();
    if (!dlg.open) dlg.showModal();
  }
  function renderMatchDlg() {
    const body = $("#matchDlgBody"), { week, home, away } = matchView;
    const m = state.results.find((x) => x.week === week && x.home === home && x.away === away);
    if (!body || !m) return;
    const A = state.byRoster[home], B = state.byRoster[away], sa = squadFor(home, week), sb = squadFor(away, week);
    const win = m.homePts >= m.awayPts ? sa : sb;
    const motm = win.xi.length ? win.xi.reduce((x, y) => (y.pts > x.pts ? y : x)) : null;
    body.innerHTML = `
      <header class="tie-head">
        <p class="eyebrow">Gameweek ${week}</p>
        <h2 class="visually-hidden" id="matchDlgTitle">${esc(A.name)} v ${esc(B.name)}</h2>
        <div class="tie-head__clubs">
          <span class="tie-head__club${m.homePts > m.awayPts ? " is-win" : ""}">${crest(A, "lg")}<b>${club(A)}</b></span>
          <span class="tie-head__agg"><b>${num(m.homePts)}</b><i>–</i><b>${num(m.awayPts)}</b><small>final</small></span>
          <span class="tie-head__club${m.awayPts > m.homePts ? " is-win" : ""}">${crest(B, "lg")}<b>${club(B)}</b></span>
        </div>
      </header>
      ${motm ? `<p class="mu-card__motm"><span>Man of the match</span> ${plink(motm.pid, motm.name)} <b>${num(motm.pts)}</b></p>` : ""}
      ${sa.xi.length || sb.xi.length ? `<div class="mu-sheets"><section class="mu-sheet" aria-label="${esc(A.name)} team sheet">${renderSheet(sa, motm)}</section><section class="mu-sheet" aria-label="${esc(B.name)} team sheet">${renderSheet(sb, motm)}</section></div>`
        : `<p class="mu-card__none">Starting XIs for this gameweek aren't logged.</p>`}`;
    loadPhotos($$("[data-photo]", body).map((e) => e.dataset.photo), body);
    needPlOpp([week], renderMatchDlg);
  }

  // ---------- McQUEEN CUP ----------
  // made-up draw and scores for the local preview (cup.html?mockcup); every leg "played"
  function mockCupRows() {
    const T = (u) => rosterOf(u), rows = [];
    const real = [...new Set(state.results.map((m) => m.week))].sort((x, y) => x - y);
    let n = 0;
    const stand = () => real[n++ % real.length];   // the real gameweek a made-up leg borrows its scores and XIs from
    const play = (round, tie, weeks, a, b) => {
      const legs = weeks.map((week, i) => { const lw = stand(); return { round, leg: i + 1, week, tie, a, b, aPts: weekScore(a, lw) || 0, bPts: weekScore(b, lw) || 0, played: true, lineupWeek: lw }; });
      rows.push(...legs);
      const ta = legs.reduce((t, l) => t + l.aPts, 0), tb = legs.reduce((t, l) => t + l.bPts, 0);
      return ta >= tb ? a : b;
    };
    const qf = [["austinclifton", "KingAbes", [19, 25]], ["treyclif3", "GlenM22", [20, 26]], ["officialmaje", "BottomCap", [22, 28]], ["nicog01", "nictrn", [23, 29]]]
      .map(([a, b, w], i) => play("Quarterfinals", i + 1, w, T(a), T(b)));
    const sf = [play("Semifinals", 1, [31, 34], qf[0], qf[1]), play("Semifinals", 2, [32, 35], qf[2], qf[3])];
    play("Final", 1, [37, 38], sf[0], sf[1]);
    return rows.sort((x, y) => x.week - y.week);
  }
  const ROUND_BY_TIES = { 8: "Round of 16", 4: "Quarterfinals", 2: "Semifinals", 1: "Final" };
  function buildCup() {
    const rows = state.cupRows || [];
    const levels = [];
    for (let ties = state.teams.length / 2; ties >= 1; ties /= 2) {
      const name = ROUND_BY_TIES[ties] || `Round of ${ties * 2}`;
      const mine = rows.filter((r) => r.round === name);
      const drawn = mine.filter((r) => state.byRoster[r.a] && state.byRoster[r.b]);
      const sched = mine.filter((r) => !(state.byRoster[r.a] && state.byRoster[r.b]));
      const map = new Map();
      drawn.forEach((r) => {
        const key = [r.a, r.b].sort((x, y) => x - y).join("-");
        if (!map.has(key)) map.set(key, { ids: [r.a, r.b], legs: [] });
        map.get(key).legs.push(r);
      });
      const real = [...map.values()].map((t) => {
        t.legs.sort((x, y) => x.leg - y.leg);
        const agg = { [t.ids[0]]: 0, [t.ids[1]]: 0 };
        const played = t.legs.filter((l) => l.played !== false);
        played.forEach((l) => { agg[l.a] += Number(l.aPts) || 0; agg[l.b] += Number(l.bPts) || 0; });
        const complete = played.length >= 2;
        const [a, b] = t.ids;
        const winner = complete && agg[a] !== agg[b] ? (agg[a] > agg[b] ? a : b) : null;
        return { real: true, ids: t.ids, legs: t.legs, agg, complete, winner };
      });
      const tbd = Array.from({ length: Math.max(0, ties - real.length) }, (_, i) => {
        const weeks = {};
        sched.forEach((r) => { const byLeg = sched.filter((x) => x.leg === r.leg); if (byLeg[i] && byLeg[i].week) weeks[r.leg] = byLeg[i].week; });
        // mid-draw: a tie with one club drawn so far shows that club against TBD
        const l1 = sched.filter((x) => x.leg === 1)[i];
        const known = l1 ? [l1.a, l1.b].map((id) => (state.byRoster[id] ? id : null)) : [null, null];
        return { real: false, weeks, known };
      });
      real.forEach((t, i) => (t.key = `${(ROUND_SHORT[name] || name).toLowerCase().replace(/\s+/g, "")}${i + 1}`));
      levels.push({ name, ties: [...real, ...tbd] });
    }
    levels.forEach((lv) => lv.ties.forEach((t) => {
      if (!t.real) return;
      t.ids.forEach((id) => {
        const opp = t.ids.find((x) => x !== id);
        const team = state.byRoster[id];
        if (team) team.cupStatus = { round: lv.name, opp, result: !t.complete ? "pending" : t.winner === id ? "won" : "lost" };
      });
    }));
    return levels;
  }
  // the McQueen Cup itself (media/mcqueen-cup.png, background removed); a glint sweeps across it
  const CUP_IMG = "media/mcqueen-cup.png";
  const LEAGUE_IMG = "media/league-trophy.png";   // the Mater League trophy (background removed)
  const TROPHY = `<span class="final-trophy" aria-hidden="true"><img src="${CUP_IMG}" alt="" width="289" height="497"></span>`;

  function tieCard(t) {
    const CHECK = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7"/></svg>`;
    if (!t.real) {
      const wk = Object.keys(t.weeks).sort().map((l) => `Leg ${l} · GW ${t.weeks[l]}`).join(" · ");
      const row = (id) => id ? `<div class="tie__row">${crest(state.byRoster[id])}<span class="tie__name">${clubById(id)}</span><span class="tie__agg">–</span></div>`
        : `<div class="tie__row"><span class="tie__crest"></span><span class="tie__name">TBD</span><span class="tie__agg">–</span></div>`;
      return `<div class="tie tie--tbd">${row((t.known || [])[0])}
        ${row((t.known || [])[1])}
        <p class="tie__meta">${wk || "Awaiting random draw"}</p></div>`;
    }
    const legs = t.legs.map((l) => (l.played === false
      ? `Leg ${l.leg}${l.week ? ` · GW ${l.week}` : ""}`
      : `Leg ${l.leg}: ${num(l.aPts)}–${num(l.bPts)}`)).join(" · ");
    const meta = t.complete ? (t.winner ? `Won on aggregate · ${legs}` : `Level on aggregate · ${legs}`)
      : t.legs.length < 2 ? `${legs} · Leg 2 to come` : legs;
    return `<div class="tie tie--open" role="button" tabindex="0" data-tie="${esc(t.key || "")}" aria-label="Open ${esc(clubText(state.byRoster[t.ids[0]]))} v ${esc(clubText(state.byRoster[t.ids[1]]))}: both legs and lineups">${t.ids.map((id) => `<div class="tie__row ${t.winner === id ? "is-win" : t.winner ? "is-out" : ""}">
        ${crest(state.byRoster[id])}<span class="tie__name">${clubById(id)}${t.winner === id ? `<span class="visually-hidden"> (through)</span>` : ""}</span>
        <span class="tie__agg">${num(t.agg[id])}</span>${t.winner === id ? CHECK : ""}</div>`).join("")}
      <p class="tie__meta">${meta}</p></div>`;
  }
  // ---- cup calendar: every marquee leg, gameweek by gameweek ----
  const ROUND_SHORT = { Quarterfinals: "QF", Semifinals: "SF", Final: "Final" };
  // every club that could still come out of tie i in bracket level L (just the winner once it's decided)
  function cupCandidates(L, i) {
    const t = ((state.cupLevels || [])[L] || { ties: [] }).ties[i];
    if (!t) return [];
    if (t.real) return t.winner ? [t.winner] : [...t.ids];
    if (L === 0) return [];
    return [...cupCandidates(L - 1, i * 2), ...cupCandidates(L - 1, i * 2 + 1)];
  }
  function renderCupCalendar() {
    const el = $("#cupCal");
    if (!el) return;
    const rows = [...(state.cupRows || [])].sort((x, y) => x.week - y.week);
    const next = rows.find((r) => !r.played && r.week >= state.week);
    el.innerHTML = rows.map((r) => {
      const label = r.round === "Final" ? `Final · Leg ${r.leg}` : `${ROUND_SHORT[r.round] || r.round}${r.tie} · Leg ${r.leg}`;
      // a later-round slot not settled yet: the clubs who could still fill it, from the ties that feed it
      const maybe = (pos) => {
        const L = (state.cupLevels || []).findIndex((lv) => lv.name === r.round);
        if (L < 1) return null;
        const feeder = state.cupLevels[L - 1].ties[(r.tie - 1) * 2 + pos];
        const ids = cupCandidates(L - 1, (r.tie - 1) * 2 + pos);
        if (!feeder || !ids.length) return null;
        const label = `Winner of ${(ROUND_SHORT[state.cupLevels[L - 1].name] || state.cupLevels[L - 1].name)}${(r.tie - 1) * 2 + pos + 1}`;
        return `<span class="cal__club is-maybe" title="${esc(ids.map((id) => clubText(state.byRoster[id])).join(" or "))}"><span class="cal__crests">${ids.map((id) => crest(state.byRoster[id])).join(`<i aria-hidden="true">/</i>`)}</span><b>${label}</b></span>`;
      };
      const side = (id, pts, won, pos) => id
        ? `<span class="cal__club${won ? " is-win" : ""}">${crest(state.byRoster[id])}<b>${clubById(id)}</b>${r.played ? `<em>${num(pts)}</em>` : ""}</span>`
        : maybe(pos) || `<span class="cal__club is-tbd"><span class="tie__crest"></span><b>To be drawn</b></span>`;
      const status = r.played ? "Played" : r === next ? "Next up" : r.week < state.week ? "Awaiting score" : "Upcoming";
      return `<li class="cal__row${r === next ? " is-next" : ""}${r.played ? " is-played" : ""}">
        <span class="cal__gw"><small>Gameweek</small><b>${r.week}</b></span>
        <span class="cal__label">${label}<small>${status}</small></span>
        <span class="cal__match">${side(r.a, r.aPts, r.played && r.aPts > r.bPts, 0)}<i>vs</i>${side(r.b, r.bPts, r.played && r.bPts > r.aPts, 1)}</span>
      </li>`;
    }).join("");
  }

  // ---- an upcoming leg: a club's current Sleeper XI and bench, projected by the site's player model ----
  let tieModelP = null;
  function needTieModel() {
    if (state.model || tieModelP) return;
    tieModelP = fetch("data/model.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).then((m) => { if (m) { state.model = m; renderTie(); } }).catch(() => {});
  }
  function upcomingSquad(id, week) {
    const t = state.byRoster[id];
    if (!t) return { xi: [], bench: [] };
    const m = state.model;
    const proj = (pid) => { const x = m && m.players && m.players[pid]; const i = m ? week - m.nextGw : -1; return x && x.w && i >= 0 && i < x.w.length ? x.w[i] : null; };
    const row = (pid, slot) => ({ pid, name: (state.players[pid] || {}).n || `Player ${pid}`, slot, pts: null, proj: proj(pid), min: 0, week, upcoming: true });
    const f = formationFor(t, state.week);
    const lines = lineUp(t, f && f.f);
    const xi = Object.entries(lines).flatMap(([ln, ps]) => ps.map((p) => row(p.id, LINE_SLOT[ln] || "MID")))
      .sort((x, y) => SLOT_ORDER.indexOf(x.slot) - SLOT_ORDER.indexOf(y.slot));
    const bench = t.players.filter((pid) => !t.starters.includes(pid)).map((pid) => row(pid, "BN")).sort((x, y) => (y.proj || 0) - (x.proj || 0));
    return { xi, bench };
  }

  // ---- tie sheet: tap a tie for both legs, both lineups, and who carried it ----
  const tieView = { key: null, view: "1", sort: "total", dir: -1 };
  function tieByKey(key) { for (const lv of state.cupLevels || []) for (const t of lv.ties) if (t.real && t.key === key) return { t, round: lv.name }; return null; }
  function openTie(key) {
    const hit = tieByKey(key);
    if (!hit) return;
    let dlg = $("#tieDlg");
    if (!dlg) {
      document.body.insertAdjacentHTML("beforeend", `<dialog class="pd tie-dlg" id="tieDlg" aria-labelledby="tieDlgTitle"><button type="button" class="pd__close" aria-label="Close">×</button><div id="tieDlgBody"></div></dialog>`);
      dlg = $("#tieDlg");
      dlg.addEventListener("click", (e) => {
        if (e.target === dlg || e.target.closest(".pd__close")) { dlg.close(); return; }
        const v = e.target.closest("[data-tieview]");
        if (v) { tieView.view = v.dataset.tieview; renderTie(); return; }
        const so = e.target.closest("[data-tiesort]");
        if (so) { const k = so.dataset.tiesort; tieView.dir = tieView.sort === k ? -tieView.dir : (k === "name" ? 1 : -1); tieView.sort = k; renderTie(); }
      });
      dlg.addEventListener("close", () => { if (location.hash.startsWith("#tie-")) history.replaceState(null, "", location.pathname + location.search); });
    }
    tieView.key = key;
    const played = hit.t.legs.filter((l) => l.played !== false);
    tieView.view = played.length ? String(played[played.length - 1].leg) : "1";
    renderTie();
    if (!dlg.open) dlg.showModal();
    history.replaceState(null, "", `${location.pathname}${location.search}#tie-${key}`);
  }
  function renderTie() {
    const hit = tieByKey(tieView.key), body = $("#tieDlgBody");
    if (!hit || !body) return;
    const { t, round } = hit, [a, b] = t.ids, A = state.byRoster[a], B = state.byRoster[b];
    const legs = [...t.legs].sort((x, y) => x.leg - y.leg), played = legs.filter((l) => l.played !== false);
    const total = (t.agg[a] || 0) + (t.agg[b] || 0), share = total ? (t.agg[a] / total) * 100 : 50;
    const lead = t.agg[a] === t.agg[b] ? "Level on aggregate" : `${club(t.agg[a] > t.agg[b] ? A : B)} ${t.complete ? "win" : "lead"} by ${num(Math.abs(t.agg[a] - t.agg[b]))}${t.complete ? " on aggregate" : ` after Leg ${played.length}`}`;
    const pts = (l, id) => (l.a === id ? l.aPts : l.bPts);
    const squad = (id, l) => squadFor(id, l.lineupWeek || l.week);
    const legView = (l) => {
      if (l.played === false) {
        needTieModel();
        const ua = upcomingSquad(a, l.week), ub = upcomingSquad(b, l.week);
        const pj = (sq) => { const v = sq.xi.filter((p) => p.proj != null); return v.length ? v.reduce((t2, p) => t2 + p.proj, 0) : null; };
        const ja = pj(ua), jb = pj(ub);
        return `<p class="tie-leg__soon">Leg ${l.leg} is Gameweek ${l.week}. These are each club's <b>current lineups on Sleeper</b>; managers can change them until kick-off. Points fill in once the gameweek is played.</p>
          ${ja != null && jb != null ? `<p class="tie-leg__score"><span>${club(A)} <b>${num(ja)}</b></span><i>projected</i><span><b>${num(jb)}</b> ${club(B)}</span></p>` : ""}
          <div class="mu-sheets"><section class="mu-sheet" aria-label="${esc(A.name)} current lineup">${renderSheet(ua, null)}</section><section class="mu-sheet" aria-label="${esc(B.name)} current lineup">${renderSheet(ub, null)}</section></div>`;
      }
      const sa = squad(a, l), sb = squad(b, l), all = [...sa.xi, ...sb.xi];
      const pa = pts(l, a), pb = pts(l, b), winSide = pa >= pb ? sa : sb;
      const motm = winSide.xi.length ? winSide.xi.reduce((x, y) => (y.pts > x.pts ? y : x)) : null;
      return `<p class="tie-leg__score"><span class="${pa > pb ? "is-win" : ""}">${club(A)} <b>${num(pa)}</b></span><i>–</i><span class="${pb > pa ? "is-win" : ""}"><b>${num(pb)}</b> ${club(B)}</span></p>
        ${motm ? `<p class="mu-card__motm"><span>Man of the match</span> ${plink(motm.pid, motm.name)} <b>${num(motm.pts)}</b></p>` : ""}
        ${all.length ? `<div class="mu-sheets"><section class="mu-sheet" aria-label="${esc(A.name)} team sheet">${renderSheet(sa, motm)}</section><section class="mu-sheet" aria-label="${esc(B.name)} team sheet">${renderSheet(sb, motm)}</section></div>`
          : `<p class="mu-card__none">Starting XIs for this leg aren't logged.</p>`}`;
    };
    // both legs: every starter, his points in each leg and the total, best first
    const both = () => {
      const col = (id) => {
        const by = {};
        played.forEach((l) => squad(id, l).xi.forEach((p) => { const x = (by[p.pid] ||= { pid: p.pid, name: p.name, legs: {} }); x.legs[l.leg] = p.pts; }));
        // sorted by the chosen column (a leg he didn't start counts as lowest); ties broken by total
        const sv = (x) => (tieView.sort === "total" ? x.total : tieView.sort === "name" ? 0 : x.legs[tieView.sort] ?? -Infinity);
        const list = Object.values(by).map((x) => ({ ...x, total: Object.values(x.legs).reduce((s2, v) => s2 + v, 0) }))
          .sort((x, y) => (tieView.sort === "name" ? surname(x.pid, x.name).localeCompare(surname(y.pid, y.name)) * tieView.dir : (sv(x) - sv(y)) * tieView.dir || y.total - x.total));
        return `<section class="tie-both__col"><h3>${crest(state.byRoster[id])}${club(state.byRoster[id])} <b>${num(t.agg[id] || 0)}</b></h3>
          <table class="tie-both__t"><thead><tr>${[["name", "Player"], ...legs.map((l) => [String(l.leg), `L${l.leg}`]), ["total", "Total"]].map(([k, lab]) => { const on = tieView.sort === k;
            return `<th scope="col" aria-sort="${on ? (tieView.dir < 0 ? "descending" : "ascending") : "none"}"><button type="button" data-tiesort="${k}" class="${on ? "is-sorted" : ""}">${lab}${on ? (tieView.dir < 0 ? " ▾" : " ▴") : ""}</button></th>`; }).join("")}</tr></thead>
          <tbody>${list.map((x) => `<tr><th scope="row"><span class="pdb-photo" data-photo="${esc(x.pid)}"><span>${esc(initials(x.name))}</span></span>${plink(x.pid, surname(x.pid, x.name))}</th>${legs.map((l) => `<td>${x.legs[l.leg] != null ? num(x.legs[l.leg]) : "–"}</td>`).join("")}<td><b>${num(x.total)}</b></td></tr>`).join("")}</tbody></table></section>`;
      };
      return played.length ? `<div class="tie-both">${col(a)}${col(b)}</div><p class="chart-note">Every starter across both legs; "–" means he didn't start that leg.</p>` : `<p class="pending-note">No legs played yet.</p>`;
    };
    const view = tieView.view, cur = view === "both" ? null : legs.find((l) => String(l.leg) === view);
    body.innerHTML = `
      <header class="tie-head">
        <p class="eyebrow">McQueen Cup · ${esc(round)}</p>
        <h2 class="visually-hidden" id="tieDlgTitle">${esc(A.name)} v ${esc(B.name)}</h2>
        <div class="tie-head__clubs">
          <span class="tie-head__club${t.winner === a ? " is-win" : ""}">${crest(A, "lg")}<b>${club(A)}</b></span>
          <span class="tie-head__agg"><b>${num(t.agg[a] || 0)}</b><i>–</i><b>${num(t.agg[b] || 0)}</b><small>aggregate</small></span>
          <span class="tie-head__club${t.winner === b ? " is-win" : ""}">${crest(B, "lg")}<b>${club(B)}</b></span>
        </div>
        <div class="tie-head__bar" role="img" aria-label="${esc(lead)}"><span style="width:${share.toFixed(1)}%"></span></div>
        <p class="tie-head__lead">${lead}</p>
      </header>
      <div class="filters tie-tabs" role="group" aria-label="Which leg">
        ${legs.map((l) => `<button type="button" class="chip${view === String(l.leg) ? " is-active" : ""}" data-tieview="${l.leg}" aria-pressed="${view === String(l.leg)}">Leg ${l.leg}<small> · GW${l.week}</small></button>`).join("")}
        <button type="button" class="chip${view === "both" ? " is-active" : ""}" data-tieview="both" aria-pressed="${view === "both"}">Both legs</button>
      </div>
      <div class="tie-body">${cur ? legView(cur) : both()}</div>`;
    loadPhotos($$("[data-photo]", body).map((e) => e.dataset.photo), body);
    needPlOpp(legs.map((l) => l.lineupWeek || l.week), renderTie);
  }
  document.addEventListener("click", (e) => { const t = e.target.closest(".tie--open[data-tie]"); if (t && t.dataset.tie) openTie(t.dataset.tie); });
  document.addEventListener("keydown", (e) => { const t = e.target.closest && e.target.closest(".tie--open[data-tie]"); if (t && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openTie(t.dataset.tie); } });

  // bracket connector lines: each pair of ties joins the tie it feeds in the next round
  function drawBracketLines() {
    const br = $("#bracket");
    if (!br) return;
    const old = $(".bracket__lines", br);
    if (old) old.remove();
    const box = br.getBoundingClientRect();
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { l: r.left - box.left + br.scrollLeft, r: r.right - box.left + br.scrollLeft, m: (r.top + r.bottom) / 2 - box.top + br.scrollTop };
    };
    const rounds = $$(".bracket__round", br).map((rd) => {
      const stage = $(".final-stage", rd);
      return $$(".tie", rd).map((t) => ({ el: t, edge: stage ? rect(stage).l : null, winner: t.querySelector(".tie__row.is-win") }));
    });
    let d = "", gold = "";
    for (let i = 0; i < rounds.length - 1; i++) {
      rounds[i + 1].forEach((next, k) => {
        const to = rect(next.el), toX = next.edge != null ? next.edge : to.l;
        const feeders = [rounds[i][2 * k], rounds[i][2 * k + 1]].filter(Boolean);
        // into the final stage, meet exactly halfway between the two semi-finals, like a printed bracket
        const toY = next.edge != null && feeders.length === 2 ? (rect(feeders[0].el).m + rect(feeders[1].el).m) / 2 : to.m;
        feeders.forEach((from) => {
          const a = rect(from.el), mid = (a.r + toX) / 2;
          const path = `M${a.r} ${a.m}H${mid}V${toY}H${toX}`;
          from.winner ? (gold += path) : (d += path);
        });
      });
    }
    br.insertAdjacentHTML("afterbegin", `<svg class="bracket__lines" width="${br.scrollWidth}" height="${br.scrollHeight}" aria-hidden="true"><path d="${d}"/><path class="is-through" d="${gold}"/></svg>`);
  }
  let bracketTimer;
  window.addEventListener("resize", () => { clearTimeout(bracketTimer); bracketTimer = setTimeout(drawBracketLines, 150); });

  function renderCup() {
    renderCupCalendar();
    if (!$("#bracket")) return;
    const last = state.cupLevels.length - 1;
    $("#bracket").innerHTML = state.cupLevels.map((lv, li) => {
      if (li === last) {
        const t = lv.ties[0];
        const champ = t && t.winner ? state.byRoster[t.winner] : null;
        return `<div class="bracket__round bracket__round--final">
          <div class="final-stage${champ ? " is-crowned" : ""}">
            <span class="final-stage__flashes" aria-hidden="true"></span>
            <span class="spot spot--l" aria-hidden="true"></span><span class="spot spot--r" aria-hidden="true"></span><span class="spot spot--m" aria-hidden="true"></span>
            <span class="final-stage__pool" aria-hidden="true"></span>
            <p class="final-stage__kicker"><span class="live-dot"></span>${esc(lv.name)}</p>
            ${TROPHY}
            <p class="final-stage__title">${champ ? `${club(champ)} lift the cup` : "One tie. One cup."}</p>
            ${t ? tieCard(t) : ""}
            <p class="final-stage__meta">Two legs. The aggregate winner lifts the McQueen Cup.</p>
          </div>
        </div>`;
      }
      return `<div class="bracket__round">
        <p class="bracket__name">${lv.name}</p>
        <div class="bracket__ties">${lv.ties.map(tieCard).join("")}</div>
      </div><div class="bracket__link" aria-hidden="true"></div>`;
    }).join("");
    requestAnimationFrame(drawBracketLines);
    if (document.fonts) document.fonts.ready.then(drawBracketLines);
    const h = location.hash.match(/^#tie-(\w+)/);
    if (h && tieByKey(h[1]) && !($("#tieDlg") && $("#tieDlg").open)) openTie(h[1]);
  }

  // ---------- VICTORY ROAD ----------
  function renderVictoryRoad() {
    if (!$("#victoryRoad")) return;
    const H = LORE.honours || {};
    const col = (label, list, pending, trophy) => `
      <div class="vr__col reveal">
        <p class="vr__label">${label}</p>
        ${(list && list.length ? [...list].sort((a, b) => b.year - a.year) : [{ year: new Date().getFullYear(), champion: null }]).map((s) => {
          const champ = state.byRoster[rosterOf(s.champion)], ru = state.byRoster[rosterOf(s.runnerUp)];
          return `<div class="vr__season ${champ ? "is-won" : ""}">
            <span class="vr__year">${s.year}</span>
            <img class="vr__trophy vr__trophy--img" src="${trophy}" alt="" loading="lazy">
            <div class="vr__champ">${champ ? crest(champ) : ""}<b>${champ ? club(champ) : "TBD"}</b></div>
            <p class="vr__ru">Runner-up · ${ru ? club(ru) : "TBD"}</p>
            ${champ ? "" : `<span class="vr__status">${pending}</span>`}
          </div>`;
        }).join("")}
      </div>`;
    $("#victoryRoad").innerHTML = col("Mater League Champions", H.league, "Season in progress", LEAGUE_IMG) + col("McQueen Cup Champions", H.cup, "Bracket in progress", CUP_IMG);
  }

  // ---------- PLAYER LINKS ----------
  // Any player name anywhere on the site is a plink: tap it for his panel (recent gameweeks + stats).
  const plink = (pid, name, text = name) => (pid
    ? `<span class="plink" role="button" tabindex="0" data-player="${esc(pid)}" data-name="${esc(name)}">${esc(text)}</span>`
    : esc(text));
  // capture phase, so a player inside a bigger clickable (a club ticket, a matchup card) opens the player, not the parent
  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-player]");
    if (!el || !$("#playerDlg")) return;
    e.preventDefault(); e.stopPropagation();
    hideTip();
    openPlayer(el.dataset.player, el.dataset.name || el.textContent.trim());
  }, true);
  document.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches && e.target.matches("[data-player][role='button']")) { e.preventDefault(); e.target.click(); }
  });

  // ---------- MATCHUPS ----------
  // Fixtures come from matchups.csv. lineups.csv holds, per week, the starting XIs (read off Sleeper's
  // matchup screens) plus bench rows (slot BN) that scripts/build-lineups.mjs rebuilds from the draft
  // and transactions, so a bench only ever shows players on that roster at the time.
  const SLOT_ORDER = ["GK", "DEF", "MID", "FWD"];
  const SLOT_NAME = { GK: "Goalkeeper", DEF: "Defence", MID: "Midfield", FWD: "Attack" };
  const mu = { week: null, open: new Set() };
  // The gameweek in progress: pairings from data/fixtures.csv (Sleeper doesn't publish soccer matchups),
  // each club's current XI from its Sleeper roster, points from Sleeper's live stats, refreshed every
  // two minutes. Once that week's final scores are in matchups.csv the live view steps aside.
  const live = { stats: null, proj: null, games: null, at: 0, loading: false, timer: null };
  // the oldest gameweek that has started but isn't logged yet: once a gameweek's games end Sleeper
  // moves on to the next week, but this one stays up (unofficial) until its final scores are logged
  const liveWeek = () => {
    const open = [...new Set((state.fixtures || []).map((m) => m.week))].filter((w) => w <= state.week && !state.results.some((m) => m.week === w));
    return open.length ? Math.min(...open) : null;
  };
  const liveDone = (w) => w < state.week;   // Sleeper has moved past it: every match in it is over
  function loadLive() {
    const w = liveWeek();
    if (!w || live.loading) return;
    live.loading = true;
    const season = state.league.season;
    // Sleeper's Premier League schedule says which real matches are over, live or still to come
    const sched = fetch(`https://api.sleeper.app/schedule/${SPORT}/regular/${season}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    Promise.all([get(`/stats/${SPORT}/regular/${season}/${w}`).catch(() => null), get(`/projections/${SPORT}/regular/${season}/${w}`).catch(() => null), sched])
      .then(([s, p, g]) => { if (s) live.stats = s; if (p) live.proj = p; if (Array.isArray(g)) live.games = g.filter((x) => +x.week === w); live.at = Date.now(); })
      .finally(() => { live.loading = false; if (mu.week === w) renderMatchups(); });
    if (!live.timer) live.timer = setInterval(() => { if (mu.week === liveWeek() && !document.hidden) loadLive(); }, 120000);
  }
  const LINE_SLOT = { GK: "GK", D: "DEF", M: "MID", F: "FWD" };
  const LIVE_STATUS = { done: "Full time", pre: "Yet to play", live: "Playing now", none: "No match this week", unknown: "" };
  function liveSquad(id, week) {
    const t = state.byRoster[id];
    const st = live.stats || {}, pj = live.proj || {};
    // Live projection, the way Sleeper's app does it: match over = points scored; not kicked off = the
    // pre-match projection; in progress = points so far plus the projection for the minutes left.
    const matchStatus = (pid) => {
      const team = (state.players[pid] || {}).t;
      const g = (live.games || []).find((x) => x.home.team === team || x.away.team === team);
      return !live.games ? "unknown" : !g ? "none" : g.status === "complete" ? "done" : g.status === "pre_game" ? "pre" : "live";
    };
    const row = (pid, slot) => {
      const line = st[pid];
      const pts = line ? scorePts(line) : 0, proj = pj[pid] ? scorePts(pj[pid]) : null, min = (line && line.min) || 0, status = matchStatus(pid);
      const now = status === "pre" || status === "unknown" ? proj || 0 : status === "live" ? pts + (proj || 0) * Math.max(0, (90 - min) / 90) : pts;
      return { pid, name: (state.players[pid] || {}).n || `Player ${pid}`, slot, pts, proj, min, status, now, week };
    };
    // the XI recorded for this gameweek (the snapshot Action), if there is one: managers may already be
    // changing their current lineup for the next week
    const logged = (state.lineups || []).filter((r) => +r.week === week && rosterOf(r.manager) === id);
    if (logged.filter((r) => r.slot !== "BN").length >= 11) {
      const xi = logged.filter((r) => r.slot !== "BN").map((r) => row(r.player_id, r.slot)).sort((a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot));
      const bench = logged.filter((r) => r.slot === "BN").map((r) => row(r.player_id, "BN")).sort((a, b) => b.pts - a.pts);
      return { xi, bench };
    }
    const lines = lineUp(t, formationFor(t, week) && formationFor(t, week).f);
    const xi = Object.entries(lines).flatMap(([ln, ps]) => ps.map((p) => row(p.id, LINE_SLOT[ln] || "MID")))
      .sort((a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot));
    const bench = t.players.filter((pid) => !t.starters.includes(pid)).map((pid) => row(pid, "BN")).sort((a, b) => b.pts - a.pts);
    return { xi, bench };
  }
  // ---- who each player faced: his Premier League opponent that gameweek ----
  // Sleeper's per-player stats name the club he played for and his opponent in that match, so a player who has
  // since moved still shows the right opponent for older weeks. Anyone without a stats line that week (didn't
  // play) falls back to his current club's fixture. Home/away comes from Sleeper's schedule.
  const plOpp = { weeks: {}, sched: null, loading: {} };
  async function loadPlOppWeek(w) {
    const season = state.league.season;
    if (!plOpp.sched) plOpp.sched = fetch(`https://api.sleeper.app/schedule/${SPORT}/regular/${season}`).then((r) => (r.ok ? r.json() : [])).catch(() => []);
    const [games, rows] = await Promise.all([plOpp.sched,
      fetch(`https://api.sleeper.app/stats/${SPORT}/${season}/${w}?season_type=regular`).then((r) => (r.ok ? r.json() : [])).catch(() => [])]);
    const abbr = {}, fix = {};
    for (const g of games || []) {
      for (const side of [g.home, g.away]) if (side && side.team) abbr[side.team] = side.abbr;
      if (+g.week === w && g.home && g.away) { fix[g.home.team] = { opp: g.away.team, home: true }; fix[g.away.team] = { opp: g.home.team, home: false }; }
    }
    const byPid = {};
    for (const r of Array.isArray(rows) ? rows : []) if (r && r.player_id && r.opponent) byPid[r.player_id] = { opp: String(r.opponent), home: fix[r.team] ? fix[r.team].home : null };
    plOpp.weeks[w] = { byPid, fix, abbr };
  }
  // draw again once the weeks on screen have their opponents
  function needPlOpp(weeks, redraw) {
    const missing = [...new Set(weeks.filter((w) => w && !plOpp.weeks[w]))];
    if (!missing.length || !state.league) return;
    Promise.all(missing.map((w) => (plOpp.loading[w] ||= loadPlOppWeek(w).catch(() => { plOpp.weeks[w] = { byPid: {}, fix: {}, abbr: {} }; })))).then(redraw);
  }
  function plOppTag(p) {
    const w = p && p.week && plOpp.weeks[p.week];
    if (!w) return "";
    const o = w.byPid[p.pid] || w.fix[(state.players[p.pid] || {}).t];
    if (!o || !o.opp) return "";
    const ab = w.abbr[o.opp] || (state.players[p.pid] || {}).c || "";
    return `<span class="mu-p__vs" title="${o.home === false ? "Away at" : "Home v"} ${esc(ab)}">${o.home === false ? "@" : "v"} ${clubLogo(o.opp)}${esc(ab)}</span> · `;
  }
  // the GW1..GW38 row scrolls sideways; after it's drawn, bring the selected week into view
  function scrollWeekChip(sel) {
    requestAnimationFrame(() => {
      const row = $(sel), on = row && $(".chip.is-active", row);
      if (on) row.scrollLeft = on.offsetLeft - row.clientWidth / 2 + on.offsetWidth / 2;
    });
  }
  const optNum = (v) => (v === "" || v == null || isNaN(+v) ? null : +v);
  function squadFor(id, week) {
    const rows = (state.lineups || []).filter((r) => +r.week === week && rosterOf(r.manager) === id)
      .map((r) => ({ pid: r.player_id, name: r.player, slot: r.slot, pts: +r.pts || 0, proj: optNum(r.proj), min: +r.min || 0, week }));
    return {
      xi: rows.filter((p) => p.slot !== "BN").sort((a, b) => SLOT_ORDER.indexOf(a.slot) - SLOT_ORDER.indexOf(b.slot)),
      bench: rows.filter((p) => p.slot === "BN"),
    };
  }
  const shape = (xi) => ["DEF", "MID", "FWD"].map((s) => xi.filter((p) => p.slot === s).length).join("-");
  const projTotal = (xi) => (xi.some((p) => p.proj != null) ? xi.reduce((a, p) => a + (p.proj || 0), 0) : null);
  const playerRow = (p, star, extra = "") => `
    <li class="mu-p${p === star ? " is-star" : ""}${p.pts != null && p.pts <= 0 ? " is-blank" : ""}${extra}">
      <button type="button" class="mu-p__btn" data-pid="${esc(p.pid)}" aria-label="${esc(p.name)}: ${num(p.pts)} points. Open recent games">
        <span class="mu-p__photo" data-photo="${esc(p.pid)}" aria-hidden="true"><span>${esc(initials(p.name))}</span></span>
        <span class="mu-p__name">${esc(p.name)}<small>${plOppTag(p)}${p.slot === "BN" && p.upcoming ? "Bench" : p.slot === "BN" && !p.status ? (p.min ? `${p.min}′ played` : "Did not play") : esc(p.slot === "BN" ? "Bench" : p.slot)}${p.status ? ` · ${LIVE_STATUS[p.status] || ""}` : ""}${p === star ? " · Top scorer" : ""}</small></span>
        <span class="mu-p__pts">${p.pts == null ? "–" : num(p.pts)}<small>${p.proj != null ? `proj ${num(p.proj)}` : "&nbsp;"}</small></span>
      </button>
    </li>`;
  function renderSheet(sq, star) {
    let last = null;
    const xi = sq.xi.map((p) => {
      const head = p.slot !== last ? `<li class="mu-line" aria-hidden="true">${SLOT_NAME[p.slot]}</li>` : "";
      last = p.slot;
      return head + playerRow(p, star);
    }).join("");
    const benchPts = sq.bench.reduce((a, p) => a + p.pts, 0);
    const bench = sq.bench.length ? `
      <li class="mu-line mu-line--bench"><span>Bench</span><small>${sq.bench.some((p) => p.upcoming) ? "" : `${num(benchPts)} pts not counted`}</small></li>
      ${sq.bench.map((p) => playerRow(p, null, " is-bench")).join("")}` : "";
    return `<ol class="mu-sheet__list">${xi}${bench}</ol>`;
  }
  function renderMatchups() {
    const list = $("#muList");
    if (!list) return;
    const lw = liveWeek();
    const weeks = [...new Set([...state.results.map((m) => m.week), ...(lw ? [lw] : [])])].sort((a, b) => a - b);
    if (!weeks.length) { list.innerHTML = `<p class="pending-note">No gameweeks logged yet.</p>`; return; }
    const withXI = new Set((state.lineups || []).map((r) => +r.week));
    if (mu.week == null) mu.week = lw ?? [...weeks].reverse().find((w) => withXI.has(w)) ?? weeks[weeks.length - 1];
    scrollWeekChip("#muWeeks");
    $("#muWeeks").innerHTML = weeks.map((w) => `<button type="button" class="chip${w === mu.week ? " is-active" : ""}${w === lw ? " is-live" : ""}" data-week="${w}" aria-pressed="${w === mu.week}">GW${w}${w === lw ? `<i class="mu-live-dot" aria-hidden="true"></i><span class="visually-hidden"> (live)</span>` : withXI.has(w) ? `<i class="mu-dot" title="Lineups logged"></i>` : ""}</button>`).join("");
    const isLive = mu.week === lw;
    const ready = isLive && live.stats && Object.keys(state.players || {}).length;
    if (isLive && !live.stats) loadLive();
    if (isLive && !ready) { list.innerHTML = `<div class="skeleton" style="height:320px"></div>`; $("#muNote").textContent = ""; return; }
    const games = isLive
      ? state.fixtures.filter((m) => m.week === lw).map((m) => {
          const hs = liveSquad(m.home, lw), as = liveSquad(m.away, lw), sum = (sq) => Math.round(sq.xi.reduce((a, p) => a + p.pts, 0) * 100) / 100;
          return { ...m, homePts: sum(hs), awayPts: sum(as), hs, as, live: true };
        })
      : state.results.filter((m) => m.week === mu.week);
    list.innerHTML = games.map((m, gi) => {
      const H = state.byRoster[m.home], A = state.byRoster[m.away];
      const hs = m.live ? m.hs : squadFor(m.home, m.week), as = m.live ? m.as : squadFor(m.away, m.week);
      const all = [...hs.xi, ...as.xi];
      const star = all.length ? all.reduce((a, b) => (b.pts > a.pts ? b : a)) : null;
      const key = `${m.week}-${m.home}`, open = mu.open.has(key);
      const side = (t, pts, win, sq, align) => {
        const pj = projTotal(sq.xi);
        const nowProj = sq.xi.length && sq.xi[0].now !== undefined ? sq.xi.reduce((a, p) => a + p.now, 0) : null;
        return `<div class="mu-side mu-side--${align}${win ? " is-win" : ""}">
          ${crest(t)}<span class="mu-side__name">${club(t)}<small>${align === "home" ? "Home" : "Away"}${sq.xi.length ? ` · ${shape(sq.xi)}` : ""}</small></span>
          <span class="mu-side__score"><b>${num(pts, 2)}</b>${nowProj != null
            ? `<small>proj ${num(nowProj, 2)}</small>${pj != null ? `<small class="mu-side__pre">pre-match ${num(pj, 2)}</small>` : ""}`
            : pj != null ? `<small>proj ${num(pj, 2)}</small>` : ""}</span>
        </div>`;
      };
      const body = all.length ? `
          <p class="mu-card__motm"><span>Top scorer</span> ${plink(star.pid, star.name)} <b>${num(star.pts)}</b> for ${club(hs.xi.includes(star) ? H : A)}</p>
          <div class="mu-sheets">
            <section class="mu-sheet" aria-label="${esc(H.name)} team sheet">${renderSheet(hs, star)}</section>
            <section class="mu-sheet" aria-label="${esc(A.name)} team sheet">${renderSheet(as, star)}</section>
          </div>`
        : `<p class="mu-card__none">Starting XIs for this gameweek aren't logged yet.</p>`;
      const derby = H.derby && derbyRival(H) === A ? H.derby : null;
      const story = Object.keys(state.players || {}).length ? storyFor(m.week, m.home) : null;
      return `<article class="mu-card reveal${open ? " is-open" : ""}${derby ? ` is-derby derby--${esc(derby.slug)}` : ""}">
        <h2 class="visually-hidden">${esc(H.name)} v ${esc(A.name)}${derby ? `, ${esc(derby.name)}` : ""}</h2>
        ${derby ? `<p class="mu-derby ${dtClass(derby, H)}">Derby day <b>${esc(derby.name)}</b></p>` : ""}
        <button type="button" class="mu-card__head" aria-expanded="${open}" aria-controls="mu-body-${gi}" data-key="${key}">
          ${side(H, m.homePts, m.homePts > m.awayPts, hs, "home")}
          <span class="mu-card__mid"><span class="mu-card__ft${m.live && !liveDone(m.week) ? " is-live" : ""}">${m.live ? (liveDone(m.week) ? "FT*" : "Live") : "FT"}</span><span class="mu-card__chev" aria-hidden="true"></span></span>
          ${side(A, m.awayPts, m.awayPts > m.homePts, as, "away")}
        </button>
        ${story && !m.live ? `<p class="mu-card__news"><a href="gazette.html#gw${m.week}-${m.home}-${m.away}"><span>${GZ_TAGS[story.type] || "Result"}</span>${esc(story.headline)}</a></p>` : ""}
        <div class="mu-card__body" id="mu-body-${gi}"${open ? "" : " hidden"}>${body}</div>
      </article>`;
    }).join("");
    attachDerbyVideos(list);
    $("#muNote").textContent = isLive && liveDone(lw)
      ? `Gameweek ${lw} is over. FT* = unofficial: Sleeper's stats, before the final scores are logged. Tap a fixture for both team sheets.`
      : isLive
      ? `Live: each club's current XI from Sleeper, with points from Sleeper's live match stats. Proj = points so far plus the projection for players yet to play (as in the Sleeper app); pre-match = the whole XI's projection before kick-off (updated ${new Date(live.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}, refreshes every 2 minutes). Tap a fixture for both team sheets. Final scores replace these once the gameweek is logged.`
      : withXI.has(mu.week)
      ? "Tap a fixture to open both team sheets, then tap any player for recent games. Starting XIs come from Sleeper's matchup screens and add up to each club's score; benches show only players on that roster at the end of the gameweek. Projections are Sleeper's."
      : "";
    observeReveals();
    needPlOpp([mu.week], renderMatchups);
  }
  function paintMatchPhotos(card) {
    if (Object.keys(state.players || {}).length) loadPhotos($$("[data-photo]", card).map((el) => el.dataset.photo), card);
  }

  // ---- player drawer: recent gameweeks from Sleeper's weekly stats ----
  // One column per stat. "Stats" shows the raw count (1 goal = 1); "Fantasy points" shows what that stat
  // was worth under this league's scoring for the position he played (a midfielder's goal = 9), so a
  // row's columns plus "Other" add up to that gameweek's points.
  const STAT_COLS = [["g", "G", "Goals"], ["at", "A", "Assists"], ["sot", "SOT", "Shots on target"], ["kp", "KP", "Key passes"],
    ["tkw", "TKW", "Tackles won"], ["int", "INT", "Interceptions"], ["aer", "AER", "Aerial duels won"], ["clr", "CLR", "Clearances"],
    ["bs", "BS", "Blocked shots"], ["cs", "CS", "Clean sheets"], ["sv", "SV", "Saves"], ["ga", "GA", "Goals conceded"],
    ["dis", "DIS", "Times dispossessed"], ["yc", "YC", "Yellow cards"], ["rc", "RC", "Red cards"]];
  const pd = { mode: (() => { try { return localStorage.getItem("nym-pd-mode") || "stats"; } catch (_) { return "stats"; } })(), rows: null, pid: null, season: null, byWeek: null, rankCache: {} };
  let weeklyStats = null;
  function loadWeeklyStats() {
    if (weeklyStats) return weeklyStats;
    const season = state.league.season, last = (state.league.settings && state.league.settings.last_scored_leg) || Math.max(1, state.week - 1);
    const wk = (kind, w) => get(`/${kind}/${SPORT}/regular/${season}/${w}`).catch(() => ({}));
    weeklyStats = Promise.all(Array.from({ length: last }, (_, i) => Promise.all([wk("stats", i + 1), wk("projections", i + 1)])
      .then(([stats, proj]) => ({ week: i + 1, stats, proj }))));
    return weeklyStats;
  }
  const scorePts = (line) => { const sc = state.league.scoring_settings || {}; let p = 0; for (const [k, v] of Object.entries(line || {})) if (sc[k] !== undefined && typeof v === "number") p += v * sc[k]; return Math.round(p * 100) / 100; };
  // what one stat was worth: the line carries position-scoped keys (pos_m_g, pos_d_cs, ...) that the league scores
  function statPts(line, key) {
    const sc = state.league.scoring_settings || {};
    const pre = Object.keys(line || {}).map((k) => k.match(/^pos_(gk|d|m|f)_/)).find(Boolean);
    if (!pre) return 0;
    const k = pre[0] + key, v = line[k] ?? line[key] ?? 0;
    return (sc[k] || 0) * v;
  }
  // where a score stood that gameweek among everyone at the same primary position who played (Saka: midfielders)
  function pdRank(r) {
    const pos = (state.players[pd.pid] || {}).p, wk = pd.byWeek && pd.byWeek[r.week];
    if (!pos || !wk || !(r.line && r.line.min > 0)) return null;
    const key = `${pd.season}|${r.week}|${pos}`;
    let list = pd.rankCache[key];
    if (!list) {
      list = Object.entries(wk).filter(([id, l]) => l && l.min > 0 && state.players[id] && state.players[id].p === pos).map(([, l]) => scorePts(l));
      pd.rankCache[key] = list;
    }
    return { rank: 1 + list.filter((x) => x > r.pts).length, of: list.length, pos };
  }
  const PD_POSN = { GK: "goalkeepers", D: "defenders", M: "midfielders", F: "forwards" };
  const pdHeat = () => "";   // colour-coding switched off (user preference)
  function renderPlayerTable() {
    const box = $("#pdTable");
    if (!box || !pd.rows) return;
    const pts = pd.mode === "pts";
    const played = pd.rows.filter((r) => r.line && r.line.min > 0);
    // hide columns this player never registered
    const cols = STAT_COLS.filter(([k]) => played.some((r) => (pts ? statPts(r.line, k) : r.line[k] || 0) !== 0));
    const val = (r, k) => (pts ? statPts(r.line, k) : r.line[k] || 0);
    // each column's best (and worst) across his games, for the colour scale; cards and goals conceded count against
    const BAD = new Set(["yc", "rc", "og", "ga", "dis", "pkm", "yc2"]);
    const range = Object.fromEntries(cols.map(([k]) => { const vs = played.map((r) => val(r, k) * (!pts && BAD.has(k) ? -1 : 1)); return [k, [Math.max(0, ...vs), Math.min(0, ...vs)]]; }));
    const cell = (r, k) => {
      const v = val(r, k), signed = !pts && BAD.has(k) ? -v : v;
      return `<td class="${v === 0 ? "is-zero" : v < 0 ? "is-neg" : ""}"${pdHeat(signed, range[k][0], range[k][1])}>${v === 0 ? "·" : pts ? num(v) : v}</td>`;
    };
    const other = (r) => Math.round((r.pts - cols.reduce((a, [k]) => a + statPts(r.line, k), 0)) * 100) / 100;
    const showOther = pts && played.some((r) => other(r) !== 0);
    const span = cols.length + (showOther ? 1 : 0);
    const ptsMax = Math.max(0, ...played.map((r) => r.pts)), ptsMin = Math.min(0, ...played.map((r) => r.pts));
    const oMax = Math.max(0, ...played.map(other)), oMin = Math.min(0, ...played.map(other));
    const rankCell = (r) => {
      const k = pdRank(r);
      if (!k) return `<td>–</td>`;
      return `<td class="pd__rank" title="${ordinal(k.rank)} of ${k.of} ${PD_POSN[k.pos] || "players"} that gameweek">${k.rank}</td>`;
    };
    box.innerHTML = `<table class="data-table pd__table">
      <caption class="visually-hidden">${pts ? "Fantasy points by stat" : "Stats"} per gameweek</caption>
      <thead><tr><th scope="col">GW</th><th scope="col">Min</th><th scope="col">Pts</th><th scope="col" title="Rank that gameweek among players at the same primary position">Rank</th><th scope="col">Proj</th>
        ${cols.map(([, ab, full]) => `<th scope="col" title="${full}"><abbr title="${full}">${ab}</abbr></th>`).join("")}
        ${showOther ? `<th scope="col" title="Everything else the league scores: penalties, crosses, successful dribbles, high claims and more">Other</th>` : ""}</tr></thead>
      <tbody>${pd.rows.map((r) => {
        const on = r.line && r.line.min > 0;
        return `<tr${on ? "" : ' class="is-dnp"'}>
          <th scope="row">GW${r.week}</th><td>${r.line ? r.line.min || 0 : 0}</td><td${on ? pdHeat(r.pts, ptsMax, ptsMin) : ""}><b>${on ? num(r.pts) : "DNP"}</b></td>
          ${rankCell(r)}
          <td>${r.proj != null ? num(r.proj) : "–"}</td>
          ${on ? cols.map(([k]) => cell(r, k)).join("") + (showOther ? `<td class="${other(r) === 0 ? "is-zero" : other(r) < 0 ? "is-neg" : ""}"${pdHeat(other(r), oMax, oMin)}>${other(r) === 0 ? "·" : num(other(r))}</td>` : "")
            : `<td colspan="${Math.max(1, span)}" class="pd__dnp">Did not play</td>`}
        </tr>`;
      }).join("")}</tbody>
    </table>`;
    $$("#pdMode .chip").forEach((c) => { const on = c.dataset.mode === pd.mode; c.classList.toggle("is-active", on); c.setAttribute("aria-pressed", String(on)); });
  }
  // earlier seasons: every gameweek's stats (Sleeper has them back to 2023), fetched once per season
  const pdSeasons = {};
  function loadSeasonStats(year) {
    if (+year === +state.league.season) return loadWeeklyStats();
    return (pdSeasons[year] ||= Promise.all(Array.from({ length: 38 }, (_, i) => get(`/stats/${SPORT}/regular/${year}/${i + 1}`).catch(() => ({})).then((stats) => ({ week: i + 1, stats: stats || {}, proj: {} })))));
  }
  // the card's body for one season: tiles, switches, table
  async function renderPlayerSeason() {
    const dlg = $("#playerDlg"), pid = pd.pid, season = pd.season;
    $(".pd__body", dlg).innerHTML = `<div class="skeleton" style="height:160px"></div>`;
    const weeks = await loadSeasonStats(season);
    if (!dlg.open || pd.pid !== pid || pd.season !== season) return;
    pd.byWeek = Object.fromEntries(weeks.map((w) => [w.week, w.stats]));
    pd.rows = weeks.map(({ week, stats, proj }) => ({ week, line: stats[pid], pts: scorePts(stats[pid]), proj: proj[pid] ? scorePts(proj[pid]) : null }))
      .filter((r) => r.line || r.proj != null).reverse();
    const played = pd.rows.filter((r) => r.line && r.line.min > 0);
    const total = played.reduce((a, r) => a + r.pts, 0);
    const cur = +state.league.season, years = [cur, cur - 1, cur - 2, cur - 3].filter((y) => y >= 2023);
    const label = (y) => `${String(y).slice(2)}/${String(y + 1).slice(2)}`;
    $(".pd__body", dlg).innerHTML = `
      <div class="filters pd__seasons" id="pdSeason" role="group" aria-label="Season">
        ${years.map((y) => `<button type="button" class="chip${y === +season ? " is-active" : ""}" data-season="${y}" aria-pressed="${y === +season}">${label(y)}</button>`).join("")}
      </div>
      <div class="pd__tiles">
        <div class="stat-tile"><span class="stat-tile__label">Season points</span><b class="stat-tile__v">${num(total)}</b></div>
        <div class="stat-tile"><span class="stat-tile__label">Per game</span><b class="stat-tile__v">${played.length ? num(total / played.length) : "–"}</b>${played.length ? `<span class="stat-tile__sub" title="Ghost points: everything except goals, assists, clean sheets, own goals and cards">Ghost <b>${num(played.reduce((g, r) => g + ghostPts(r.line), 0) / played.length)}</b> per game</span>` : ""}</div>
        <div class="stat-tile"><span class="stat-tile__label">Games played</span><b class="stat-tile__v">${played.length}</b></div>
      </div>
      <div class="pd__bar">
        <h3 class="pd__sub">Gameweek by gameweek · ${label(+season)}</h3>
        <div class="filters" id="pdMode" role="group" aria-label="Show">
          <button type="button" class="chip" data-mode="stats" aria-pressed="false">Stats</button>
          <button type="button" class="chip" data-mode="pts" aria-pressed="false">Fantasy points</button>
        </div>
      </div>
      ${pd.rows.length ? `<div class="table-scroll" id="pdTable"></div><p class="chart-note">Rank: where that score finished among every ${PD_POSN[(state.players[pid] || {}).p] || "player"} who played that gameweek (primary position only).</p>` : `<p class="pending-note">No Premier League minutes recorded in ${label(+season)}.</p>`}`;
    renderPlayerTable();
  }
  async function openPlayer(pid, fallbackName) {
    const dlg = $("#playerDlg");
    const p = state.players[pid] || {};
    const name = p.n || fallbackName || "Player";
    const owner = state.teams.find((t) => (t.players || []).includes(pid));
    pd.rows = null;
    $("#playerDlgBody").innerHTML = `
      <header class="pd__head">
        <span class="pd__photo" data-photo="${esc(pid)}" aria-hidden="true"><span>${esc(initials(name))}</span></span>
        <div><h2 class="pd__name" id="playerDlgTitle">${esc(name)}</h2>
          <p class="pd__meta">${clubLogo(p.t)}${esc(p.c || "")}${p.p ? ` · ${esc(p.p)}` : ""} · ${owner ? `${crest(owner)}${club(owner)}` : `<span class="fa-tag">Free agent</span>`}</p></div>
      </header>
      <div class="pd__body"><div class="skeleton" style="height:160px"></div></div>`;
    dlg.showModal();
    loadPhotos([pid], dlg);
    pd.pid = pid; pd.season = +state.league.season;
    renderPlayerSeason();
  }
  document.addEventListener("click", (e) => {
    const wb = e.target.closest("#muWeeks .chip");
    if (wb) { mu.week = +wb.dataset.week; renderMatchups(); return; }
    const head = e.target.closest(".mu-card__head");
    if (head) {
      const card = head.closest(".mu-card"), open = !card.classList.contains("is-open");
      card.classList.toggle("is-open", open);
      head.setAttribute("aria-expanded", String(open));
      $(".mu-card__body", card).hidden = !open;
      open ? mu.open.add(head.dataset.key) : mu.open.delete(head.dataset.key);
      if (open) paintMatchPhotos(card);
      return;
    }
    const sb = e.target.closest("#pdSeason .chip");
    if (sb) { pd.season = +sb.dataset.season; renderPlayerSeason(); return; }
    const mb = e.target.closest("#pdMode .chip");
    if (mb) { pd.mode = mb.dataset.mode; try { localStorage.setItem("nym-pd-mode", pd.mode); } catch (_) {} renderPlayerTable(); return; }
    const pb = e.target.closest(".mu-p__btn");
    if (pb) { openPlayer(pb.dataset.pid, $(".mu-p__name", pb).firstChild.textContent.trim()); return; }
    if (e.target.id === "playerDlg" || e.target.closest(".pd__close")) $("#playerDlg").close();
  });

  // ---------- THE GAZETTE ----------
  // Headlines, match reports, weekly awards and a Team of the Week, all written from the data:
  // matchups.csv (scores) + lineups.csv (XIs, benches, projections). Every story type and award has a
  // big pool of wordings; a pool is walked in a fixed shuffled order and a wording isn't reused until
  // the pool runs dry, so weeks read differently. Same data in, same paper out (no randomness).
  const G_HEADLINES = {
    derby: [
      "{W} claim bragging rights in {D}", "{D}: {W} own the city this week", "{S} decides {D}", "Local heroes: {W} win {D}",
      "{D} goes the way of {W}", "Family feud settled: {W} {ws}, {L} {ls}", "{L} will hear about this one: {W} take {D}",
      "{W} paint {D} their colours", "Derby day belongs to {W}", "{D}: no mercy from {W}", "{S} writes {D} into folklore",
      "{W} win the only game that matters", "The group chat is {W}'s now after {D}", "{D} bragging rights head to {W}",
    ],
    thriller: [
      "By a whisker: {W} edge {L}", "{m} points. That's it. {W} survive {L}", "Photo finish goes to {W}", "{W} win it on the line",
      "Heart in mouth for {W}, heartbreak for {L}", "{L} lose by {m}. Somewhere a bench player is sorry", "Fine margins: {W} {ws}, {L} {ls}",
      "{W} squeak past {L}", "Nervy, narrow, and {W}'s", "Split-second finish favours {W}", "{L} undone by {m} points",
      "Thriller at the death: {W} hold on", "{W} win the one nobody could call",
    ],
    rout: [
      "{W} run riot against {L}", "Demolition job: {W} win by {m}", "{L} blown away, {ws}–{ls}", "No contest: {W} crush {L}",
      "{W} put {m} past {L}", "Mercy rule needed as {W} flatten {L}", "{L} left picking up the pieces", "{W} go full throttle on {L}",
      "Statement win: {W} by {m}", "{W} turn {L} into a highlight reel", "One-way traffic from {W}", "{L} will want this week deleted",
    ],
    upset: [
      "Shock result: {W} defy the projections", "Nobody saw {W} coming", "{W} rip up the script against {L}", "Upset alert: {L} stunned",
      "Projected to lose, {W} win anyway", "{W} make the numbers look silly", "Underdogs {W} bite back", "{L} undone by the underdogs",
      "The projections had {L}. The pitch had other ideas", "{W} beat the odds and {L}", "Upset of the week: {W} over {L}",
    ],
    star: [
      "{S} goes nuclear with {sp}", "The {S} show: {sp} points", "{S} drags {SC} over the line", "{sp} from {S}. Enough said",
      "{S} was unplayable", "One-man army: {S} hits {sp}", "{S} breaks the scoreboard", "Take a bow, {S}", "{S} puts up {sp} and a statement",
      "Nobody could stop {S}", "{S} cooks {L}", "{SC} ride {S}'s {sp}-point haul",
    ],
    benchRegret: [
      "{L} lose with {B} on the bench", "The one that got away: {B} scores {bp} for {L}'s bench", "{L}'s bench would have won it",
      "Wrong lineup, wrong result for {L}", "{B} sat. {L} lost. Ouch", "{L} left the winner in the dugout", "Selection headache costs {L}",
      "{B}'s {bp} wasted on {L}'s bench", "{L} rue a costly lineup call", "Should have started {B}: {L} fall to {W}",
    ],
    seasonHigh: [
      "{W} post the highest score of the season: {ws}", "New benchmark: {W} hit {ws}", "{ws}! {W} set the season high",
      "{W} raise the bar to {ws}", "Record week for {W}", "The league has a new high: {W}'s {ws}",
      "Top of the charts: {W} with {ws}", "{W}'s {ws} is the number to beat now",
    ],
    shootout: [
      "Shootout: {W} outgun {L} in a {ws}–{ls} classic", "Goals galore as {W} edge a shootout", "{W} and {L} trade blows, {W} land the last one",
      "End to end: {W} {ws}, {L} {ls}", "Nobody defended, everybody scored: {W} win", "{L} score {ls} and still lose",
    ],
    snoozer: [
      "{W} win an ugly one", "Scrappy but {W}'s", "{W} grind past {L}", "Not pretty, but {W} take it", "{L} and {W} forget to score; {W} forget less",
      "A win's a win: {W} {ws}, {L} {ls}", "{W} survive a low-scoring slog", "Points are points for {W}",
    ],
    streak: [
      "{W} make it {n} in a row", "{W} keep rolling: {n} straight", "Unstoppable {W} extend run to {n}", "{n} and counting for {W}",
      "{W}'s winning habit continues", "Is anyone stopping {W}? {n} straight wins", "{W} stay perfect", "The {W} machine rolls on",
    ],
    skid: [
      "{L}'s losing run hits {n}", "Crisis talks at {L} after {n} straight losses", "{L} still searching for answers", "{n} in a row: {L} can't catch a break",
      "The slide goes on for {L}", "Pressure mounts on {L}", "{L} sink deeper", "Another one for {L}'s bad week collection",
    ],
    firstWin: [
      "Finally! {W} get off the mark", "First win of the season for {W}", "{W} break their duck", "Off the mark: {W} beat {L}",
      "{W} end the wait", "The drought is over for {W}", "{W} find a way at last",
    ],
    win: [
      "{W} beat {L} {ws}–{ls}", "{W} take care of {L}", "{W} get the job done", "Three points for {W}", "{W} see off {L}",
      "{W} too good for {L}", "{W} handle {L}", "Business as usual for {W}", "{W} win comfortably", "{L} come up short against {W}",
      "{W} ease past {L}", "{S} leads {W} past {L}", "Solid shift from {W}", "{W} keep pace with a win over {L}",
    ],
    starLoss: [
      "{S}'s {sp} not enough for {SC}", "In vain: {S} hits {sp} as {SC} lose", "{S} does everything but win it", "A {sp}-point losing effort from {S}",
      "{S} deserved better than a defeat", "{sp} from {S}, still no win for {SC}", "{SC} waste a monster week from {S}", "{S} scores {sp}, {W} win anyway",
      "Lonely at the top: {S}'s {sp} goes unrewarded", "{W} survive {S}'s {sp}-point onslaught",
    ],
    draw: [
      "All square: {W} and {L} share the spoils", "Stalemate between {W} and {L}", "Nothing to separate {W} and {L}", "Honours even",
    ],
  };
  const G_AWARDS = {
    top: ["Manager of the Week", "Gaffer of the Week", "Top of the Class", "The Golden Clipboard", "Weekly High Score", "Tactical Genius Award", "The Big Number", "Boss of the Week"],
    spoon: ["Wooden Spoon", "The Relegation Zone", "Bottom of the Barrel", "The Participation Medal", "Rock Bottom", "Please Try Again", "The Soggy Biscuit", "Back to the Drawing Board"],
    potw: ["Player of the Week", "Star Man", "The Main Character", "Man of the Match", "Golden Boot of the Week", "Headline Act", "The Difference Maker", "Ballon d'Week"],
    bench: ["Bench Blunder", "Left in the Dugout", "Should've Started", "Wasted on the Bench", "Warming the Wrong Seat", "The One That Got Away", "Sub-Optimal", "Unused Sub, Used Points"],
    flop: ["Flop of the Week", "Minus Man", "The Shocker", "Negative Equity", "Off Day of the Week", "Anonymous Award", "Liability of the Week", "Went Missing"],
    upset: ["Giant Killers", "Upset of the Week", "Beat the Odds", "Projection Busters", "Script Flippers", "Against All Odds", "Surprise Package"],
    unlucky: ["Hard Luck Award", "Robbed", "Wrong Opponent, Wrong Week", "Cursed Scheduling", "Unlucky Loser", "It Wasn't Your Week", "The Groundhog Loss"],
    lucky: ["Daylight Robbery", "Got Away With It", "Lucky Charms", "Right Place, Right Time", "Smash and Grab", "Winning Ugly", "The Great Escape"],
    photo: ["Photo Finish", "Closest Call", "Nail-Biter of the Week", "Heart Attack Special", "Too Close to Call"],
    rout: ["Demolition Job", "Biggest Beatdown", "Blowout of the Week", "Mercy Rule Award", "Wrecking Ball"],
    over: ["Overachievers", "Beat the Projections", "Outperformers", "Exceeded Expectations", "Punching Above Their Weight"],
    under: ["Underachievers", "Missed the Memo", "Below Par", "Didn't Show Up", "Expectations Not Met"],
    wall: ["Brick Wall", "Clean Sheet Club", "The Back Line", "Defence Wins Titles", "Shut Up Shop"],
    fire: ["Firepower", "Strike Force", "Frontline Fury", "The Goal Machine", "Attack Mode"],
    engine: ["Engine Room", "Midfield Maestros", "Control Centre", "Middle of the Park", "Pass Masters"],
  };
  const G_POS = { D: "DEF", M: "MID", F: "FWD", GK: "GK", DEF: "DEF", MID: "MID", FWD: "FWD" };
  const G_FORMATIONS = ["3-4-3", "3-5-2", "4-3-3", "4-4-2", "4-5-1", "5-3-2", "5-4-1"];
  const ghash = (s) => { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return h; };
  const surname = (pid, name) => {
    const p = state.players[pid];
    if (p && p.l) return p.l;
    const parts = String(name || "").trim().split(/\s+/);
    return parts.length > 1 ? parts.slice(1).join(" ") : parts[0] || "";
  };
  // walk a pool in a per-kind shuffled order, skipping anything used recently
  function makePicker() {
    const used = {};
    return (kind, pool) => {
      const order = pool.map((x, i) => [ghash(kind + i), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
      const u = (used[kind] ||= []);
      const pick = order.find((x) => !u.includes(x)) || order[0];
      u.push(pick);
      if (u.length >= pool.length) u.splice(0, u.length - Math.floor(pool.length / 2));
      return pick;
    };
  }
  const fill = (tpl, v) => tpl.replace(/\{(\w+)\}/g, (_, k) => (v[k] != null ? v[k] : ""));
  const possessive = (t) => t.replace(/s's/g, "s'");
  const gp = (n) => (Number.isInteger(n) ? String(n) : num(n, 2).replace(/(\.\d)0$/, "$1"));

  function weekSquads(week) {
    const out = {};
    for (const r of state.lineups || []) {
      if (+r.week !== week) continue;
      const id = rosterOf(r.manager);
      if (!id) continue;
      const s = (out[id] ||= { xi: [], bench: [] });
      const p = { pid: r.player_id, name: r.player, slot: r.slot, pts: +r.pts || 0, proj: r.proj === "" ? null : +r.proj, min: +r.min || 0, id };
      (r.slot === "BN" ? s.bench : s.xi).push(p);
    }
    return out;
  }
  const posOf = (p) => (p.slot && p.slot !== "BN" ? p.slot : G_POS[((state.players[p.pid] || {}).ps || [])[0] || (state.players[p.pid] || {}).p] || null);
  const canPlay = (p, slot) => {
    const ps = ((state.players[p.pid] || {}).ps || []).map((x) => G_POS[x]);
    return p.slot === slot || ps.includes(slot);
  };
  // best swap: a bench player who played, in place of the weakest starter he could have replaced
  function bestSwap(sq) {
    let best = null;
    for (const b of sq.bench.filter((x) => x.min > 0)) {
      for (const s of sq.xi) {
        if (s.slot === "GK" ? !canPlay(b, "GK") : !canPlay(b, s.slot)) continue;
        const gain = b.pts - s.pts;
        if (gain > 0 && (!best || gain > best.gain)) best = { bench: b, starter: s, gain };
      }
    }
    return best;
  }
  function streakBefore(t, week, res) {
    let n = 0;
    for (const g of [...t.games].filter((x) => x.week <= week).sort((a, b) => b.week - a.week)) { if (g.res === res) n++; else break; }
    return n;
  }

  function buildGazette() {
    if (!state.results.length) return [];
    const pick = makePicker();
    const weeks = [...new Set(state.results.map((m) => m.week))].sort((a, b) => a - b);
    const all = [];
    let seasonHigh = -Infinity;
    for (const week of weeks) {
      const games = state.results.filter((m) => m.week === week);
      const sq = weekSquads(week);
      const hasXI = Object.keys(sq).length > 0;
      const scores = games.flatMap((m) => [m.homePts, m.awayPts]);
      const weekHigh = Math.max(...scores);
      const stories = games.map((m) => {
        const H = state.byRoster[m.home], A = state.byRoster[m.away];
        const draw = m.homePts === m.awayPts;
        const Wt = m.homePts >= m.awayPts ? H : A, Lt = Wt === H ? A : H;
        const ws = Wt === H ? m.homePts : m.awayPts, ls = Wt === H ? m.awayPts : m.homePts, margin = ws - ls;
        const wsq = sq[Wt.rosterId] || { xi: [], bench: [] }, lsq = sq[Lt.rosterId] || { xi: [], bench: [] };
        const xi = [...wsq.xi, ...lsq.xi];
        const star = xi.length ? xi.reduce((a, b) => (b.pts > a.pts ? b : a)) : null;
        const pj = (s) => (s.xi.some((p) => p.proj != null) ? s.xi.reduce((a, p) => a + (p.proj || 0), 0) : null);
        const wproj = pj(wsq), lproj = pj(lsq);
        const swap = bestSwap(lsq);
        const derby = H.derby && derbyRival(H) === A ? H.derby : null;
        const wStreak = streakBefore(Wt, week, "W"), lSkid = streakBefore(Lt, week, "L");
        const wWins = Wt.games.filter((g) => g.week <= week && g.res === "W").length;
        const cands = [];
        if (draw) cands.push(["draw", 200]);
        if (derby) cands.push(["derby", 100]);
        if (ws > seasonHigh && week > weeks[0] && ws === weekHigh) cands.push(["seasonHigh", 92]);
        if (margin < 2) cands.push(["thriller", 88]); else if (margin < 5) cands.push(["thriller", 70]);
        if (wproj != null && lproj != null && lproj - wproj >= 10) cands.push(["upset", 78 + Math.min(10, (lproj - wproj) / 3)]);
        if (margin >= 45) cands.push(["rout", 76]);
        const starWon = star && !draw && wsq.xi.includes(star);
        if (star && star.pts >= 30) cands.push([starWon ? "star" : "starLoss", 72 + Math.min(10, star.pts - 30)]);
        if (swap && swap.gain > margin) cands.push(["benchRegret", 74]);
        if (ws >= 110 && ls >= 110) cands.push(["shootout", 66]);
        if (ws < 80) cands.push(["snoozer", 58]);
        if (wWins === 1 && week > weeks[0]) cands.push(["firstWin", 62]);
        if (wStreak >= 3) cands.push(["streak", 55 + wStreak]);
        if (lSkid >= 3) cands.push(["skid", 50 + lSkid]);
        cands.push(["win", 10]);
        cands.sort((a, b) => b[1] - a[1]);
        const [type, weight] = cands[0];
        const starClub = star ? (wsq.xi.includes(star) ? Wt : Lt) : Wt;
        const v = {
          W: Wt.name, L: Lt.name, ws: num(ws, 2), ls: num(ls, 2), m: num(margin, 2), D: derby ? derby.name : "",
          S: star ? surname(star.pid, star.name) : Wt.name, sp: star ? gp(star.pts) : "", SC: starClub.name,
          B: swap ? surname(swap.bench.pid, swap.bench.name) : "", bp: swap ? gp(swap.bench.pts) : "",
          n: type === "skid" ? lSkid : wStreak,
        };
        // headline pools that lean on the star/bench need that data; fall back to a plain win
        // lines that credit the star with the win only when his club actually won
        let pool = G_HEADLINES[type];
        if (type !== "starLoss" && (!star || !starWon)) pool = pool.filter((t) => !/\{S|\{sp|\{SC/.test(t));
        const headline = possessive(fill(pick(type, pool.length ? pool : G_HEADLINES.win.filter((t) => starWon || !/\{S/.test(t))), v));
        const lines = [];
        lines.push(draw ? `${H.name} and ${A.name} finished level on ${num(ws, 2)}.` : pickLine("result", [
          `${Wt.name} beat ${Lt.name} ${num(ws, 2)}–${num(ls, 2)}.`, `${Wt.name} saw off ${Lt.name}, ${num(ws, 2)} to ${num(ls, 2)}.`,
          `Final score: ${Wt.name} ${num(ws, 2)}, ${Lt.name} ${num(ls, 2)}.`, `${Lt.name} fell to ${Wt.name}, ${num(ls, 2)}–${num(ws, 2)}.`,
        ], pick));
        if (derby) lines.push(`That's ${derby.name} bragging rights until the next one.`);
        if (star) lines.push(pickLine("star", [
          `${star.name} led everyone with ${gp(star.pts)}.`, `${star.name}'s ${gp(star.pts)} was the best individual return on the pitch.`,
          `Top scorer on the day: ${star.name}, ${gp(star.pts)}.`, `${star.name} did the heavy lifting with ${gp(star.pts)}.`,
        ], pick));
        if (wproj != null && lproj != null) {
          const d = ws - wproj;
          lines.push(Math.abs(d) >= 15 ? `${Wt.name} ${d > 0 ? "beat" : "fell short of"} their projection (${num(wproj, 2)}) by ${num(Math.abs(d), 2)}.`
            : `${Wt.name} were projected ${num(wproj, 2)}, ${Lt.name} ${num(lproj, 2)}.`);
        }
        if (swap && swap.gain >= 5) lines.push(`${Lt.name} had ${swap.bench.name} (${gp(swap.bench.pts)}) on the bench while ${swap.starter.name} started and scored ${gp(swap.starter.pts)}${swap.gain > margin ? ": that swap alone would have won it" : ""}.`);
        const mentions = [star, swap && swap.bench, swap && swap.starter].filter(Boolean).map((p) => [p.pid, p.name]);
        const s = { week, match: m, H, A, W: Wt, L: Lt, ws, ls, margin, draw, type, weight, headline, derby, star, starClub, report: possessive(lines.join(" ")), mentions, hasXI };
        // a match report written from the manager's notes (data/articles.js) takes over the story
        const art = articleFor(week, m);
        if (art) {
          s.article = art;
          s.headline = art.headline;
          s.report = art.body.join(" ");
          // names to link: the ids the report lists, or else any player from either side that week it names
          const named = art.players || (state.lineups || []).filter((r) => +r.week === week && [m.home, m.away].includes(rosterOf(r.manager)) && art.body.some((t) => t.includes(r.player))).map((r) => r.player_id);
          s.mentions = [...new Set(named)].map((pid) => [pid, (state.players[pid] || {}).n]).filter((x) => x[1]);
          s.weight = weight + 500;
        }
        return s;
      });
      seasonHigh = Math.max(seasonHigh, weekHigh);
      stories.sort((a, b) => b.weight - a.weight);
      all.push({ week, stories, awards: hasXI ? buildAwards(week, games, sq, pick) : buildScoreAwards(week, games, pick), sq: hasXI ? sq : null,
        totw: hasXI ? bestEleven(Object.values(sq).flatMap((s) => s.xi)) : null });
    }
    return all;
  }
  function pickLine(kind, pool, pick) { return pick("line-" + kind, pool); }
  // data/articles.js: written match reports, keyed by gameweek and the two managers' usernames
  function articleFor(week, m) {
    return (window.MATER_ARTICLES || []).find((a) => +a.week === week &&
      ((rosterOf(a.home) === m.home && rosterOf(a.away) === m.away) || (rosterOf(a.home) === m.away && rosterOf(a.away) === m.home))) || null;
  }

  // awards: the always-on three plus the three most notable of the rest, each with a rotating title
  function buildAwards(week, games, sq, pick) {
    const T = state.teams.filter((t) => sq[t.rosterId]);
    const score = (t) => { const m = games.find((g) => g.home === t.rosterId || g.away === t.rosterId); return m ? (m.home === t.rosterId ? m.homePts : m.awayPts) : 0; };
    const proj = (t) => sq[t.rosterId].xi.reduce((a, p) => a + (p.proj || 0), 0);
    const starters = T.flatMap((t) => sq[t.rosterId].xi);
    const out = [];
    const award = (kind, who, stat, blurb, weight) => out.push({ kind, title: pick("award-" + kind, G_AWARDS[kind]), who, stat, blurb: possessive(blurb), weight });
    const top = [...T].sort((a, b) => score(b) - score(a));
    award("top", top[0], num(score(top[0]), 2), `The week's highest score.`, 1000);
    award("spoon", top[top.length - 1], num(score(top[top.length - 1]), 2), `The week's lowest score.`, 999);
    const potw = starters.reduce((a, b) => (b.pts > a.pts ? b : a));
    award("potw", potw, gp(potw.pts), `Best starter in the league for ${state.byRoster[potw.id].name}.`, 998);
    const benchers = T.flatMap((t) => sq[t.rosterId].bench).filter((p) => p.min > 0);
    if (benchers.length) { const b = benchers.reduce((a, c) => (c.pts > a.pts ? c : a)); award("bench", b, gp(b.pts), `Scored ${gp(b.pts)} on ${state.byRoster[b.id].name}'s bench.`, b.pts * 3); }
    const flop = starters.reduce((a, b) => (b.pts < a.pts ? b : a));
    if (flop.pts <= 0) award("flop", flop, gp(flop.pts), `Started for ${state.byRoster[flop.id].name} and cost them.`, 40 - flop.pts * 6);
    const res = games.map((m) => {
      const wH = m.homePts >= m.awayPts, W = state.byRoster[wH ? m.home : m.away], L = state.byRoster[wH ? m.away : m.home];
      return { W, L, ws: Math.max(m.homePts, m.awayPts), ls: Math.min(m.homePts, m.awayPts), margin: Math.abs(m.homePts - m.awayPts) };
    });
    const ups = res.filter((r) => sq[r.W.rosterId] && sq[r.L.rosterId]).map((r) => ({ ...r, gap: proj(r.L) - proj(r.W) })).sort((a, b) => b.gap - a.gap)[0];
    if (ups && ups.gap >= 8) award("upset", ups.W, `+${num(ups.gap, 1)}`, `Projected ${num(ups.gap, 1)} behind ${ups.L.name} and won anyway.`, 60 + ups.gap * 2);
    const allScores = T.map(score).sort((a, b) => b - a);
    const unlucky = res.map((r) => ({ ...r, beaten: allScores.filter((x) => x < r.ls).length })).sort((a, b) => b.ls - a.ls)[0];
    if (unlucky && unlucky.beaten >= 4) award("unlucky", unlucky.L, num(unlucky.ls, 2), `Would have beaten ${unlucky.beaten} of the other 7 clubs, but drew ${unlucky.W.name}.`, 50 + unlucky.beaten * 6);
    const lucky = [...res].sort((a, b) => a.ws - b.ws)[0];
    const lBeaten = allScores.filter((x) => x < lucky.ws).length;
    if (lBeaten <= 3) award("lucky", lucky.W, num(lucky.ws, 2), `Won with a score that only beats ${lBeaten} of the 8 this week.`, 55 - lBeaten * 5);
    const close = [...res].sort((a, b) => a.margin - b.margin)[0];
    if (close.margin < 6) award("photo", close.W, `by ${num(close.margin, 2)}`, `${close.W.name} ${num(close.ws, 2)}, ${close.L.name} ${num(close.ls, 2)}.`, 70 - close.margin * 5);
    const big = [...res].sort((a, b) => b.margin - a.margin)[0];
    if (big.margin >= 30) award("rout", big.W, `by ${num(big.margin, 2)}`, `${big.W.name} ${num(big.ws, 2)}, ${big.L.name} ${num(big.ls, 2)}.`, 30 + big.margin / 2);
    const vs = T.map((t) => ({ t, d: score(t) - proj(t) })).sort((a, b) => b.d - a.d);
    if (vs[0].d >= 15) award("over", vs[0].t, `+${num(vs[0].d, 1)}`, `Beat their projection by ${num(vs[0].d, 1)}.`, 35 + vs[0].d / 2);
    if (vs[vs.length - 1].d <= -15) award("under", vs[vs.length - 1].t, num(vs[vs.length - 1].d, 1), `Fell ${num(-vs[vs.length - 1].d, 1)} short of their projection.`, 30 - vs[vs.length - 1].d / 3);
    const line = (slots) => T.map((t) => ({ t, v: sq[t.rosterId].xi.filter((p) => slots.includes(p.slot)).reduce((a, p) => a + p.pts, 0) })).sort((a, b) => b.v - a.v)[0];
    const wall = line(["DEF", "GK"]), fire = line(["FWD"]), eng = line(["MID"]);
    award("wall", wall.t, num(wall.v, 2), `Most points from defence and goalkeeper.`, 20 + wall.v / 4);
    award("fire", fire.t, num(fire.v, 2), `Most points from the forward line.`, 20 + fire.v / 4);
    award("engine", eng.t, num(eng.v, 2), `Most points from midfield.`, 20 + eng.v / 4);
    const fixed = out.filter((a) => a.weight >= 998);
    // rotate the supporting cast: prefer the most notable, but nudge categories used last week down
    const rest = out.filter((a) => a.weight < 998).map((a) => ({ ...a, w: a.weight - (lastAwardKinds.has(a.kind) ? 25 : 0) })).sort((a, b) => b.w - a.w).slice(0, 4);
    lastAwardKinds = new Set(rest.map((a) => a.kind));
    return [...fixed, ...rest];
  }
  let lastAwardKinds = new Set();
  function buildScoreAwards(week, games, pick) {
    const rows = games.flatMap((m) => [{ t: state.byRoster[m.home], s: m.homePts }, { t: state.byRoster[m.away], s: m.awayPts }]).sort((a, b) => b.s - a.s);
    return [
      { kind: "top", title: pick("award-top", G_AWARDS.top), who: rows[0].t, stat: num(rows[0].s, 2), blurb: "The week's highest score." },
      { kind: "spoon", title: pick("award-spoon", G_AWARDS.spoon), who: rows[rows.length - 1].t, stat: num(rows[rows.length - 1].s, 2), blurb: "The week's lowest score." },
    ];
  }

  // best XI from everyone rostered that week (starters and bench), in the best-scoring legal shape
  // the highest-scoring legal eleven (1 GK + any G_FORMATIONS shape) from a pool of players who played
  function bestEleven(players) {
    const pool = players.filter((p) => p.min > 0);
    const byPos = (slot) => pool.filter((p) => posOf(p) === slot).sort((a, b) => b.pts - a.pts);
    const gk = byPos("GK")[0];
    let best = null;
    for (const f of G_FORMATIONS) {
      const [d, m, fw] = f.split("-").map(Number);
      const taken = new Set(gk ? [gk.pid] : []);
      const take = (slot, n) => byPos(slot).filter((p) => !taken.has(p.pid)).slice(0, n).map((p) => (taken.add(p.pid), p));
      const lines = { DEF: take("DEF", d), MID: take("MID", m), FWD: take("FWD", fw) };
      if (lines.DEF.length < d || lines.MID.length < m || lines.FWD.length < fw) continue;
      const total = (gk ? gk.pts : 0) + [...lines.DEF, ...lines.MID, ...lines.FWD].reduce((a, p) => a + p.pts, 0);
      if (!best || total > best.total) best = { f, gk, lines, total };
    }
    return best;
  }
  // Missed XI: best eleven from players left on a bench. Free Agent XI: best eleven from players on
  // nobody's roster, scored from Sleeper's weekly stats with the league's settings.
  const benchEleven = (wk) => bestEleven(Object.values(wk.sq).flatMap((s) => s.bench));
  function freeEleven(wk, statsWeeks) {
    const lines = ((statsWeeks || []).find((x) => x.week === wk.week) || {}).stats || {};
    const owned = new Set(Object.values(wk.sq).flatMap((s) => [...s.xi, ...s.bench]).map((p) => p.pid));
    return bestEleven(Object.entries(lines)
      .filter(([pid, l]) => !owned.has(pid) && l && l.min > 0 && state.players[pid] && state.players[pid].p !== "DEF")
      .map(([pid, l]) => ({ pid, name: state.players[pid].n, slot: null, pts: scorePts(l), min: l.min, id: null })));
  }
  const XI_KINDS = {
    totw: { label: "Team of the Week", aria: "Team of the week", img: (w) => `TEAM OF GW${w}`,
      note: () => "Best eleven from the players managers actually started that week, in whichever formation scores most." },
    missed: { label: "Missed XI", aria: "Missed eleven", img: (w) => `MISSED XI · GW${w}`,
      note: (wk) => `Best eleven left on a bench that week, in whichever formation scores most.${wk.missed && wk.totw && wk.missed.total > wk.totw.total ? ` It would have outscored the Team of the Week by ${num(wk.missed.total - wk.totw.total, 2)}.` : ""}` },
    free: { label: "Free Agent XI", aria: "Free agent eleven", img: (w) => `FREE AGENT XI · GW${w}`,
      note: () => "Best eleven nobody owned that week: all on the waiver wire, there for the taking." },
  };

  // Weekly finishing positions from the logged scores: ties share a place (two top scores are both 1st)
  function weekFinishes(week) {
    const rows = state.results.filter((m) => m.week === week).flatMap((m) => [{ id: m.home, s: m.homePts }, { id: m.away, s: m.awayPts }]);
    return rows.map((r) => ({ ...r, top: 1 + rows.filter((o) => o.s > r.s).length, low: 1 + rows.filter((o) => o.s < r.s).length }))
      .sort((a, b) => a.top - b.top);
  }
  function podiumHTML(week) {
    const f = weekFinishes(week);
    if (f.length < 3) return "";
    const spot = (r, place) => {
      const t = state.byRoster[r.id];
      return `<div class="podium__spot podium__spot--${place}">
        <div class="podium__club">${crest(t, "lg")}<b>${club(t)}</b><small>${esc(t.manager)}</small><span class="podium__pts">${num(r.s, 2)}</span></div>
        <div class="podium__block"><span>${place}</span></div>
      </div>`;
    };
    return `<section class="podium" aria-labelledby="podiumTitle">
      <h2 class="subhead" id="podiumTitle">Gameweek ${week} podium</h2>
      <div class="podium__stage">${spot(f[1], 2)}${spot(f[0], 1)}${spot(f[2], 3)}</div>
    </section>`;
  }
  // Season tracker: how often each club finished 1st, top 2, top 3, bottom 2 and dead last, through `week`
  function finishesHTML(week) {
    const weeks = [...new Set(state.results.map((m) => m.week))].filter((w) => w <= week).sort((a, b) => a - b);
    if (!weeks.length) return "";
    const tally = {};
    for (const w of weeks) for (const r of weekFinishes(w)) {
      const x = (tally[r.id] ||= { id: r.id, first: 0, top2: 0, top3: 0, mid: 0, bot2: 0, last: 0, sum: 0, n: 0 });
      if (r.top === 1) x.first++; if (r.top <= 2) x.top2++; if (r.top <= 3) x.top3++;
      if (r.low <= 2) x.bot2++; if (r.low === 1) x.last++;
      if (r.top > 3 && r.low > 2) x.mid++;   // mid-table: neither top 3 nor bottom 2, so top 3 + mid + bottom 2 = weeks
      x.sum += r.top; x.n++;
    }
    const rows = Object.values(tally).sort((a, b) => b.first - a.first || b.top2 - a.top2 || b.top3 - a.top3 || a.bot2 - b.bot2 || a.sum / a.n - b.sum / b.n);
    const cols = [["first", "1st", true], ["top2", "Top 2", true], ["top3", "Top 3", true], ["mid", "Mid-table", null], ["bot2", "Bottom 2", false], ["last", "Last", false]];
    const max = Object.fromEntries(cols.map(([k]) => [k, Math.max(...rows.map((r) => r[k]))]));
    return `<section class="finishes" aria-labelledby="finTitle">
      <div class="finishes__head"><h2 class="subhead" id="finTitle">Weekly finishes</h2><p>Through Gameweek ${week} · ${weeks.length} gameweek${weeks.length > 1 ? "s" : ""}</p></div>
      <div class="table-scroll"><table class="finishes__table">
        <thead><tr><th scope="col">Club</th>${cols.map(([, l]) => `<th scope="col">${l}</th>`).join("")}<th scope="col">Avg finish</th></tr></thead>
        <tbody>${rows.map((r) => { const t = state.byRoster[r.id]; return `<tr>
          <th scope="row">${crest(t)}<span class="fin__name">${club(t)}</span></th>
          ${cols.map(([k, , good]) => `<td class="${good !== null && r[k] && r[k] === max[k] ? (good ? "is-lead" : "is-shame") : ""}${good === null ? " is-mid" : ""}${r[k] ? "" : " is-zero"}">${r[k]}</td>`).join("")}
          <td>${num(r.sum / r.n, 1)}</td></tr>`; }).join("")}</tbody>
      </table></div>
      <p class="chart-note">Finishing position by points scored that gameweek, out of ${state.teams.length}; ties share a place. Mid-table = neither top 3 nor bottom 2, so Top 3 + Mid-table + Bottom 2 = gameweeks played. Green = most of the good kind, red = most of the bad kind.</p>
    </section>`;
  }

  // ---- rendering ----
  const gz = { data: null, week: null, xi: "totw", stats: null };
  const GZ_TAGS = { derby: "Derby day", thriller: "Nail-biter", starLoss: "Losing effort", rout: "Blowout", upset: "Upset", star: "Star turn", benchRegret: "Bench regret",
    seasonHigh: "Season high", shootout: "Shootout", snoozer: "Grind", streak: "On a run", skid: "Crisis", firstWin: "First win", win: "Result", draw: "Draw" };
  const SITE_URL = "https://nicogee01.github.io/mater-league/";
  // built once the player list is in (surnames and positions come from it); cached after that
  function gazetteData() {
    if (gz.data) return gz.data;
    lastAwardKinds = new Set();
    const d = buildGazette();
    if (Object.keys(state.players || {}).length) gz.data = d;
    return d;
  }
  // turn the players a report mentions into tappable names
  function linkNames(text, mentions = []) {
    let html = esc(text);
    for (const [pid, name] of mentions) html = html.split(esc(name)).join(plink(pid, name));
    return html;
  }
  // the Gazette's (fictional) writers, from data/articles.js: each has a voice, clubs they champion and clubs they doubt
  function writerLine(art) {
    const w = art && art.by && (window.MATER_WRITERS || {})[art.by];
    if (!w) return "";
    return `<button type="button" class="gz-story__writer" data-writer="${esc(art.by)}" title="More from ${esc(w.name)}"><span class="gz-story__writer-mark" aria-hidden="true">${esc(initials(w.name))}</span><span>By <b>${esc(w.name)}</b> <small>(${esc(w.from)})</small><em>${esc(w.role)}</em></span></button>`;
  }
  // "The desk": every writer, under the week's stories
  function deskHTML() {
    const W = window.MATER_WRITERS || {};
    const ids = Object.keys(W);
    if (!ids.length) return "";
    const count = (id) => (window.MATER_ARTICLES || []).filter((a) => a.by === id).length;
    return `<section class="gz-desk" aria-label="The writers"><h2 class="subhead">The desk</h2>
      <p class="gz-desk__lede">Six writers, six points of view. Every report is checked against Sleeper; the opinions are their own.</p>
      <div class="gz-desk__list">${ids.map((id) => { const w = W[id];
        return `<button type="button" class="gz-desk__card" data-writer="${esc(id)}"><span class="gz-story__writer-mark" aria-hidden="true">${esc(initials(w.name))}</span>
          <span><b>${esc(w.name)}</b><small>${esc(w.from)}</small><em>${esc(w.voice || w.role)}</em><i>${count(id)} report${count(id) === 1 ? "" : "s"}</i></span></button>`; }).join("")}</div></section>`;
  }
  function openWriter(id) {
    const w = (window.MATER_WRITERS || {})[id];
    if (!w) return;
    let dlg = $("#writerDlg");
    if (!dlg) {
      document.body.insertAdjacentHTML("beforeend", `<dialog class="pd wr-dlg" id="writerDlg" aria-labelledby="writerDlgTitle"><button type="button" class="pd__close" aria-label="Close">×</button><div id="writerDlgBody"></div></dialog>`);
      dlg = $("#writerDlg");
      dlg.addEventListener("click", (e) => {
        if (e.target === dlg || e.target.closest(".pd__close")) { dlg.close(); return; }
        const go = e.target.closest("[data-gostory]");
        if (!go) return;
        dlg.close();
        const [wk, sid] = go.dataset.gostory.split("|");
        gz.week = +wk; history.replaceState(null, "", `#gw${wk}`); renderGazette();
        const el = document.getElementById(sid);
        if (el) window.scrollTo(0, el.getBoundingClientRect().top + scrollY - 90);
      });
    }
    const team = (m) => { const t = teamByManagerAny(m); return t ? `${crest(t)}<b>${club(t)}</b>` : esc(m); };
    const arts = (window.MATER_ARTICLES || []).filter((a) => a.by === id).sort((a, b) => b.week - a.week);
    const res = (a) => (state.results || []).find((m) => m.week === +a.week && [m.home, m.away].includes(rosterOf(a.home)) && [m.home, m.away].includes(rosterOf(a.away)));
    $("#writerDlgBody").innerHTML = `
      <header class="wr-head"><span class="gz-story__writer-mark wr-mark" aria-hidden="true">${esc(initials(w.name))}</span>
        <div><h2 class="pd__name" id="writerDlgTitle">${esc(w.name)}</h2><p class="pd__meta">${esc(w.from)} · ${esc(w.role)}</p></div></header>
      <div class="wr-body">
        ${w.voice ? `<p class="wr-voice">${esc(w.voice)}</p>` : ""}
        <p class="wr-bio">${esc(w.bio || "")}</p>
        ${(w.beat || []).length ? `<p class="wr-row"><span>Champions</span>${w.beat.map(team).join("")}</p>` : ""}
        ${(w.doubts || []).length ? `<p class="wr-row wr-row--doubt"><span>Not convinced by</span>${w.doubts.map(team).join("")}</p>` : ""}
        <h3 class="wr-sub">${arts.length} report${arts.length === 1 ? "" : "s"}</h3>
        <ul class="wr-list">${arts.map((a) => { const m = res(a); const sid = m ? `gw${a.week}-${m.home}-${m.away}` : "";
          return `<li><button type="button" data-gostory="${a.week}|${sid}"><span class="wr-gw">GW${a.week}</span><span class="wr-hl">${esc(a.headline)}</span>${m ? `<small>${club(state.byRoster[m.home])} ${num(m.homePts, 2)}–${num(m.awayPts, 2)} ${club(state.byRoster[m.away])}</small>` : ""}</button></li>`; }).join("")}</ul>
      </div>`;
    if (!dlg.open) dlg.showModal();
  }
  // a writer's clubs are listed by Sleeper username, any case
  function teamByManagerAny(m) { return state.teams.find((t) => t.manager.toLowerCase() === String(m).toLowerCase()); }
  function storyCard(s, lead) {
    const id = `gw${s.week}-${s.match.home}-${s.match.away}`;
    return `<article class="gz-story${lead ? " gz-story--lead" : ""}${s.article ? " gz-story--report" : ""}${s.derby ? ` is-derby derby--${esc(s.derby.slug)}` : ""}" id="${id}">
      <p class="gz-story__tag"><span>${GZ_TAGS[s.type] || "Result"}</span>${s.derby ? `<em class="dt dt--${esc(s.derby.slug)}">${esc(s.derby.name)}</em>` : ""}</p>
      <h3 class="gz-story__head">${esc(s.headline)}</h3>
      ${writerLine(s.article)}
      <p class="gz-story__score">${crest(s.W)}<b>${club(s.W)}</b><span class="gz-count" data-to="${s.ws}">${num(s.ws, 2)}</span><i>–</i><span class="gz-count" data-to="${s.ls}">${num(s.ls, 2)}</span><b>${club(s.L)}</b>${crest(s.L)}</p>
      ${s.article ? `<div class="gz-story__report">${s.article.body.map((para) => `<p>${linkNames(para, s.mentions)}</p>`).join("")}</div>
      <p class="gz-story__byline">Match report · Gameweek ${s.week}</p>` : `<p class="gz-story__body">${linkNames(s.report, s.mentions)}</p>`}
      <div class="gz-share">
        <button type="button" class="gz-btn" data-share="${id}">Share to chat</button>
        <button type="button" class="gz-btn gz-btn--ghost" data-img="${id}">Save image</button>
      </div>
    </article>`;
  }
  function renderGazette() {
    const root = $("#gzRoot");
    if (!root) return;
    const data = gazetteData();
    if (!data.length) { root.innerHTML = `<p class="pending-note">No gameweeks logged yet.</p>`; return; }
    const fromHash = +(location.hash.match(/gw(\d+)/) || [])[1];
    if (gz.week == null) gz.week = data.some((d) => d.week === fromHash) ? fromHash : data[data.length - 1].week;
    const wk = data.find((d) => d.week === gz.week) || data[data.length - 1];
    scrollWeekChip("#gzWeeks");
    $("#gzWeeks").innerHTML = data.map((d) => `<button type="button" class="chip${d.week === wk.week ? " is-active" : ""}" data-gzweek="${d.week}" aria-pressed="${d.week === wk.week}">GW${d.week}</button>`).join("");
    const [lead, ...rest] = wk.stories;
    const who = (a) => (a.who.rosterId ? `${crest(a.who)}<b>${club(a.who)}</b>` : `<span class="gz-award__photo" data-photo="${esc(a.who.pid)}" data-player="${esc(a.who.pid)}" data-name="${esc(a.who.name)}"><span>${esc(initials(a.who.name))}</span></span><b>${plink(a.who.pid, a.who.name)}</b><small>${club(state.byRoster[a.who.id])}</small>`);
    // the Missed XI comes from the benches; the Free Agent XI needs every player's stats for the week
    if (wk.sq && !wk.missed) wk.missed = benchEleven(wk);
    if (wk.sq && !wk.free && gz.stats) wk.free = freeEleven(wk, gz.stats);
    if (document.body.dataset.page === "awards" && gz.xi === "free" && wk.sq && !gz.stats && Object.keys(state.players || {}).length && !gz.statsLoading) {
      gz.statsLoading = true;
      loadWeeklyStats().then((s) => { gz.stats = s; renderGazette(); }).catch(() => {});
    }
    const kind = XI_KINDS[gz.xi] ? gz.xi : "totw", K = XI_KINDS[kind];
    const t = wk[kind];
    const pl = (p) => `<div class="pl" data-player="${esc(p.pid)}" data-name="${esc(p.name)}" role="button" tabindex="0"><span class="pl__photo" data-photo="${esc(p.pid)}"><span>${esc(initials(p.name))}</span></span><span class="pl__proj">${gp(p.pts)}</span><span class="pl__name">${esc(surname(p.pid, p.name))}</span><span class="pl__club">${p.id ? `${esc(state.byRoster[p.id].name)}${p.slot === "BN" ? " · bench" : ""}` : "Free agent"}</span></div>`;
    const eleven = (x) => [x.gk, ...x.lines.DEF, ...x.lines.MID, ...x.lines.FWD].filter(Boolean);
    const xiNote = K.note(wk);
    // gazette.html: the paper (headlines + reports). awards.html: the two XIs + the weekly awards.
    const awardsPage = document.body.dataset.page === "awards";
    const written = wk.stories.filter((s) => s.article).length, latest = wk.week === data[data.length - 1].week;
    // each gameweek gets a full report on its biggest match (every derby, or the lead story); until it's in, say so
    const soon = latest && !written ? `<aside class="gz-soon" role="status">
        <p class="gz-soon__tag">Coming soon</p>
        <h2 class="gz-soon__head">The Gameweek ${wk.week} Gazette is on its way</h2>
        <p>The match report on the week's biggest game is being written. Until then, here are the quick takes from the scores.</p>
      </aside>` : "";
    const front = `${soon}
      <div class="gz-front">
        ${storyCard(lead, true)}
        <div class="gz-side">${rest.map((s) => storyCard(s, false)).join("")}</div>
      </div>`;
    const awards = `
      <section class="gz-awards" aria-labelledby="gzAwardsTitle">
        <h2 class="subhead" id="gzAwardsTitle">Gameweek ${wk.week} awards</h2>
        <div class="gz-award-grid">${wk.awards.map((a) => `
          <div class="gz-award gz-award--${a.kind}">
            <p class="gz-award__title">${esc(a.title)}</p>
            <p class="gz-award__who">${who(a)}</p>
            <p class="gz-award__stat">${esc(a.stat)}</p>
            <p class="gz-award__blurb">${esc(a.blurb)}</p>
          </div>`).join("")}</div>
      </section>`;
    const xis = `
      ${wk.sq ? `<section class="gz-totw" aria-labelledby="gzTotwTitle">
        <div class="filters gz-xi-tabs" role="group" aria-label="Which eleven">
          ${Object.entries(XI_KINDS).map(([k, v]) => `<button type="button" class="chip${k === kind ? " is-active" : ""}" data-gzxi="${k}" aria-pressed="${k === kind}">${v.label}</button>`).join("")}
        </div>
        ${t ? `<div class="gz-totw__head"><h2 class="subhead" id="gzTotwTitle">${K.label}</h2><p><b>${t.f}</b> · ${num(t.total, 2)} pts</p>
          <button type="button" class="gz-btn gz-btn--ghost" data-img="${kind}">Save image</button></div>
        <div class="pitch gz-pitch" role="img" aria-label="${K.aria} in a ${t.f}: ${esc(eleven(t).map((p) => p.name).join(", "))}">
          ${PITCH_LINES}
          <div class="pitch__row">${t.gk ? pl(t.gk) : ""}</div>
          <div class="pitch__row">${t.lines.DEF.map(pl).join("")}</div>
          <div class="pitch__row">${t.lines.MID.map(pl).join("")}</div>
          <div class="pitch__row">${t.lines.FWD.map(pl).join("")}</div>
        </div>
        <p class="chart-note">${esc(xiNote)}</p>` : `<p class="pending-note">${kind === "free" ? "Scouting the waiver wire…" : "Not enough players for a full eleven this week."}</p>`}
      </section>` : `<p class="pending-note">Team of the Week needs that gameweek's lineups.</p>`}`;
    // a quiet button at the very bottom: the recap image is built only when it's tapped
    const recap = `<div class="recap-dl">
        <button type="button" class="gz-btn gz-btn--ghost" data-recap="${wk.week}">Download GW${wk.week} recap (2 images)</button>
      </div>`;
    root.innerHTML = awardsPage ? podiumHTML(wk.week) + xis + awards + finishesHTML(wk.week) + recap : front + deskHTML();
    if (Object.keys(state.players || {}).length) loadPhotos($$("[data-photo]", root).map((e) => e.dataset.photo), root);
    countUp(root);
  }
  function renderHomeNews() {
    const el = $("#homeNews");
    if (!el) return;
    const data = gazetteData();
    if (!data.length) { el.closest("section").hidden = true; return; }
    const wk = data[data.length - 1];
    el.innerHTML = wk.stories.slice(0, 3).map((s, i) => `
      <a class="hn-item${i === 0 ? " hn-item--lead" : ""}${s.derby ? ` is-derby derby--${esc(s.derby.slug)}` : ""}" href="gazette.html#gw${s.week}-${s.match.home}-${s.match.away}">
        <span class="hn-item__tag">GW${s.week} · ${GZ_TAGS[s.type] || "Result"}</span>
        <b class="hn-item__head">${esc(s.headline)}</b>
        <span class="hn-item__score">${esc(s.W.name)} ${num(s.ws, 2)}–${num(s.ls, 2)} ${esc(s.L.name)}</span>
      </a>`).join("");
  }
  // headline strip on each matchup card
  function storyFor(week, home) {
    const wk = gazetteData().find((d) => d.week === week);
    return wk && wk.stories.find((s) => s.match.home === home);
  }

  // scores tick up when they scroll into view
  function countUp(root) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const els = $$(".gz-count:not(.is-counted)", root);
    const io = new IntersectionObserver((entries) => entries.forEach((e) => {
      if (!e.isIntersecting) return;
      io.unobserve(e.target);
      const el = e.target, to = +el.dataset.to, t0 = performance.now(), dur = 900;
      el.classList.add("is-counted");
      const step = (t) => { const k = Math.min(1, (t - t0) / dur), v = to * (1 - Math.pow(1 - k, 3)); el.textContent = num(v, 2); if (k < 1) requestAnimationFrame(step); };
      requestAnimationFrame(step);
    }), { threshold: 0.4 });
    els.forEach((el) => io.observe(el));
  }

  // ---- sharing: text for the group chat, and a picture ----
  function findStory(id) {
    for (const wk of gazetteData()) for (const s of wk.stories) if (`gw${s.week}-${s.match.home}-${s.match.away}` === id) return s;
    return null;
  }
  const OPENERS = ["📰 This just in:", "🚨 Breaking:", "🗞️ From the Gazette:", "⚽ Full time:", "📣 Hot off the press:", "🔥 Gameweek {w}:", "🎙️ Stop the press:"];
  async function shareStory(id, btn) {
    const s = findStory(id);
    if (!s) return;
    const open = OPENERS[ghash(id) % OPENERS.length].replace("{w}", s.week);
    const text = `${open} ${s.headline}\n${s.W.name} ${num(s.ws, 2)}–${num(s.ls, 2)} ${s.L.name}`;
    const url = `${SITE_URL}gazette.html#${id}`;
    try {
      if (navigator.share) { await navigator.share({ title: s.headline, text, url }); return; }
    } catch (_) { return; }
    try { await navigator.clipboard.writeText(`${text}\n${url}`); flash(btn, "Copied, paste it in the chat"); }
    catch (_) { flash(btn, "Couldn't copy"); }
  }
  function flash(btn, msg) { const o = btn.textContent; btn.textContent = msg; btn.disabled = true; setTimeout(() => { btn.textContent = o; btn.disabled = false; }, 2200); }
  function wrapText(ctx, text, x, y, maxW, lh) {
    const words = text.split(" "); let line = "", yy = y;
    for (const w of words) { const t = line ? line + " " + w : w; if (ctx.measureText(t).width > maxW && line) { ctx.fillText(line, x, yy); line = w; yy += lh; } else line = t; }
    if (line) ctx.fillText(line, x, yy);
    return yy;
  }
  async function saveImage(id, btn) {
    await document.fonts.ready;
    const c = document.createElement("canvas"), W = 1080, H = 1080;
    c.width = W; c.height = H;
    const x = c.getContext("2d");
    const g = x.createLinearGradient(0, 0, W, H); g.addColorStop(0, "#0b1f3a"); g.addColorStop(1, "#16335e");
    x.fillStyle = g; x.fillRect(0, 0, W, H);
    x.fillStyle = "#c8102e"; x.fillRect(0, 0, W, 14);
    x.fillStyle = "#e6c47a"; x.font = "700 34px 'Barlow Condensed', sans-serif"; x.textBaseline = "top";
    x.fillText("THE MATER LEAGUE GAZETTE", 72, 72);
    if (XI_KINDS[id]) {
      const wk = gazetteData().find((d) => d.week === gz.week), t = wk && wk[id];
      if (!t) return;
      x.fillStyle = "#fbf7ee"; x.font = "96px Anton, Impact, sans-serif"; x.fillText(XI_KINDS[id].img(wk.week), 72, 130);
      x.font = "600 34px Barlow, sans-serif"; x.fillStyle = "#d5dbe6"; x.fillText(`${t.f} · ${num(t.total, 2)} points`, 72, 250);
      const rows = [t.lines.FWD, t.lines.MID, t.lines.DEF, [t.gk].filter(Boolean)];
      x.fillStyle = "#0f6c36"; x.fillRect(72, 320, W - 144, 680);
      x.strokeStyle = "rgba(255,255,255,0.5)"; x.lineWidth = 3; x.strokeRect(72, 320, W - 144, 680);
      rows.forEach((r, ri) => r.forEach((p, i) => {
        const cx = 72 + ((W - 144) * (i + 1)) / (r.length + 1), cy = 390 + ri * 165;
        x.fillStyle = "#0b1f3a"; x.beginPath(); x.arc(cx, cy, 34, 0, Math.PI * 2); x.fill();
        const label = gp(p.pts);
        x.fillStyle = "#e6c47a"; x.font = `${label.length > 3 ? 22 : 30}px Anton, Impact, sans-serif`; x.textAlign = "center"; x.fillText(label, cx, cy - (label.length > 3 ? 12 : 16));
        x.fillStyle = "#fbf7ee"; x.font = "700 24px Barlow, sans-serif"; x.fillText(surname(p.pid, p.name).slice(0, 14), cx, cy + 42);
        x.textAlign = "left";
      }));
    } else {
      const s = findStory(id);
      if (!s) return;
      x.fillStyle = "#ff5468"; x.font = "700 30px 'Barlow Condensed', sans-serif"; x.fillText(`GAMEWEEK ${s.week} · ${(GZ_TAGS[s.type] || "RESULT").toUpperCase()}${s.derby ? " · " + s.derby.name.toUpperCase() : ""}`, 72, 130);
      x.fillStyle = "#fbf7ee"; x.font = "88px Anton, Impact, sans-serif";
      const end = wrapText(x, s.headline.toUpperCase(), 72, 200, W - 144, 100);
      x.font = "700 40px Barlow, sans-serif"; x.fillStyle = "#d5dbe6";
      x.fillText(s.W.name, 72, end + 160); x.fillText(s.L.name, 72, end + 260);
      x.font = "84px Anton, Impact, sans-serif"; x.textAlign = "right";
      x.fillStyle = "#e6c47a"; x.fillText(num(s.ws, 2), W - 72, end + 140);
      x.fillStyle = "#a9b4c6"; x.fillText(num(s.ls, 2), W - 72, end + 240);
      x.textAlign = "left";
      let y = end + 360;
      if (s.star && y < H - 260) {
        x.fillStyle = "#e6c47a"; x.font = "700 28px 'Barlow Condensed', sans-serif"; x.fillText("TOP SCORER", 72, y);
        x.fillStyle = "#fbf7ee"; x.font = "700 36px Barlow, sans-serif"; x.fillText(`${s.star.name} · ${gp(s.star.pts)} pts`, 72, y + 38);
        y += 120;
      }
      x.strokeStyle = "rgba(255,255,255,0.18)"; x.lineWidth = 2; x.beginPath(); x.moveTo(72, y - 24); x.lineTo(W - 72, y - 24); x.stroke();
      x.fillStyle = "#d5dbe6"; x.font = "500 30px Barlow, sans-serif";
      const words = s.report.split(" "); let line = "", yy = y;
      for (const w of words) {
        const t = line ? line + " " + w : w;
        if (x.measureText(t).width > W - 144 && line) { if (yy + 84 > H - 90) { x.fillText(line + "…", 72, yy); line = ""; break; } x.fillText(line, 72, yy); line = w; yy += 42; } else line = t;
      }
      if (line) x.fillText(line, 72, yy);
    }
    x.fillStyle = "#a9b4c6"; x.font = "600 26px Barlow, sans-serif"; x.fillText("nicogee01.github.io/mater-league", 72, H - 60);
    c.toBlob(async (blob) => {
      const file = new File([blob], `mater-${id}.png`, { type: "image/png" });
      try { if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); return; } } catch (_) { return; }
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      flash(btn, "Saved");
    }, "image/png");
  }
  document.addEventListener("click", (e) => {
    const w = e.target.closest("[data-gzweek]");
    if (w) { gz.week = +w.dataset.gzweek; history.replaceState(null, "", `#gw${gz.week}`); renderGazette(); return; }
    const rb = e.target.closest("[data-recap]");
    if (rb) { shareRecap(+rb.dataset.recap, rb); return; }
    const xb = e.target.closest("[data-gzxi]");
    if (xb) { gz.xi = xb.dataset.gzxi; renderGazette(); return; }
    const sb = e.target.closest("[data-share]");
    if (sb) { shareStory(sb.dataset.share, sb); return; }
    const ib = e.target.closest("[data-img]");
    if (ib) { saveImage(ib.dataset.img, ib); return; }
    const wr = e.target.closest("[data-writer]");
    if (wr) openWriter(wr.dataset.writer);
  });

  // ---------- DRAFT BOARD ----------
  // Every pick from Sleeper's draft, with how it's paying off: "M1 → M5" = drafted as the 1st
  // midfielder, now the 5th-best midfielder by season points. Ranks use the drafted position.
  const DRAFT_POS = { GK: "GK", D: "DEF", M: "MID", F: "FWD" };
  const DRAFT_POS_LONG = { GK: "goalkeeper", D: "defender", M: "midfielder", F: "forward" };
  const draft = { data: null, team: null, pos: "", val: "" };
  async function loadDraft() {
    const d = (await get(`/league/${LEAGUE_ID}/drafts`))[0];
    if (!d) return null;
    const [full, picks] = await Promise.all([get(`/draft/${d.draft_id}`), get(`/draft/${d.draft_id}/picks`)]);
    return { full, picks: picks.sort((a, b) => a.pick_no - b.pick_no) };
  }
  function buildDraft(raw) {
    const pts = state.seasonPts || {};
    const teams = raw.full.settings.teams;
    const owner = {};
    state.teams.forEach((t) => t.players.forEach((pid) => (owner[pid] = t.rosterId)));
    // season rank within each position, across every player with points
    const rankOf = {};
    // a player counts at every position Sleeper lists him at (Saka is F and M), plus the one he was drafted at
    const draftedAt = {};
    raw.picks.forEach((p) => ((draftedAt[p.metadata.position] ||= new Set()).add(p.player_id)));
    for (const pos of Object.keys(DRAFT_POS)) {
      Object.keys(pts).filter((pid) => { const pl = state.players[pid] || {}; return (pl.ps || []).includes(pos) || pl.p === pos || (draftedAt[pos] && draftedAt[pos].has(pid)); })
        .sort((a, b) => pts[b] - pts[a]).forEach((pid, i) => (rankOf[pid + "|" + pos] = i + 1));
    }
    const seen = {};
    const picks = raw.picks.map((p) => {
      const pos = p.metadata.position;
      const draftRank = (seen[pos] = (seen[pos] || 0) + 1);
      const seasonRank = rankOf[p.player_id + "|" + pos] || null;
      const now = owner[p.player_id] || null;
      return {
        pid: p.player_id, round: p.round, no: p.pick_no, slot: p.draft_slot, roster: p.roster_id, pos,
        name: `${p.metadata.first_name || ""} ${p.metadata.last_name || ""}`.trim(), last: p.metadata.last_name || p.metadata.first_name || "",
        club: p.metadata.team_abbr || "", team: p.metadata.team || "",
        label: `${p.round}.${String(((p.pick_no - 1) % teams) + 1).padStart(2, "0")}`,
        draftRank, seasonRank, delta: seasonRank ? draftRank - seasonRank : null, pts: pts[p.player_id] ?? 0, now,
        min: ((state.playerTotals || {})[p.player_id] || {}).min || 0, inj: (state.players[p.player_id] || {}).i || "",
      };
    });
    const slots = Array.from({ length: teams }, (_, i) => raw.full.slot_to_roster_id[i + 1]);
    return { picks, slots, rounds: raw.full.settings.rounds, teams };
  }
  const deltaTxt = (x) => (x.delta == null ? "" : x.delta > 0 ? `▲${x.delta}` : x.delta < 0 ? `▼${-x.delta}` : "=");
  function renderDraft() {
    const board = $("#draftBoard");
    if (!board || !draft.data) return;
    const { picks, slots, rounds, teams } = draft.data;
    const T = (id) => state.byRoster[id];
    // summary: steals, busts (from the first six rounds, where it hurts), and each club's haul
    const ranked = picks.filter((x) => x.delta != null);
    const steals = [...ranked].sort((a, b) => b.delta - a.delta || b.pts - a.pts).slice(0, 3);
    // busts only count players who've had a fair go: half the minutes available so far, and not flagged injured
    const fairMin = 0.5 * 90 * (state.scoredWeeks || 1);
    const busts = ranked.filter((x) => x.round <= 6 && x.min >= fairMin && !x.inj).sort((a, b) => a.delta - b.delta || a.pts - b.pts).slice(0, 3);
    const haul = slots.map((id) => ({ id, pts: picks.filter((x) => x.roster === id).reduce((a, x) => a + x.pts, 0), kept: picks.filter((x) => x.roster === id && x.now === id).length }))
      .sort((a, b) => b.pts - a.pts);
    const mini = (x, cls) => `<li class="db-mini ${cls}" data-pid="${esc(x.pid)}"><span class="db-mini__photo" data-photo="${esc(x.pid)}"><span>${esc(initials(x.name))}</span></span>
      <span class="db-mini__who"><b>${esc(x.name)}</b><small>${x.label} · ${club(T(x.roster))}</small></span>
      <span class="db-mini__rank"><b>${DRAFT_POS[x.pos][0]}${x.draftRank} → ${DRAFT_POS[x.pos][0]}${x.seasonRank}</b><small>${num(x.pts, 0)} pts</small></span></li>`;
    $("#draftSummary").innerHTML = `
      <section class="db-card db-card--up db-sum__steals"><h2 class="db-card__title">Steals</h2><ol>${steals.map((x) => mini(x, "up")).join("")}</ol></section>
      <section class="db-card db-card--down db-sum__busts"><h2 class="db-card__title">Busts so far <small>rounds 1–6, regular starters only</small></h2><ol>${busts.map((x) => mini(x, "down")).join("")}</ol></section>
      <section class="db-card db-sum__haul"><h2 class="db-card__title">Draft haul <small>points from each club's picks</small></h2>
        <ol class="db-haul">${haul.map((h, i) => `<li><span class="db-haul__n">${i + 1}</span>${crest(T(h.id))}<b>${club(T(h.id))}</b><span>${num(h.pts, 0)}<small>${h.kept}/${rounds} kept</small></span></li>`).join("")}</ol></section>`;
    // board: one column per draft slot, one row per round (snake: even rounds run right to left)
    const head = `<div class="db-corner">Round</div>${slots.map((id, i) => `<button type="button" class="db-team${draft.team === id ? " is-on" : ""}" data-team="${id}" aria-pressed="${draft.team === id}"><span class="db-team__slot">${i + 1}</span>${crest(T(id))}<b>${club(T(id))}</b></button>`).join("")}`;
    let body = "";
    for (let r = 1; r <= rounds; r++) {
      body += `<div class="db-round"><b>${r}</b><span aria-hidden="true">${r % 2 ? "→" : "←"}</span></div>`;
      for (let s = 1; s <= teams; s++) {
        const x = picks.find((p) => p.round === r && p.slot === s);
        if (!x) { body += `<div class="db-pick is-empty"></div>`; continue; }
        const gone = x.now !== x.roster;
        const cls = x.delta == null ? "" : x.delta > 0 ? "up" : x.delta < 0 ? "down" : "flat";
        const valOk = !draft.val || (draft.val === "up" ? x.delta > 0 : x.delta < 0);
        const dim = (draft.team && x.roster !== draft.team) || (draft.pos && x.pos !== draft.pos) || !valOk;
        const hl = draft.team && x.roster === draft.team;
        body += `<button type="button" class="db-pick pos-${x.pos}${gone ? " is-gone" : ""}${dim ? " is-dim" : ""}${hl ? " is-hl" : ""}" data-pid="${esc(x.pid)}" data-team="${x.roster}" data-pos="${x.pos}">
          <span class="db-pick__top"><span class="db-pick__no">${x.label}</span><span class="db-pick__pos">${DRAFT_POS[x.pos]}</span></span>
          <span class="db-pick__who"><span class="db-pick__photo" data-photo="${esc(x.pid)}"><span>${esc(initials(x.name))}</span></span><span class="db-pick__name">${esc(x.last)}<small>${clubLogo(x.team)}${esc(x.club)}</small></span></span>
          <span class="db-pick__rank ${cls}">${x.seasonRank ? `${DRAFT_POS[x.pos][0]}${x.draftRank} → ${DRAFT_POS[x.pos][0]}${x.seasonRank} <i>${deltaTxt(x)}</i>` : `${DRAFT_POS[x.pos][0]}${x.draftRank} · no points yet`}</span>
          ${gone ? `<span class="db-pick__gone">${x.now ? `Now at ${esc(T(x.now).name)}` : "Dropped"}</span>` : ""}
        </button>`;
      }
    }
    board.style.setProperty("--teams", teams);
    board.innerHTML = head + body;
    board.dataset.team = draft.team || "";
    board.dataset.pos = draft.pos || "";
    loadPhotos([...new Set($$("[data-photo]", document).map((e) => e.dataset.photo))], document.querySelector("main"));
  }
  function draftTip(el) {
    const x = draft.data.picks.find((p) => p.pid === el.dataset.pid);
    if (!x) return "";
    const L = DRAFT_POS_LONG[x.pos], owner = state.byRoster[x.roster];
    return `<b>${esc(x.name)} · ${x.label}</b><span>Drafted by ${club(owner)} as the ${ordinal(x.draftRank)} ${L}</span>
      <span>${x.seasonRank ? `Now the ${ordinal(x.seasonRank)}-best ${L}: <strong>${num(x.pts)}</strong> pts` : "No points yet this season"}</span>
      <span>${num(x.min, 0)} minutes played${x.inj ? ` · <strong>${esc(x.inj)}</strong>` : ""}</span>
      <span>${x.now === x.roster ? `Still at ${club(owner)}` : x.now ? `Now at ${club(state.byRoster[x.now])}` : "Dropped: free agent"}</span>`;
  }
  // desktop: arrow buttons and click-and-drag to move the board sideways (phones just swipe)
  function bindDraftScroll() {
    const sc = $(".db-scroll"), prev = $("#dbPrev"), next = $("#dbNext");
    if (!sc || sc.dataset.bound) return;
    sc.dataset.bound = "1";
    const sync = () => {
      const max = sc.scrollWidth - sc.clientWidth;
      prev.disabled = sc.scrollLeft <= 2; next.disabled = sc.scrollLeft >= max - 2;
      $(".db-nav").hidden = max <= 2;
    };
    const step = (dir) => sc.scrollBy({ left: dir * Math.max(260, sc.clientWidth * 0.7), behavior: reduceMotion() ? "auto" : "smooth" });
    prev.addEventListener("click", () => step(-1));
    next.addEventListener("click", () => step(1));
    sc.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    let drag = null, moved = false;
    sc.addEventListener("pointerdown", (e) => { if (e.pointerType !== "mouse" || e.button !== 0) return; drag = { x: e.clientX, left: sc.scrollLeft }; moved = false; });
    window.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x;
      if (Math.abs(dx) > 5) { moved = true; sc.classList.add("is-dragging"); hideTip(); }
      if (moved) sc.scrollLeft = drag.left - dx;
    });
    window.addEventListener("pointerup", () => { drag = null; setTimeout(() => sc.classList.remove("is-dragging"), 0); });
    // a drag shouldn't count as tapping the pick it ended on
    sc.addEventListener("click", (e) => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);
    sync();
  }
  async function initDraft() {
    if (!$("#draftBoard")) return;
    try {
      const raw = await loadDraft();
      if (!raw) { $("#draftBoard").innerHTML = `<p class="pending-note">No draft found for this league.</p>`; return; }
      draft.data = buildDraft(raw);
      renderDraft();
      bindDraftScroll();
      // on phones a tap opens the player panel, so swiping the board shouldn't flash tooltips
      bindTip($("#draftBoard"), ".db-pick[data-pid]", draftTip, { touch: false });
      bindTip($("#draftSummary"), ".db-mini", draftTip, { touch: false });
    } catch (err) {
      $("#draftBoard").innerHTML = `<p class="pending-note">Couldn't load the draft from Sleeper.</p>`;
    }
  }
  document.addEventListener("click", (e) => {
    const t = e.target.closest(".db-team");
    if (t) { draft.team = draft.team === +t.dataset.team ? null : +t.dataset.team; renderDraft(); return; }
    const vb = e.target.closest("#draftValue .chip");
    if (vb) {
      draft.val = vb.dataset.val;
      $$("#draftValue .chip").forEach((c) => { const on = c === vb; c.classList.toggle("is-active", on); c.setAttribute("aria-pressed", String(on)); });
      renderDraft(); return;
    }
    const pb = e.target.closest("#draftPos .chip");
    if (pb) {
      draft.pos = pb.dataset.pos;
      $$("#draftPos .chip").forEach((c) => { const on = c === pb; c.classList.toggle("is-active", on); c.setAttribute("aria-pressed", String(on)); });
      renderDraft(); return;
    }
    const pk = e.target.closest(".db-pick[data-pid], .db-mini");
    if (pk && draft.data) { const x = draft.data.picks.find((p) => p.pid === pk.dataset.pid); hideTip(); openPlayer(pk.dataset.pid, x && x.name); }
  });

  // ---------- ANALYTICS ----------
  const tip = $("#tooltip");
  function showTip(html, x, y) {
    tip.innerHTML = html; tip.hidden = false;
    const r = tip.getBoundingClientRect();
    tip.style.left = Math.min(window.innerWidth - r.width - 8, Math.max(8, x + 14)) + "px";
    tip.style.top = Math.max(8, y - r.height - 12) + "px";
  }
  const hideTip = () => { tip.hidden = true; };
  // hover and keyboard focus both show the same tooltip
  // opts.touch === false: no tooltips from fingers (for places where a tap already opens something bigger)
  function bindTip(root, sel, htmlFor, opts = {}) {
    const noTouch = opts.touch === false;
    let touched = false;
    const skip = (e) => noTouch && (e.pointerType === "touch" || e.pointerType === "pen");
    root.addEventListener("pointermove", (e) => { if (skip(e)) return; const t = e.target.closest(sel); t ? showTip(htmlFor(t), e.clientX, e.clientY) : hideTip(); });
    root.addEventListener("pointerdown", (e) => { touched = e.pointerType !== "mouse"; if (skip(e)) { hideTip(); return; } const t = e.target.closest(sel); if (t) showTip(htmlFor(t), e.clientX, e.clientY); });
    root.addEventListener("pointerleave", hideTip);
    root.addEventListener("focusin", (e) => { if (noTouch && touched) return; const t = e.target.closest(sel); if (!t) return; const r = t.getBoundingClientRect(); showTip(htmlFor(t), r.left + r.width / 2, r.top); });
    root.addEventListener("focusout", hideTip);
  }

  // ---------- WEEK BY WEEK ----------
  // One focus club scopes every chart below: it's drawn in its colour, the rest in grey.
  const DIV = { pos: "#3a6cc0", neg: "#c8102e" };                          // diverging poles (validated)
  const SEQ = ["#9aaec9", "#7089ae", "#4d6a96", "#2c4b76", "#0b1f3a"];     // navy sequential ramp (validated)
  const wkState = { team: null };
  const focusTeam = () => state.byRoster[wkState.team] || state.teams[0];
  const playedWeeks = () => [...new Set(state.results.map((m) => m.week))].sort((a, b) => a - b);
  const gameIn = (t, w) => t.games.find((g) => g.week === w);
  const avgIn = (w) => { const s = state.teams.map((t) => gameIn(t, w)).filter(Boolean).map((g) => g.score); return s.reduce((a, b) => a + b, 0) / (s.length || 1); };
  const rankIn = (g, w) => state.teams.map((t) => gameIn(t, w)).filter(Boolean).filter((o) => o.score > g.score).length + 1;
  const seasonAvg = (t) => t.games.reduce((a, g) => a + g.score, 0) / (t.games.length || 1);
  const ord = (n) => n + ((n % 100 > 10 && n % 100 < 14) ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
  // expected wins: each week, the share of the other clubs this score would have beaten (ties count half)
  function expectedWins(t) {
    return t.games.reduce((sum, g) => {
      const others = state.teams.filter((o) => o !== t).map((o) => gameIn(o, g.week)).filter(Boolean);
      if (!others.length) return sum;
      return sum + others.reduce((a, o) => a + (o.score < g.score ? 1 : o.score === g.score ? 0.5 : 0), 0) / others.length;
    }, 0);
  }
  const wins = (t) => t.games.filter((g) => g.res === "W").length + t.games.filter((g) => g.res === "D").length / 2;
  const winsTxt = (t) => String(Math.round(wins(t) * 10) / 10);
  const bench = (g) => (Number.isFinite(g.best) ? Math.max(0, g.best - g.score) : null);
  const signed = (n, d = 2) => (n > 0.005 ? "+" : n < -0.005 ? "−" : "") + num(Math.abs(n), d);
  function dataTable(caption, head, rows) {
    return `<div class="table-scroll"><table class="data-table"><caption>${caption}</caption><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead>
      <tbody>${rows.map((r) => `<tr>${r.map((c, i) => (i ? `<td>${c}</td>` : `<th scope="row">${c}</th>`)).join("")}</tr>`).join("")}</tbody></table></div>`;
  }
  // every chart card has a Table button; the chosen view survives re-renders
  function mountChart(el, viz, table) {
    const showTable = el.dataset.view === "table";
    el.innerHTML = `<div class="viz"${showTable ? " hidden" : ""}>${viz}</div><div class="viz-table"${showTable ? "" : " hidden"}>${table}</div>`;
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest(".chart-toggle");
    if (!b) return;
    const el = document.getElementById(b.getAttribute("aria-controls"));
    if (!el || !$(".viz", el)) return;
    const table = el.dataset.view !== "table";
    el.dataset.view = table ? "table" : "chart";
    $(".viz", el).hidden = table; $(".viz-table", el).hidden = !table;
    b.setAttribute("aria-pressed", String(table)); b.textContent = table ? "Chart" : "Table";
    hideTip();
  });

  // SVG charts are drawn at the card's real width so their text stays 12-13px on phones
  const chartWidth = (el, max) => Math.round(Math.min(max, Math.max(300, el.clientWidth || max)));
  // gameweek labels: every week while they fit (~44px each), otherwise every 2nd/3rd... plus the last
  function weekTicks(weeks, span) {
    const every = Math.max(1, Math.ceil(weeks.length / Math.max(1, Math.floor(span / 44))));
    return weeks.map((w, i) => [w, i]).filter(([, i]) => i % every === 0 || i === weeks.length - 1);
  }
  let wkResize = 0, wkWidth = 0;
  window.addEventListener("resize", () => {
    clearTimeout(wkResize);
    wkResize = setTimeout(() => {
      const el = $("#scoreChart");
      if (!el || !state.rankHistory || Math.abs(el.clientWidth - wkWidth) < 24) return;
      wkWidth = el.clientWidth; renderScoreChart(); renderRankChart();
    }, 150);
  });

  function renderWkTiles() {
    const el = $("#wkTiles");
    if (!el) return;
    const t = focusTeam(), G = t.games;
    if (!G.length) { el.innerHTML = ""; return; }
    const avg = seasonAvg(t);
    const avgRank = state.teams.filter((o) => seasonAvg(o) > avg).length + 1;
    const best = [...G].sort((a, b) => b.score - a.score)[0];
    const xw = expectedWins(t), luck = wins(t) - xw;
    const benchPts = G.map(bench).filter((x) => x != null);
    const benchSum = benchPts.reduce((a, b) => a + b, 0);
    const tile = (v, label, sub) => `<div class="stat-tile"><span class="stat-tile__label">${label}</span><b class="stat-tile__v">${v}</b><span class="stat-tile__sub">${sub}</span></div>`;
    el.innerHTML = tile(num(avg), "Average score", `${ord(avgRank)} of ${state.teams.length} in the league`)
      + tile(num(best.score), "Best week", `Gameweek ${best.week} vs ${clubById(best.opp)}`)
      + tile(signed(luck), "Luck", `${winsTxt(t)} ${wins(t) === 1 ? "win" : "wins"} from ${num(xw)} expected`)
      + tile(benchPts.length ? num(benchSum) : "–", "Left on the bench", benchPts.length ? `${num(benchSum / benchPts.length)} a gameweek` : "Needs best lineups");
  }

  // weekly scores: focus club in colour, other clubs grey, league average as a neutral reference
  function renderScoreChart() {
    const el = $("#scoreChart");
    if (!el) return;
    const weeks = playedWeeks(), me = focusTeam();
    if (!weeks.length) { el.innerHTML = `<p class="pending-note">No gameweeks logged yet.</p>`; return; }
    const W = chartWidth(el, 760), narrow = W < 520, H = narrow ? 240 : 300, L = 40, R = narrow ? 14 : 104, Tp = 14, B = 30;
    const all = state.results.flatMap((m) => [m.homePts, m.awayPts]);
    const lo = Math.floor(Math.min(...all) / 20) * 20, hi = Math.ceil(Math.max(...all) / 20) * 20;
    const x = (i) => L + (weeks.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (weeks.length - 1));
    const y = (v) => Tp + ((hi - v) * (H - Tp - B)) / (hi - lo || 1);
    const path = (vals) => vals.map((v, i) => (v == null ? "" : `${i && vals[i - 1] != null ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`)).join("");
    const ticks = []; for (let v = lo; v <= hi + 1e-9; v += (hi - lo) / 4) ticks.push(v);
    const series = (t) => weeks.map((w) => { const g = gameIn(t, w); return g ? g.score : null; });
    const avg = weeks.map(avgIn), mine = series(me);
    const others = state.teams.filter((t) => t !== me).map((t) => `<path class="sc__bg" d="${path(series(t))}"/>`).join("");
    const lastI = mine.map((v, i) => (v != null ? i : -1)).filter((i) => i >= 0).pop() ?? 0;
    // keep the two end labels from colliding
    let ly1 = y(mine[lastI] ?? avg[lastI]), ly2 = y(avg[weeks.length - 1]);
    if (Math.abs(ly1 - ly2) < 16) { const mid = (ly1 + ly2) / 2, s = ly1 <= ly2 ? -1 : 1; ly1 = mid + s * 8; ly2 = mid - s * 8; }
    const short = me.name.length > 14 ? me.name.slice(0, 13) + "…" : me.name;
    const step = (W - L - R) / Math.max(1, weeks.length - 1);
    const viz = `
      <p class="viz-legend"><span><i class="sw" style="background:${me.color}"></i>${club(me)}</span><span><i class="sw sw--line sw--avg"></i>League average</span><span><i class="sw sw--line sw--bg"></i>Other clubs</span></p>
      <svg class="sc" viewBox="0 0 ${W} ${H}" role="img" aria-label="Weekly scores for ${esc(me.name)} against the league average">
        ${ticks.map((v) => `<line class="ax__grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="ax__t" x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${num(v, 0)}</text>`).join("")}
        ${weekTicks(weeks, W - L - R).map(([w, i]) => `<text class="ax__t" x="${x(i)}" y="${H - 8}" text-anchor="middle">GW${w}</text>`).join("")}
        <line class="ax__cross" x1="0" x2="0" y1="${Tp}" y2="${H - B}" visibility="hidden"/>
        ${others}
        <path class="sc__avg" d="${path(avg)}"/>
        <path class="sc__me" style="--c:${me.color}" d="${path(mine)}"/>
        ${mine.map((v, i) => (v == null ? "" : `<circle class="sc__dot" style="--c:${me.color}" cx="${x(i)}" cy="${y(v)}" r="5"/>`)).join("")}
        ${narrow ? "" : `<text class="sc__lbl" x="${x(lastI) + 12}" y="${ly1 + 4}">${esc(short)}</text>
        <text class="sc__lbl sc__lbl--avg" x="${x(weeks.length - 1) + 12}" y="${ly2 + 4}">League avg</text>`}
        ${weeks.map((w, i) => `<rect class="ax__hit" data-i="${i}" x="${x(i) - step / 2}" y="0" width="${step}" height="${H}"/>`).join("")}
      </svg>`;
    const table = dataTable(`Weekly scores: ${esc(me.name)}`, ["Gameweek", "Score", "League avg", "Difference", "Result"],
      weeks.map((w, i) => { const g = gameIn(me, w); return [`GW${w}`, g ? num(g.score) : "–", num(avg[i]), g ? signed(g.score - avg[i]) : "–", g ? `${g.res} vs ${clubById(g.opp)}` : "–"]; }));
    mountChart(el, viz, table);
    const svg = $(".sc", el);
    const cross = $(".ax__cross", svg);
    const move = (e) => {
      const hit = e.target.closest(".ax__hit");
      if (!hit) return;
      const i = +hit.dataset.i, w = weeks[i], g = gameIn(me, w);
      cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
      showTip(`<b>Gameweek ${w}</b>${g ? `<span class="tt-row"><i style="background:${me.color}"></i>${club(me)} <strong>${num(g.score)}</strong></span><span>${ord(rankIn(g, w))} highest of the week · ${g.res} vs ${clubById(g.opp)}</span>` : ""}<span>League average <strong>${num(avg[i])}</strong></span>`, e.clientX, e.clientY);
    };
    svg.addEventListener("pointermove", move); svg.addEventListener("pointerdown", move);
    svg.addEventListener("pointerleave", () => { cross.setAttribute("visibility", "hidden"); hideTip(); });
  }

  // luck: diverging bars around zero (actual wins minus expected wins)
  function renderLuckChart() {
    const el = $("#luckChart");
    if (!el) return;
    if (!state.hasResults) { el.innerHTML = `<p class="pending-note">Needs logged matchups.</p>`; return; }
    const me = focusTeam();
    const rows = state.teams.map((t) => ({ t, w: wins(t), x: expectedWins(t) })).map((r) => ({ ...r, d: r.w - r.x })).sort((a, b) => b.d - a.d);
    const span = Math.max(1, ...rows.map((r) => Math.abs(r.d)));
    const viz = `
      <p class="viz-legend"><span><i class="sw" style="background:${DIV.pos}"></i>More wins than their scores earned</span><span><i class="sw" style="background:${DIV.neg}"></i>Fewer</span></p>
      <ul class="lk" role="list">${rows.map((r) => `
        <li class="lk__row${r.t === me ? " is-focus" : ""}" tabindex="0" data-id="${r.t.rosterId}" aria-label="${esc(r.t.name)}: ${signed(r.d)} wins against expected">
          <span class="lk__name">${club(r.t)}</span>
          <span class="lk__track"><span class="lk__zero"></span><span class="lk__bar ${r.d >= 0 ? "is-pos" : "is-neg"}" style="background:${r.d >= 0 ? DIV.pos : DIV.neg};${r.d >= 0 ? "left" : "right"}:50%;width:${(Math.abs(r.d) / span) * 50}%"></span></span>
          <span class="lk__val">${signed(r.d)}</span>
        </li>`).join("")}</ul>`;
    const table = dataTable("Luck: wins against expected wins", ["Club", "Wins", "Expected", "Luck"], rows.map((r) => [esc(r.t.name), winsTxt(r.t), num(r.x), signed(r.d)]));
    mountChart(el, viz, table);
    bindTip(el, ".lk__row", (row) => {
      const r = rows.find((q) => String(q.t.rosterId) === row.dataset.id);
      return `<b>${club(r.t)}</b><span>Actual wins <strong>${winsTxt(r.t)}</strong></span><span>Expected wins <strong>${num(r.x)}</strong></span><span>${r.d >= 0 ? "Luckier" : "Unluckier"} by <strong>${num(Math.abs(r.d))}</strong> wins</span>`;
    });
  }

  // bench points per gameweek for the focus club, with a league-average tick
  function renderBenchChart() {
    const el = $("#benchChart");
    if (!el) return;
    const me = focusTeam(), weeks = playedWeeks();
    const lg = (w) => { const b = state.teams.map((t) => gameIn(t, w)).filter(Boolean).map(bench).filter((v) => v != null); return b.length ? b.reduce((a, c) => a + c, 0) / b.length : null; };
    const cols = weeks.map((w) => { const g = gameIn(me, w); return { w, v: g ? bench(g) : null, avg: lg(w), g }; });
    if (!cols.some((c) => c.v != null)) { el.innerHTML = `<p class="pending-note">Needs best lineups.</p>`; return; }
    const max = (Math.max(...cols.flatMap((c) => [c.v || 0, c.avg || 0])) || 1) * 1.15;  // headroom for the top label
    const top = Math.max(...cols.map((c) => c.v || 0));
    const viz = `
      <p class="viz-legend"><span><i class="sw" style="background:${me.color}"></i>${club(me)}</span><span><i class="sw sw--tick"></i>League average</span></p>
      <div class="bc" role="list">${cols.map((c) => `
        <div class="bc__col" role="listitem" tabindex="0" data-w="${c.w}" aria-label="Gameweek ${c.w}: ${c.v == null ? "no data" : num(c.v) + " points left on the bench"}">
          <span class="bc__plot">
            ${c.v != null ? `<span class="bc__bar" style="background:${me.color};height:${(c.v / max) * 100}%">${c.v === top && top > 0 ? `<em>${num(c.v)}</em>` : ""}</span>` : ""}
            ${c.avg != null ? `<span class="bc__tick" style="bottom:${(c.avg / max) * 100}%"></span>` : ""}
          </span>
          <span class="bc__x">GW${c.w}</span>
        </div>`).join("")}</div>`;
    const table = dataTable(`Left on the bench: ${esc(me.name)}`, ["Gameweek", "Scored", "Best possible", "On the bench", "League avg"],
      cols.map((c) => [`GW${c.w}`, c.g ? num(c.g.score) : "–", c.g && Number.isFinite(c.g.best) ? num(c.g.best) : "–", c.v != null ? num(c.v) : "–", c.avg != null ? num(c.avg) : "–"]));
    mountChart(el, viz, table);
    bindTip(el, ".bc__col", (col) => {
      const c = cols.find((q) => String(q.w) === col.dataset.w);
      return `<b>Gameweek ${c.w}</b>${c.g ? `<span>Scored <strong>${num(c.g.score)}</strong> of ${num(c.g.best)} possible</span>` : ""}<span>Left on the bench <strong>${c.v != null ? num(c.v) : "–"}</strong></span><span>League average <strong>${c.avg != null ? num(c.avg) : "–"}</strong></span>${c.g && c.g.res === "L" && c.g.best > c.g.oppScore ? `<span>The best lineup would have won this one</span>` : ""}`;
    });
  }

  // score grid: clubs × gameweeks, one-hue sequential ramp in five steps
  function renderHeatChart() {
    const el = $("#heatChart");
    if (!el) return;
    const weeks = playedWeeks(), me = focusTeam();
    if (!weeks.length) { el.innerHTML = `<p class="pending-note">No gameweeks logged yet.</p>`; return; }
    const all = state.results.flatMap((m) => [m.homePts, m.awayPts]);
    const lo = Math.min(...all), hi = Math.max(...all);
    const bin = (v) => Math.min(SEQ.length - 1, Math.floor(((v - lo) / (hi - lo || 1)) * SEQ.length));
    const T = [...state.teams].sort((a, b) => seasonAvg(b) - seasonAvg(a));
    const viz = `
      <div class="hm-scroll"><div class="hm" style="--cols:${weeks.length}">
        <span></span>${weeks.map((w) => `<span class="hm__x">GW${w}</span>`).join("")}<span class="hm__x">Avg</span>
        ${T.map((t) => `<span class="hm__y${t === me ? " is-focus" : ""}">${club(t)}</span>${weeks.map((w) => {
          const g = gameIn(t, w);
          return g ? `<span class="hm__c${t === me ? " is-focus" : ""}" data-id="${t.rosterId}" data-w="${w}" style="background:${SEQ[bin(g.score)]}"></span>` : `<span class="hm__c is-empty"></span>`;
        }).join("")}<span class="hm__avg${t === me ? " is-focus" : ""}">${num(seasonAvg(t))}</span>`).join("")}
      </div></div>
      <p class="hm__key"><span>${num(lo)}</span>${SEQ.map((c) => `<i style="background:${c}"></i>`).join("")}<span>${num(hi)}</span></p>`;
    const table = dataTable("Score grid", ["Club", ...weeks.map((w) => `GW${w}`), "Average"],
      T.map((t) => [esc(t.name), ...weeks.map((w) => { const g = gameIn(t, w); return g ? num(g.score) : "–"; }), num(seasonAvg(t))]));
    mountChart(el, viz, table);
    bindTip(el, ".hm__c[data-id]", (c) => {
      const t = state.byRoster[c.dataset.id], w = +c.dataset.w, g = gameIn(t, w);
      return `<b>${club(t)} · GW${w}</b><span>Scored <strong>${num(g.score)}</strong> (${ord(rankIn(g, w))} of the week)</span><span>${g.res === "W" ? "Beat" : g.res === "L" ? "Lost to" : "Drew with"} ${clubById(g.opp)}, ${num(g.oppScore)}</span>`;
    });
  }

  function renderLineupChart() {
    const T = [...state.teams].sort((a, b) => b.pf - a.pf);
    const max = Math.max(...T.map((t) => t.pp || t.pf));
    const el = $("#lineupChart");
    if (!el) return;
    const me = focusTeam();
    const viz = `<p class="viz-legend"><span><i class="sw" style="background:var(--pos)"></i>Points scored</span><span><i class="sw sw--outline"></i>Best possible</span></p>
      <ul class="lc" role="list">${T.map((t) => `
      <li class="lc__row${t === me ? " is-focus" : ""}" tabindex="0" data-id="${t.rosterId}" aria-label="${esc(t.name)}: ${num(t.pf)} of ${num(t.pp)} possible, ${Math.round(eff(t) * 100)}%">
        <span class="lc__name">${club(t)}</span>
        <span class="lc__track">
          <span class="lc__pot" style="width:${(t.pp / max) * 100}%"></span>
          <span class="lc__act" style="width:${(t.pf / max) * 100}%"></span>
        </span>
        <span class="lc__val">${num(t.pf, 0)}<small> / ${num(t.pp, 0)}</small></span>
      </li>`).join("")}</ul>`;
    const table = dataTable("Points scored vs. best possible lineup", ["Club", "Scored", "Best possible", "On the bench", "Efficiency"],
      T.map((t) => [esc(t.name), num(t.pf), num(t.pp), num(t.pp - t.pf), Math.round(eff(t) * 100) + "%"]));
    mountChart(el, viz, table);
    bindTip(el, ".lc__row", (row) => {
      const t = state.byRoster[row.dataset.id];
      return `<b>${club(t)}</b><span>Scored <strong>${num(t.pf)}</strong></span><span>Best possible <strong>${num(t.pp)}</strong></span><span>Left on bench <strong>${num(t.pp - t.pf)}</strong> (${Math.round(eff(t) * 100)}% efficient)</span>`;
    });
  }

  function renderRankChart() {
    const { weeks, hist, exact } = state.rankHistory;
    const el = $("#rankChart");
    if (!el) return;
    const n = state.teams.length, me = focusTeam();
    if (!weeks.length) { el.innerHTML = `<p class="pending-note">No gameweeks played yet.</p>`; return; }
    const W = chartWidth(el, 720), H = W < 520 ? 280 : 340, L = 34, R = 20, Tp = 16, B = 32;
    const x = (i) => L + (weeks.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (weeks.length - 1));
    const y = (r) => Tp + ((r - 1) * (H - Tp - B)) / (n - 1);
    const step = (W - L - R) / Math.max(1, weeks.length - 1);
    // focus club drawn last so it sits on top of the grey lines
    const order = [...state.teams.filter((t) => t !== me), me];
    const lines = order.map((t) => {
      const pts = hist[t.rosterId];
      return `<g class="rk__series${t === me ? " is-on" : ""}" data-id="${t.rosterId}" style="--c:${t.color}">
        <path class="rk__line" d="${pts.map((r, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(r).toFixed(1)}`).join("")}"/>
        ${pts.map((r, i) => `<circle class="rk__dot" cx="${x(i)}" cy="${y(r)}" r="4.5"/>`).join("")}
      </g>`;
    }).join("");
    const viz = `
      <div class="rk__legend" role="group" aria-label="Focus a club">${state.teams.map((t) => `<button type="button" class="rk__chip" data-id="${t.rosterId}" aria-pressed="${t === me}" style="--c:${t.color}"><span class="sw"></span>${club(t)}</button>`).join("")}</div>
      <svg class="rk" viewBox="0 0 ${W} ${H}" role="img" aria-label="League position by week, ${esc(me.name)} highlighted">
        ${Array.from({ length: n }, (_, i) => `<line class="ax__grid" x1="${L}" x2="${W - R}" y1="${y(i + 1)}" y2="${y(i + 1)}"/><text class="ax__t" x="${L - 10}" y="${y(i + 1) + 4}" text-anchor="end">${i + 1}</text>`).join("")}
        ${weekTicks(weeks, W - L - R).map(([w, i]) => `<text class="ax__t" x="${x(i)}" y="${H - 8}" text-anchor="middle">GW${w}</text>`).join("")}
        <line class="ax__cross" x1="0" x2="0" y1="${Tp - 6}" y2="${H - B + 6}" visibility="hidden"/>
        ${lines}
        ${weeks.map((w, i) => `<rect class="ax__hit" data-i="${i}" x="${x(i) - step / 2}" y="0" width="${step}" height="${H}"/>`).join("")}
      </svg>
      ${exact ? "" : `<p class="chart-note">Until matchups are logged, positions use each week's wins with ties split by season points for.</p>`}`;
    const table = dataTable("League position by week", ["Club", ...weeks.map((w) => `GW${w}`)], state.teams.map((t) => [esc(t.name), ...hist[t.rosterId]]));
    mountChart(el, viz, table);

    const svg = $(".rk", el), cross = $(".ax__cross", svg);
    // hovering a chip previews that club; clicking makes it the focus club for the whole section
    const preview = (id) => $$(".rk__series", el).forEach((g) => g.classList.toggle("is-on", g.dataset.id === String(id ?? me.rosterId)));
    $$(".rk__chip", el).forEach((c) => {
      c.addEventListener("click", () => setFocus(c.dataset.id));
      c.addEventListener("pointerenter", () => preview(c.dataset.id));
      c.addEventListener("pointerleave", () => preview(null));
    });
    const move = (e) => {
      const hit = e.target.closest(".ax__hit");
      if (!hit) return;
      const i = +hit.dataset.i;
      cross.setAttribute("x1", x(i)); cross.setAttribute("x2", x(i)); cross.setAttribute("visibility", "visible");
      const byRank = [...state.teams].sort((a, b) => hist[a.rosterId][i] - hist[b.rosterId][i]);
      showTip(`<b>Gameweek ${weeks[i]}</b>${byRank.map((t) => `<span class="tt-row${t === me ? " is-me" : ""}"><i style="background:${t === me ? t.color : "rgba(255,255,255,0.35)"}"></i>${hist[t.rosterId][i]}. ${club(t)}</span>`).join("")}`, e.clientX, e.clientY);
    };
    svg.addEventListener("pointermove", move); svg.addEventListener("pointerdown", move);
    svg.addEventListener("pointerleave", () => { cross.setAttribute("visibility", "hidden"); hideTip(); });
  }

  function setFocus(id) {
    wkState.team = +id;
    const sel = $("#wkTeam");
    if (sel) sel.value = String(id);
    renderWeekly();
  }
  function renderWeekly() {
    const sel = $("#wkTeam");
    if (wkState.team == null) wkState.team = (state.teams.find((t) => t.manager.toLowerCase() === "nicog01") || state.teams[0]).rosterId;
    if (sel && !sel.options.length) {
      sel.innerHTML = [...state.teams].sort((a, b) => a.name.localeCompare(b.name)).map((t) => `<option value="${t.rosterId}">${esc(t.name)}</option>`).join("");
      sel.value = String(wkState.team);
      sel.addEventListener("change", () => setFocus(sel.value));
    }
    renderWkTiles(); renderScoreChart(); renderLuckChart(); renderBenchChart(); renderHeatChart(); renderLineupChart(); renderRankChart();
  }

  // ---------- DATA HUB ----------
  // Sleeper gives per-player, per-gameweek match stats. It doesn't expose past lineups, so a
  // club's numbers are what its CURRENT players have produced this season: either the current
  // XI or the whole squad. "good: -1" means lower is better (conceded, cards, dispossessed).
  const HUB_METRICS = [
    { group: "Overall", key: "fpts", label: "Fantasy points", dp: 1 },
    { group: "Overall", key: "min", label: "Minutes played", dp: 0 },
    { group: "Attack", key: "g", label: "Goals", dp: 0 },
    { group: "Attack", key: "xg", label: "Expected goals (xG)", dp: 2 },
    { group: "Attack", key: "sat", label: "Shots", dp: 0 },
    { group: "Attack", key: "sot", label: "Shots on target", dp: 0 },
    { group: "Creativity", key: "at", label: "Assists", dp: 0 },
    { group: "Creativity", key: "xa", label: "Expected assists (xA)", dp: 2 },
    { group: "Creativity", key: "kp", label: "Key passes", dp: 0 },
    { group: "Defence & goalkeeping", key: "cs", label: "Clean sheets (DEF & GK)", dp: 0, pos: ["D", "GK"] },
    { group: "Defence & goalkeeping", key: "ga", label: "Goals conceded (DEF & GK)", dp: 0, pos: ["D", "GK"], good: -1 },
    { group: "Defence & goalkeeping", key: "sv", label: "Saves (GK)", dp: 0, pos: ["GK"] },
    { group: "Defence & goalkeeping", key: "tkw", label: "Tackles won", dp: 0 },
    { group: "Defence & goalkeeping", key: "int", label: "Interceptions", dp: 0 },
    { group: "Defence & goalkeeping", key: "clr", label: "Clearances", dp: 0 },
    { group: "Defence & goalkeeping", key: "aer", label: "Aerial duels won", dp: 0 },
    { group: "Defence & goalkeeping", key: "bs", label: "Blocked shots", dp: 0 },
    { group: "Discipline", key: "yc", label: "Yellow cards", dp: 0, good: -1 },
    { group: "Discipline", key: "rc", label: "Red cards", dp: 0, good: -1 },
    { group: "Discipline", key: "dis", label: "Times dispossessed", dp: 0, good: -1 },
  ];
  const hub = { team: null, compare: "avg", scope: "xi", lead: "g", pool: "all" };

  // season totals per player (raw stats + fantasy points under this league's scoring)
  function buildPlayerTotals(statsByWeek, scoring) {
    const out = {};
    for (const week of statsByWeek) {
      for (const [pid, line] of Object.entries(week || {})) {
        const t = (out[pid] ||= { fpts: 0, ghost: 0 });
        for (const [k, v] of Object.entries(line)) {
          if (k.startsWith("pos_")) {
            if (scoring[k] === undefined) continue;
            const pts = Number(v) * Number(scoring[k]);
            t.fpts += pts;
            // ghost points: everything except goals, assists, clean sheets, own goals and cards (yellow or red)
            if (!/_(g|at|cs|cs90|og|yc|yc2|rc)$/.test(k)) t.ghost += pts;
            continue;
          }
          if (typeof v === "number") t[k] = (t[k] || 0) + v;
        }
      }
    }
    return out;
  }
  // a metric limited to positions counts a player listed at any of them (a DEF/MID counts for defenders)
  const playsIn = (p, pos) => !!p && (p.ps && p.ps.length ? p.ps : [p.p]).some((x) => pos.includes(x));
  function clubValue(t, m, scope) {
    const ids = scope === "xi" ? t.starters : t.players;
    return ids.reduce((sum, pid) => {
      const p = state.players[pid];
      if (m.pos && !playsIn(p, m.pos)) return sum;
      return sum + ((state.playerTotals[pid] || {})[m.key] || 0);
    }, 0);
  }
  const ordinalRank = (vals, v, good) => 1 + vals.filter((x) => (good === -1 ? x < v : x > v)).length;

  function renderHub() {
    const el = $("#hubGroups");
    if (!el || !state.playerTotals) return;
    const T = state.teams;
    const team = state.byRoster[hub.team] || T[0];
    const cmp = hub.compare === "avg" ? null : state.byRoster[hub.compare];
    const rows = HUB_METRICS.map((m) => {
      const vals = T.map((t) => ({ t, v: clubValue(t, m, hub.scope) }));
      const nums = vals.map((x) => x.v);
      const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
      const mine = vals.find((x) => x.t === team).v;
      const rk = ordinalRank(nums, mine, m.good);
      return { m, vals, avg, mine, rk, lo: Math.min(...nums), hi: Math.max(...nums) };
    });

    // strengths / weaknesses: where this club ranks best and worst
    // skip stats where the club shares its value with 2+ others (e.g. "0 red cards"): not a real edge
    const ranked = rows.filter((r) => r.hi > r.lo && r.vals.filter((x) => x.v === r.mine).length < 3);
    const best = ranked.filter((r) => r.rk <= 2).sort((a, b) => a.rk - b.rk).slice(0, 3);
    const worst = ranked.filter((r) => r.rk >= T.length - 1).sort((a, b) => b.rk - a.rk).slice(0, 3);
    const fmtV = (r, v) => num(v, r.m.dp);
    const chip = (r, cls) => `<li class="hub-chip hub-chip--${cls}"><b>${ordinal(r.rk)}</b> ${esc(r.m.label)} <span>${fmtV(r, r.mine)}</span></li>`;
    $("#hubSummary").innerHTML = `
      <div class="hub-sum">
        ${crest(team, "lg")}
        <div><p class="hub-sum__name">${club(team)}</p>
        <p class="hub-sum__sub">${hub.scope === "xi" ? "Current starting XI" : `Full squad (${team.players.length} players)`}, season to date${cmp ? ` · vs ${club(cmp)}` : " · vs league average"}</p></div>
      </div>
      <div class="hub-sum__lists">
        <div><p class="hub-sum__label hub-sum__label--up">Strengths</p><ul>${best.map((r) => chip(r, "up")).join("") || "<li class=\"hub-chip\">Nothing top-two yet</li>"}</ul></div>
        <div><p class="hub-sum__label hub-sum__label--down">Weaknesses</p><ul>${worst.map((r) => chip(r, "down")).join("") || "<li class=\"hub-chip\">Nothing bottom-two</li>"}</ul></div>
      </div>`;

    const groups = [...new Set(HUB_METRICS.map((m) => m.group))];
    el.innerHTML = groups.map((g) => `
      <section class="hub-group reveal is-in">
        <h3 class="hub-group__title">${g}</h3>
        ${rows.filter((r) => r.m.group === g).map((r) => {
          const span = r.hi - r.lo || 1;
          const pos = (v) => (r.hi === r.lo ? 50 : ((v - r.lo) / span) * 100);
          const other = cmp ? r.vals.find((x) => x.t === cmp).v : r.avg;
          const diff = r.avg ? ((r.mine - r.avg) / r.avg) * 100 : 0;
          const better = r.m.good === -1 ? diff < 0 : diff > 0;
          const diffTxt = Math.abs(diff) < 0.5 ? "on the average" : `${Math.abs(diff).toFixed(0)}% ${diff > 0 ? "above" : "below"} avg`;
          return `<div class="hub-row" tabindex="0" aria-label="${esc(r.m.label)}: ${esc(team.name)} ${fmtV(r, r.mine)}, ${r.hi === r.lo ? "level with every club" : `ranked ${ordinal(r.rk)} of ${T.length}`}. ${cmp ? `${esc(cmp.name)} ${fmtV(r, other)}.` : ""} League average ${fmtV(r, r.avg)}.">
            <span class="hub-row__label">${esc(r.m.label)}${r.m.good === -1 ? ` <small>lower is better</small>` : ""}</span>
            <span class="hub-strip" aria-hidden="true">
              <span class="hub-strip__avg" style="left:${pos(r.avg)}%"></span>
              ${r.vals.filter((x) => x.t !== team && x.t !== cmp).map((x) => `<span class="hub-dot" data-id="${x.t.rosterId}" data-m="${r.m.key}" style="left:${pos(x.v)}%"></span>`).join("")}
              ${cmp ? `<span class="hub-dot hub-dot--cmp" data-id="${cmp.rosterId}" data-m="${r.m.key}" style="left:${pos(other)}%"></span>` : ""}
              <span class="hub-dot hub-dot--me" data-id="${team.rosterId}" data-m="${r.m.key}" style="left:${pos(r.mine)}%"></span>
            </span>
            <span class="hub-row__val"><b>${fmtV(r, r.mine)}</b><small>${cmp ? `vs ${fmtV(r, other)}` : `avg ${fmtV(r, r.avg)}`}</small></span>
            ${r.hi === r.lo
              ? `<span class="hub-row__rank"><b>Level</b><small>all clubs equal</small></span>`
              : `<span class="hub-row__rank ${better ? "is-up" : Math.abs(diff) < 0.5 ? "" : "is-down"}"><b>${ordinal(r.rk)}</b><small>${diffTxt}</small></span>`}
          </div>`;
        }).join("")}
      </section>`).join("");
    $("#hubLegend").innerHTML = `<span class="hub-key hub-key--me"></span>${club(team)}
      ${cmp ? `<span class="hub-key hub-key--cmp"></span>${club(cmp)}` : ""}
      <span class="hub-key hub-key--avg"></span>League average <span class="hub-key hub-key--other"></span>Other clubs`;
    hubRowsCache = rows;
    renderLeaders();
  }
  let hubRowsCache = [];

  function renderLeaders() {
    const el = $("#leaders");
    if (!el) return;
    const m = HUB_METRICS.find((x) => x.key === hub.lead) || HUB_METRICS[2];
    const owner = {};
    state.teams.forEach((t) => t.players.forEach((pid) => (owner[pid] = t)));
    // every player Sleeper has stats for: rostered clubs plus free agents
    const pool = hub.pool === "fa" ? Object.keys(state.playerTotals).filter((pid) => !owner[pid])
      : hub.pool === "rostered" ? Object.keys(owner) : [...new Set([...Object.keys(owner), ...Object.keys(state.playerTotals)])];
    const list = pool
      .map((pid) => ({ pid, p: state.players[pid], v: (state.playerTotals[pid] || {})[m.key] || 0 }))
      .filter((x) => x.p && (!m.pos || playsIn(x.p, m.pos)) && (m.good !== -1 || (state.playerTotals[x.pid] || {}).min > 0))
      .sort((a, b) => (m.good === -1 ? a.v - b.v : b.v - a.v))
      .slice(0, 10);
    el.innerHTML = list.map((x, i) => `
      <li class="lead-row${owner[x.pid] === (state.byRoster[hub.team] || state.teams[0]) ? " is-mine" : ""}" data-player="${esc(x.pid)}" data-name="${esc(x.p.n)}" role="button" tabindex="0">
        <span class="lead-row__rank">${i + 1}</span>
        <span class="lead-row__photo" data-photo="${x.pid}" aria-hidden="true"><span>${esc(initials(x.p.n))}</span></span>
        <span class="lead-row__name">${esc(x.p.n)}<small>${clubLogo(x.p.t)}${esc(x.p.c)} · ${esc(x.p.p)} · ${owner[x.pid] ? `${crest(owner[x.pid])}${club(owner[x.pid])}` : `<span class="fa-tag">Free agent</span>`}</small></span>
        <span class="lead-row__val">${num(x.v, m.dp)}</span>
      </li>`).join("");
    loadPhotos(list.map((x) => x.pid), el);
  }

  function initHub() {
    const sel = $("#hubTeam");
    if (!sel) return;
    const opts = state.teams.map((t) => `<option value="${t.rosterId}">${esc(clubText(t))}</option>`).join("");
    sel.innerHTML = opts;
    $("#hubCompare").innerHTML = `<option value="avg">League average</option>` + opts;
    // default to the site owner's club when present
    const me = state.teams.find((t) => t.manager.toLowerCase() === "nicog01") || state.teams[0];
    hub.team = me.rosterId; sel.value = me.rosterId;
    sel.addEventListener("change", () => { hub.team = +sel.value; if (String(hub.compare) === sel.value) { hub.compare = "avg"; $("#hubCompare").value = "avg"; } renderHub(); });
    $("#hubCompare").addEventListener("change", (e) => { hub.compare = e.target.value === "avg" ? "avg" : +e.target.value; renderHub(); });
    $$("#hubScope .chip").forEach((c) => c.addEventListener("click", () => {
      hub.scope = c.dataset.scope;
      $$("#hubScope .chip").forEach((x) => { x.classList.toggle("is-active", x === c); x.setAttribute("aria-pressed", String(x === c)); });
      renderHub();
    }));
    $("#leadMetric").innerHTML = HUB_METRICS.filter((m) => m.key !== "min").map((m) => `<option value="${m.key}"${m.key === hub.lead ? " selected" : ""}>${esc(m.label)}</option>`).join("");
    $("#leadMetric").addEventListener("change", (e) => { hub.lead = e.target.value; renderLeaders(); });
    $$("#leadPool .chip").forEach((c) => c.addEventListener("click", () => {
      hub.pool = c.dataset.pool;
      $$("#leadPool .chip").forEach((x) => { x.classList.toggle("is-active", x === c); x.setAttribute("aria-pressed", String(x === c)); });
      renderLeaders();
    }));
    bindTip($("#hubGroups"), ".hub-dot", (d) => {
      const t = state.byRoster[d.dataset.id];
      const r = hubRowsCache.find((x) => x.m.key === d.dataset.m);
      const v = r.vals.find((x) => x.t === t).v;
      return `<b>${club(t)}</b><span>${esc(r.m.label)}: <strong>${num(v, r.m.dp)}</strong></span><span>${ordinal(ordinalRank(r.vals.map((x) => x.v), v, r.m.good))} of ${state.teams.length}</span>`;
    });
  }

  // ---------- POWER RANKINGS ----------
  // Ballots live in Supabase behind functions that only accept a club's code and only
  // return anonymous results (see supabase/power-rankings.sql). The publishable key is
  // meant to be public; it can call those functions and nothing else.
  const SUPABASE_URL = "https://jhnjoxqhxspmrwzrnycy.supabase.co";
  const SUPABASE_KEY = "sb_publishable_4ByLBCAe8R6uaOUnWwEjhg_9QaRUPJS";
  const PR_STORE = "mater-pr-voter";
  // rankings happen every five gameweeks, after Gameweeks 5, 10, ... 35 (league decision, October 2026)
  const PR_ROUNDS = [5, 10, 15, 20, 25, 30, 35];
  const prRoundAtOrBefore = (wk) => [...PR_ROUNDS].reverse().find((r) => r <= wk) || null;
  const prNextRound = (wk) => PR_ROUNDS.find((r) => r > wk) || null;
  // rounds held back by Nico: the site shows "deadline passed, published soon" and none of the results
  // (table, crown, poo, archive) until the week is taken off this list
  const PR_HELD = [];
  async function rpc(fn, args = {}) {
    const out = await rpcRaw(fn, args);
    if (fn === "get_results" && out && PR_HELD.includes(+args.p_week)) return { ...out, revealed: false, closed: true, held: true, teams: [] };
    return out;
  }
  async function rpcRaw(fn, args = {}) {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey: SUPABASE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    if (!r.ok) throw new Error(`${fn} → ${r.status}`);
    return r.json();
  }

  const pr = { week: 0, voter: null, code: "", order: [], notes: {}, results: null, prev: null, rounds: [] };
  const teamByManager = (m) => state.byRoster[rosterOf(m)];

  // context shown on each ballot card, so votes aren't just the table order
  function weekMedians() {
    const by = {};
    state.results.forEach((m) => { (by[m.week] ||= []).push(m.homePts, m.awayPts); });
    const med = {};
    for (const [w, arr] of Object.entries(by)) {
      const s = [...arr].sort((a, b) => a - b), n = s.length;
      med[w] = n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
    }
    return med;
  }
  function prContext(t, med) {
    const played = t.w + t.l + t.d;
    const best = t.games.length ? Math.max(...t.games.map((g) => g.score)) : null;
    const hardLuck = t.games.filter((g) => g.res === "L" && g.score > med[g.week]).length;
    const lucky = t.games.filter((g) => g.res === "W" && g.score < med[g.week]).length;
    return { played, avg: played ? t.pf / played : 0, best, hardLuck, lucky };
  }
  function miniSpark(games) {
    if (games.length < 2) return "";
    // dashed line: the league's average score in each of those gameweeks
    const wk = {};
    state.results.forEach((m) => { const a = (wk[m.week] ||= []); a.push(m.homePts, m.awayPts); });
    const avg = games.map((g) => (wk[g.week] ? wk[g.week].reduce((s, v) => s + v, 0) / wk[g.week].length : null));
    const W = 120, H = 30, vals = [...games.map((g) => g.score), ...avg.filter((v) => v != null)], lo = Math.min(...vals), hi = Math.max(...vals);
    const x = (i) => 3 + (i * (W - 6)) / (games.length - 1), y = (v) => H - 4 - ((v - lo) / (hi - lo || 1)) * (H - 8);
    const avgPath = avg.every((v) => v != null) ? `<path class="pr-spark__avg" d="${avg.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join("")}"/>` : "";
    return `<svg class="pr-spark" viewBox="0 0 ${W} ${H}" role="img" aria-label="Weekly scores; dashed line is the league average"><title>Weekly scores · dashed line = league average that week</title>${avgPath}<path d="${games.map((g, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(g.score).toFixed(1)}`).join("")}"/>
      ${games.map((g, i) => `<circle cx="${x(i)}" cy="${y(g.score)}" r="2.6" class="${g.res}"/>`).join("")}</svg>`;
  }

  // ---- results ----
  function renderPRResults() {
    const el = $("#prResults");
    if (!el) return;
    const data = pr.viewing === pr.week ? pr.results : pr.archive;
    const wk = pr.viewing;
    if (!data) {
      $("#prRound").innerHTML = `<b>Gameweek ${wk} rankings</b>`;
      el.innerHTML = `<p class="pending-note">Couldn't load results. Try refreshing.</p>`;
      return;
    }
    const voters = data.voters || state.teams.length;
    const revealAt = data.reveal_at ? new Date(data.reveal_at) : null;
    const when = (d) => d.toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    if (data.held) {
      $("#prRound").innerHTML = `<b>Gameweek ${wk} rankings</b> · Deadline passed`;
      el.innerHTML = `<div class="pr-empty">
        <p class="pr-empty__big">Coming soon</p>
        <p>The voting deadline has passed. The Gameweek ${wk} power rankings will be published soon.</p>
      </div>`;
      return;
    }
    $("#prRound").innerHTML = `<b>Gameweek ${wk} rankings</b> · ${data.revealed ? "Revealed" : data.closed ? "Voting closed" : `<span class="pr-open">Voting open</span>`} · ${data.ballots} of ${voters} ballots in`;
    if (!data.revealed) {
      el.innerHTML = `<div class="pr-empty">
        <p class="pr-empty__big">${data.ballots} of ${voters} ballots in</p>
        ${data.closed
          ? `<p>Voting has closed and no ballots were cast this round.</p>`
          : revealAt
            ? `<p>The rankings are revealed when all ${voters} clubs have voted, or on <b>${when(revealAt)}</b> (the Gameweek ${wk + 1} deadline, just before kick-off), whichever comes first. Voting closes at the reveal.</p>`
            : `<p>The rankings are revealed once all ${voters} clubs have voted.</p>`}
      </div>`;
      return;
    }
    const prevRank = {};
    if (wk === pr.week && pr.prev && pr.prev.teams.length) pr.prev.teams.forEach((x, i) => (prevRank[x.manager] = i + 1));
    const max = state.teams.length - 1;
    const pct = (v) => ((v - 1) / (max - 1)) * 100;
    el.innerHTML = `<ol class="pr-table">${data.teams.map((x, i) => {
      const t = teamByManager(x.manager);
      if (!t) return "";
      const was = prevRank[x.manager];
      const mv = was ? was - (i + 1) : null;
      const move = mv == null ? `<span class="pr-move">–</span>` : mv > 0 ? `<span class="pr-move is-up" title="Up ${mv}">▲${mv}</span>` : mv < 0 ? `<span class="pr-move is-down" title="Down ${-mv}">▼${-mv}</span>` : `<span class="pr-move" title="No change">=</span>`;
      return `<li class="pr-row">
        <span class="pr-row__pos">${i + 1}</span>${move}
        <span class="pr-row__club">${crest(t)}<span><b>${club(t)}</b><small>${esc(t.manager)} · ${ordinal(t.pos)} in the table</small></span></span>
        <span class="pr-range" role="img" aria-label="Average ${num(x.avg, 2)}, best vote ${ordinal(x.best)}, worst vote ${ordinal(x.worst)}">
          <span class="pr-range__track"></span>
          <span class="pr-range__span" style="left:${pct(x.best)}%;width:${pct(x.worst) - pct(x.best)}%"></span>
          <span class="pr-range__avg" style="left:${pct(x.avg)}%"></span>
          <span class="pr-range__lbl pr-range__lbl--best" style="left:${pct(x.best)}%">${ordinal(x.best)}</span>
          <span class="pr-range__lbl pr-range__lbl--worst" style="left:${pct(x.worst)}%">${ordinal(x.worst)}</span>
        </span>
        <span class="pr-row__avg"><b>${num(x.avg, 2)}</b><small>avg of ${x.votes}</small></span>
        ${x.notes.length ? `<button type="button" class="pr-notes-btn" aria-expanded="false" aria-controls="prn-${x.manager}">${x.notes.length} note${x.notes.length > 1 ? "s" : ""}</button>` : `<span class="pr-notes-btn is-empty">No notes</span>`}
        ${x.notes.length ? `<ul class="pr-notes" id="prn-${x.manager}" hidden>${x.notes.map((n) => `<li>“${esc(n)}”</li>`).join("")}</ul>` : ""}
      </li>`;
    }).join("")}</ol>
    <p class="chart-note">Each club is ranked by the other ${max} (nobody votes on themselves). The bar runs from a club's best vote to its worst; the dot is the average. Notes are anonymous.</p>`;
    $$(".pr-notes-btn[aria-controls]", el).forEach((b) => b.addEventListener("click", () => {
      const list = $("#" + b.getAttribute("aria-controls"));
      const open = b.getAttribute("aria-expanded") !== "true";
      b.setAttribute("aria-expanded", String(open));
      list.hidden = !open;
    }));
  }

  // ---- "since the last rankings": how the clubs have done over a round's five gameweeks ----
  // Between rounds it covers the gameweeks since the last vote (and the fixtures still to come); while a vote
  // is open it covers the five gameweeks being voted on. Ranked by wins over the stretch, then points scored.
  function prStretch() {
    if (pr.scored > pr.week) return { from: pr.week + 1, to: prNextRound(pr.week) || 38, last: pr.week, lastRes: pr.results, voting: false };
    const prev = prRoundAtOrBefore(pr.week - 1);
    return { from: (prev || 0) + 1, to: pr.week, last: prev, lastRes: pr.prev, voting: true };
  }
  function prTableAt(week) {
    const rows = state.teams.map((t) => { const g = t.games.filter((x) => x.week <= week);
      return { id: t.rosterId, w: g.filter((x) => x.res === "W").length, l: g.filter((x) => x.res === "L").length, d: g.filter((x) => x.res === "D").length, pf: g.reduce((a, x) => a + x.score, 0) }; });
    rows.sort((a, b) => b.w - a.w || b.d - a.d || b.pf - a.pf);
    return Object.fromEntries(rows.map((r, i) => [r.id, { ...r, pos: i + 1 }]));
  }
  function prSinceHTML(compact) {
    const st = prStretch(), played = Math.min(pr.scored, st.to), n = st.to - st.from + 1, done = Math.max(0, played - st.from + 1);
    const lastRank = {};
    if (st.lastRes && st.lastRes.revealed && st.lastRes.teams) st.lastRes.teams.forEach((x, i) => { const t = teamByManager(x.manager); if (t) lastRank[t.rosterId] = i + 1; });
    const hasPR = Object.keys(lastRank).length > 0;
    const start = prTableAt(st.from - 1), now = prTableAt(played);
    const span = state.teams.map((t) => { const g = t.games.filter((x) => x.week >= st.from && x.week <= played).sort((a, b) => a.week - b.week);
      return { t, g, w: g.filter((x) => x.res === "W").length, l: g.filter((x) => x.res === "L").length, d: g.filter((x) => x.res === "D").length, pf: g.reduce((a, x) => a + x.score, 0) }; })
      .sort((a, b) => b.w - a.w || b.d - a.d || b.pf - a.pf);
    span.forEach((x, i) => (x.pos = i + 1));
    const rec = (r) => `${r.w}–${r.l}${r.d ? `–${r.d}` : ""}`;
    const mv = (from, to) => { const d = from - to; return d > 0 ? `<em class="prs-up" title="Up ${d}">▲${d}</em>` : d < 0 ? `<em class="prs-down" title="Down ${-d}">▼${-d}</em>` : `<em class="prs-flat">–</em>`; };
    const pills = (g) => g.map((x) => `<i class="prs-pill prs-pill--${x.res}" title="GW${x.week}: ${num(x.score, 2)}–${num(x.oppScore, 2)}">${x.res}</i>`).join("");
    const head = `<div class="prs-head"><h2>Gameweeks ${st.from}–${st.to}</h2><p>${st.voting ? `The five gameweeks this vote is about` : `${done} of ${n} played · next vote after Gameweek ${st.to}`}</p></div>
      <div class="prs-progress" aria-hidden="true">${Array.from({ length: n }, (_, i) => `<i class="${st.from + i <= played ? "is-done" : ""}"></i>`).join("")}</div>`;
    if (!done) return `${head}<p class="pending-note">Gameweek ${st.from} hasn't been played yet. Check back once it's scored.</p>`;
    const by = (id) => span.find((x) => x.t.rosterId === id);
    const best = span[0];
    const lastFirst = hasPR ? by(+Object.keys(lastRank).find((k) => lastRank[k] === 1)) : null;
    const lastLast = hasPR ? by(+Object.keys(lastRank).find((k) => lastRank[k] === state.teams.length)) : null;
    const callouts = compact ? "" : `<div class="prs-callouts">
        <div class="prs-callout"><small>Form team of the stretch</small><b>${club(best.t)}</b> · ${rec(best)}, ${(best.pf / best.g.length).toFixed(1)} pts/GW</div>
        ${lastLast ? `<div class="prs-callout"><small>Ranked last at GW${st.last}</small><b>${club(lastLast.t)}</b> · ${rec(lastLast)} since, ${ordinal(lastLast.pos)} in this stretch</div>` : ""}
        ${lastFirst ? `<div class="prs-callout"><small>Ranked first at GW${st.last}</small><b>${club(lastFirst.t)}</b> · ${rec(lastFirst)} since, ${ordinal(lastFirst.pos)} in this stretch</div>` : ""}
      </div>`;
    const startLbl = st.from > 1 ? `GW${st.from - 1}` : "start";
    const table = `<div class="prs-wrap"><table class="prs-table">
      <thead><tr><th scope="col">#</th><th scope="col">Club</th><th scope="col">GW${st.from}–${played}<small>record · results</small></th><th scope="col">Scoring<small>pts per GW</small></th>
        ${hasPR ? `<th scope="col" class="prs-sep">Power rank<small>at GW${st.last} · vs this stretch</small></th>` : ""}
        ${st.from > 1 ? `<th scope="col"${hasPR ? "" : ` class="prs-sep"`}>Table<small>at ${startLbl}</small></th>` : ""}<th scope="col">Table<small>now · season record</small></th></tr></thead>
      <tbody>${span.map((x) => { const id = x.t.rosterId, a = start[id], b = now[id], r = lastRank[id];
        return `<tr><td class="prs-rk">${x.pos}</td>
          <th scope="row"><span class="prs-club" title="${esc(x.t.name)}">${crest(x.t)}<span><b>${club(x.t)}</b><small>${esc(x.t.manager)}</small></span></span></th>
          <td><b class="prs-big">${rec(x)}</b><span class="prs-pills">${pills(x.g)}</span></td>
          <td>${(x.pf / x.g.length).toFixed(1)}</td>
          ${hasPR ? `<td class="prs-sep">${r ? `${ordinal(r)} ${mv(r, x.pos)}` : "–"}</td>` : ""}
          ${st.from > 1 ? `<td${hasPR ? "" : ` class="prs-sep"`}>${ordinal(a.pos)} <small>${rec(a)}</small></td>` : ""}
          <td>${ordinal(b.pos)}${st.from > 1 ? ` ${mv(a.pos, b.pos)}` : ""} <small>${rec(b)}</small></td></tr>`; }).join("")}</tbody></table></div>
      <p class="chart-note"># = rank over Gameweeks ${st.from}–${played} only: wins, then points scored.${hasPR ? ` The arrow by the power rank compares the GW${st.last} vote with this stretch;` : ""}${st.from > 1 ? ` the arrow on the table shows the move since ${startLbl === "start" ? "the start" : `Gameweek ${st.from - 1}`}.` : ""}</p>`;
    const g1 = (m, id) => { const t = state.byRoster[id], me = id === m.home ? m.homePts : m.awayPts, op = id === m.home ? m.awayPts : m.homePts;
      return `<span class="prs-g${me > op ? " is-w" : ""}" title="${esc(t.name)}">${crest(t)}<b>${club(t)}</b><span>${num(me, 2)}</span></span>`; };
    const weeks = Array.from({ length: n }, (_, i) => st.from + i).map((w) => {
      const g = state.results.filter((m) => m.week === w);
      if (g.length) return `<section class="prs-week"><h3>Gameweek ${w}</h3><ul class="prs-games">${g.map((m) => `<li>${g1(m, m.home)}${g1(m, m.away)}</li>`).join("")}</ul></section>`;
      const f = (state.fixtures || []).filter((m) => m.week === w);
      if (!f.length) return "";
      const up = (id) => { const t = state.byRoster[id]; return `<span class="prs-g" title="${esc(t.name)}">${crest(t)}<b>${club(t)}</b><span>–</span></span>`; };
      return `<section class="prs-week prs-week--soon"><h3>Gameweek ${w} <small>to come</small></h3><ul class="prs-games">${f.map((m) => `<li>${up(m.home)}${up(m.away)}</li>`).join("")}</ul></section>`;
    }).join("");
    return compact
      ? `${head}${table}<details class="prs-more"><summary>Results in Gameweeks ${st.from}–${st.to}</summary><div class="prs-weeks">${weeks}</div></details>`
      : `${head}${callouts}${table}`;
  }
  // the switch between the last vote's rankings and the stretch since
  function prSetView(v) {
    pr.view = v;
    const since = v === "since";
    $("#prSince").hidden = !since;
    $("#prResults").hidden = since;
    $(".pr-bar").hidden = since;
    const sec = $("#prMainSection"); if (sec) sec.classList.toggle("is-form-view", since);
    $$("#prView [data-view]").forEach((b) => { const on = b.dataset.view === v; b.classList.toggle("is-on", on); b.setAttribute("aria-selected", String(on)); });
    if (since) $("#prSince").innerHTML = prSinceHTML(false);
  }
  function prInitView() {
    const st = prStretch(), el = $("#prView");
    if (!el || pr.scored < PR_ROUNDS[0]) return;
    el.innerHTML = `<button type="button" role="tab" data-view="rank">Gameweek ${pr.week} rankings</button><button type="button" role="tab" data-view="since">${st.voting ? `This round's form` : "Since the last rankings"}</button>`;
    el.hidden = false;
    el.onclick = (e) => { const b = e.target.closest("[data-view]"); if (b) prSetView(b.dataset.view); };
    // between rounds (or while a vote is still open) the stretch comes first; once a vote is revealed, the rankings
    const revealed = pr.results && pr.results.revealed;
    prSetView(pr.view || (pr.scored === pr.week ? "rank" : "since"));
  }

  async function loadPRResults() {
    try {
      const [cur, prev, rounds] = await Promise.all([
        rpc("get_results", { p_week: pr.week }),
        prRoundAtOrBefore(pr.week - 1) ? rpc("get_results", { p_week: prRoundAtOrBefore(pr.week - 1) }) : null,
        rpc("get_rounds"),
      ]);
      pr.results = cur; pr.prev = prev; pr.rounds = rounds;
      // the ballot is only open in a round's own window: Gameweek N scored, rankings not yet revealed
      const closed = (cur && cur.closed) || pr.scored < PR_ROUNDS[0];
      const next = prNextRound(pr.scored);
      $("#ballot").hidden = closed;
      $("#ballotClosed").hidden = !closed;
      if (closed) $("#ballotClosed").innerHTML = pr.scored < PR_ROUNDS[0]
        ? `<b>The first power rankings come after Gameweek ${PR_ROUNDS[0]}.</b> The ballot opens once Sleeper has scored it.`
        : `<b>Voting for Gameweek ${pr.week} has closed.</b> ${next ? `Power rankings happen every five gameweeks: the next ballot opens once Sleeper has scored Gameweek ${next}.` : "That was the last round of the season."}`;
    } catch (e) {
      console.error(e);
      pr.results = null;
    }
    const sel = $("#prArchive");
    const weeks = [...new Set([pr.week, ...(pr.rounds || []).map((r) => r.week)])].sort((a, b) => b - a);
    sel.innerHTML = weeks.map((w) => `<option value="${w}"${w === pr.viewing ? " selected" : ""}>Gameweek ${w}${w === pr.week ? " (current)" : ""}</option>`).join("");
    renderPRResults();
    prInitView();
  }

  // a fresh ballot starts from the last revealed power rankings (minus the voter); clubs it didn't rank, and the
  // very first round, fall back to table order
  function prDefaultOrder() {
    const prev = pr.prev && pr.prev.revealed && pr.prev.teams ? pr.prev.teams : [];
    const at = {};
    prev.forEach((x, i) => { const t = teamByManager(x.manager); if (t) at[t.rosterId] = i; });
    return state.teams.filter((t) => t.manager.toLowerCase() !== pr.voter)
      .sort((a, b) => (at[a.rosterId] ?? 99) - (at[b.rosterId] ?? 99) || a.pos - b.pos).map((t) => t.rosterId);
  }
  // ---- ballot: step 1, who are you ----
  function prStep(n) {
    $$(".pr-step").forEach((s) => (s.hidden = +s.dataset.step !== n));
    const heading = $(`.pr-step[data-step="${n}"] h2, .pr-step[data-step="${n}"] h3`);
    if (heading) { heading.setAttribute("tabindex", "-1"); heading.focus({ preventScroll: true }); }
  }
  function renderWho() {
    const el = $("#prWho");
    el.innerHTML = state.teams.map((t) => `<button type="button" class="pr-who__club" role="radio" aria-checked="${pr.voter === t.manager.toLowerCase()}" data-m="${esc(t.manager.toLowerCase())}">
      ${crest(t)}<span><b>${club(t)}</b><small>${esc(t.manager)}</small></span></button>`).join("");
    $$(".pr-who__club", el).forEach((b) => b.addEventListener("click", () => {
      pr.voter = b.dataset.m;
      $$(".pr-who__club", el).forEach((x) => x.setAttribute("aria-checked", String(x === b)));
      $("#prErr1").textContent = "";
      $("#prCode").focus();
    }));
  }
  async function startBallot() {
    const err = $("#prErr1"), btn = $("#prGo");
    const code = $("#prCode").value.trim();
    if (!pr.voter) { err.textContent = "Pick your club first."; return; }
    if (!code) { err.textContent = "Enter your club code."; $("#prCode").focus(); return; }
    btn.disabled = true; btn.textContent = "Checking…"; err.textContent = "";
    try {
      const res = await rpc("get_my_ballot", { p_week: pr.week, p_voter: pr.voter, p_code: code });
      if (!res.ok) { err.textContent = res.error; $("#prCode").focus(); return; }
      pr.code = code;
      try {
        if ($("#prRemember").checked) localStorage.setItem(PR_STORE, JSON.stringify({ voter: pr.voter, code }));
        else localStorage.removeItem(PR_STORE);
      } catch (_) {}
      const others = state.teams.filter((t) => t.manager.toLowerCase() !== pr.voter);
      const saved = res.ballot;
      pr.order = saved ? saved.rankings.map((m) => rosterOf(m)).filter(Boolean) : prDefaultOrder();
      pr.notes = {};
      if (saved) for (const [m, n] of Object.entries(saved.notes || {})) { const id = rosterOf(m); if (id) pr.notes[id] = n; }
      renderBallot(saved);
      prStep(2);
    } catch (e) {
      console.error(e);
      err.textContent = "Couldn't reach the ballot box. Check your connection and try again.";
    } finally {
      btn.disabled = false; btn.textContent = "Start ranking";
    }
  }

  // ---- ballot: step 2, rank the other clubs ----
  function renderBallot(saved) {
    const me = teamByManager(pr.voter);
    $("#prMe").innerHTML = `${crest(me)}<span>Voting as <b>${club(me)}</b></span>`;
    const prevWk = pr.prev && pr.prev.revealed ? prRoundAtOrBefore(pr.week - 1) : null;
    $("#prSavedNote").textContent = saved ? `You already voted this round (${new Date(saved.submitted_at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}). Submitting again replaces it.`
      : prevWk ? `Starting order: the Gameweek ${prevWk} power rankings. Move clubs up or down from there.` : "Starting order: the league table.";
    const med = weekMedians();
    // every stat carries the club's rank among all clubs (ties share a rank, shown with "=")
    const N = state.teams.length;
    const ranker = (val) => { const all = state.teams.map((o) => val(o)).filter((v) => v != null);
      return (t) => { const v = val(t); if (v == null) return ""; const r = 1 + all.filter((x) => x > v).length, tie = all.filter((x) => x === v).length > 1;
        return `<em class="pr-stat__rk${r === 1 ? " is-top" : r === N ? " is-low" : ""}" title="${tie ? "Joint " : ""}${ordinal(r)} of ${N}">${tie ? "=" : ""}${ordinal(r)}</em>`; }; };
    const ctx = Object.fromEntries(state.teams.map((t) => [t.rosterId, prContext(t, med)]));
    const sRk = {
      rec: ranker((t) => N - t.pos), pf: ranker((t) => t.pf), avg: ranker((t) => ctx[t.rosterId].avg),
      ap: ranker((t) => (t.allPlay ? t.allPlay.w - t.allPlay.l : null)), hl: ranker((t) => ctx[t.rosterId].hardLuck), lw: ranker((t) => ctx[t.rosterId].lucky), pa: ranker((t) => t.pa),
    };
    // the stretch since the last power rankings (the five gameweeks this vote is about)
    const st = prStretch(), played = Math.min(pr.scored, st.to);
    const since = {};
    if (st.from > 1 && played >= st.from) {
      const byWk = {};
      state.teams.forEach((t) => t.games.forEach((g) => { if (g.week >= st.from && g.week <= played) (byWk[g.week] ||= []).push({ id: t.rosterId, s: g.score }); }));
      state.teams.forEach((t) => {
        const g = t.games.filter((x) => x.week >= st.from && x.week <= played).sort((a, b) => a.week - b.week);
        const ap = { w: 0, l: 0 };
        g.forEach((x) => byWk[x.week].forEach((o) => { if (o.id !== t.rosterId) { if (o.s < x.score) ap.w++; else if (o.s > x.score) ap.l++; } }));
        since[t.rosterId] = { g, w: g.filter((x) => x.res === "W").length, l: g.filter((x) => x.res === "L").length, d: g.filter((x) => x.res === "D").length,
          pf: g.reduce((a, x) => a + x.score, 0), pa: g.reduce((a, x) => a + x.oppScore, 0), best: g.length ? Math.max(...g.map((x) => x.score)) : null, ap,
          hl: g.filter((x) => x.res === "L" && x.score > med[x.week]).length, lw: g.filter((x) => x.res === "W" && x.score < med[x.week]).length };
        since[t.rosterId].avg = g.length ? since[t.rosterId].pf / g.length : null;
      });
    }
    const S = (t) => since[t.rosterId];
    const hasSince = Object.keys(since).length > 0;
    const xRk = hasSince ? {
      rec: ranker((t) => S(t).w * 1e4 + S(t).d * 1e3 + S(t).pf / 100), pf: ranker((t) => S(t).pf), avg: ranker((t) => S(t).avg),
      ap: ranker((t) => S(t).ap.w - S(t).ap.l), hl: ranker((t) => S(t).hl), lw: ranker((t) => S(t).lw), pa: ranker((t) => S(t).pa),
    } : null;
    const lastLbl = hasSince ? (pr.prev && pr.prev.revealed ? `Since the GW${st.last} rankings` : `Gameweeks ${st.from}–${played}`) : "";
    // one switch for every card: the stretch since the last rankings (default) or the whole season
    let sw = $("#prStatView");
    if (!sw) {
      sw = document.createElement("div"); sw.id = "prStatView"; sw.className = "pr-statview";
      sw.setAttribute("role", "group"); sw.setAttribute("aria-label", "Stats shown on each card");
      $("#prList").before(sw);
      sw.addEventListener("click", (e) => { const b = e.target.closest("[data-v]"); if (!b) return; pr.statView = b.dataset.v; prApplyStatView(); });
    }
    sw.hidden = !hasSince;
    sw.innerHTML = `<span class="pr-statview__lbl">Card stats</span><button type="button" data-v="since"><span class="pr-stat__long">${lastLbl}</span><span class="pr-stat__short">${pr.prev && pr.prev.revealed ? `Since GW${st.last}` : `GW${st.from}–${played}`}</span></button><button type="button" data-v="season">Season</button>`;
    if (!hasSince) pr.statView = "season"; else if (!pr.statView) pr.statView = "since";
    // one club's header and stat rows, shared by the ballot cards and the voter's own card
    const bits = (id) => {
      const t = state.byRoster[id], c = ctx[id];
      const form = t.record.slice(-5).split("").map((r) => `<i class="${r}">${r === "T" ? "D" : r}</i>`).join("");
      const SHORT = { "Points for": "Pts for", "Hard-luck losses": "Hard-luck Ls", "Lucky wins": "Lucky Ws", "Points against": "Pts against" };
      const stat = (v, l, cls = "", rk = "", tip = "") => `<span class="pr-stat ${cls}"${tip ? ` title="${tip}"` : ""}><b>${v}</b>${rk}<small>${SHORT[l] ? `<span class="pr-stat__long">${l}</span><span class="pr-stat__short">${SHORT[l]}</span>` : l}</small></span>`;
      const HL = "Losses where the club still outscored that gameweek's median (the middle of all eight scores)";
      const PA = "Points scored against them. 1st = the most, i.e. the toughest opponents";
      const LW = "Wins where the club scored below that gameweek's median: they'd have lost to most of the league";
      const s = since[id];
      const head = `<div class="pr-card__id">${crest(t)}<span><b>${club(t)}</b><small>${esc(t.manager)} · ${ordinal(t.pos)} in the table${t.streak ? ` · ${esc(t.streak)} streak` : ""}</small></span>
            <span class="form" aria-label="Last five: ${esc(t.record.slice(-5))}">${form}</span></div>`;
      const sinceRow = s ? `<div class="pr-card__block pr-card__block--since"><p class="pr-card__lbl">${lastLbl} <small>GW${st.from}–${played}</small></p>
          <div class="pr-card__stats">
            ${stat(`${s.w}-${s.d}-${s.l}`, "Record", "", xRk.rec(t))}
            ${stat(num(s.pf), "Points for", "", xRk.pf(t))}
            ${stat(num(s.avg), "Avg / week", "", xRk.avg(t))}
            ${stat(`${s.ap.w}-${s.ap.l}`, "All-Play", "", xRk.ap(t))}
            ${stat(s.hl, "Hard-luck losses", s.hl ? "is-flag" : "", xRk.hl(t), HL)}
            ${stat(s.lw, "Lucky wins", s.lw ? "is-lucky" : "", xRk.lw(t), LW)}
            ${stat(num(s.pa), "Points against", "", xRk.pa(t), PA)}
            ${miniSpark(s.g)}
          </div></div>` : "";
      const seasonRow = `<div class="pr-card__block pr-card__block--season"><p class="pr-card__lbl">Season</p>
          <div class="pr-card__stats">
            ${stat(`${t.w}-${t.d}-${t.l}`, "Record", "", sRk.rec(t))}
            ${stat(num(t.pf), "Points for", "", sRk.pf(t))}
            ${stat(num(c.avg), "Avg / week", "", sRk.avg(t))}
            ${stat(t.allPlay ? `${t.allPlay.w}-${t.allPlay.l}` : "–", "All-Play", "", sRk.ap(t))}
            ${stat(c.hardLuck, "Hard-luck losses", c.hardLuck ? "is-flag" : "", sRk.hl(t), HL)}
            ${stat(c.lucky, "Lucky wins", c.lucky ? "is-lucky" : "", sRk.lw(t), LW)}
            ${stat(num(t.pa), "Points against", "", sRk.pa(t), PA)}
            ${miniSpark(t.games)}
          </div></div>`;
      return { t, head, sinceRow, seasonRow };
    };
    // the voter's own club, for reference: same stats and ranks, not on the ballot
    let mine = $("#prMine");
    if (!mine) { mine = document.createElement("ul"); mine.id = "prMine"; mine.className = "pr-list pr-mine"; $("#prList").before(mine); }
    const meId = me ? me.rosterId : null;
    if (meId != null && state.byRoster[meId]) {
      const m = bits(meId);
      mine.innerHTML = `<li class="pr-card pr-card--me">
        <span class="pr-card__rank pr-card__rank--me">You</span>
        <div class="pr-card__main">
          <p class="pr-mine__note">Your club, for comparison. You don't rank yourself.</p>
          ${m.head}${m.sinceRow}${m.seasonRow}
        </div>
      </li>`;
      mine.hidden = false;
    } else mine.hidden = true;
    // what the less obvious numbers mean
    let key = $("#prKey");
    if (!key) { key = document.createElement("div"); key.id = "prKey"; key.className = "pr-key"; sw.after(key); }
    key.innerHTML = `<p><b class="pr-key__flag">Hard-luck losses</b> Defeats where the club still scored more than that gameweek's median (the middle of all eight scores). They'd have beaten most of the league that week.</p>
      <p><b class="pr-key__lucky">Lucky wins</b> The opposite: wins where the club scored below the median. Most of the league would have beaten them that week.</p>
      <p><b>Rank badges</b> Where the club sits out of ${N} for that stat. Gold is 1st, red is last, and "=" means tied. For hard-luck losses, lucky wins and points against, 1st means the most.</p>
      <p><b>All-Play</b> The record if the club had played every other club every week.</p>
      <p><b>${EMBLEM.top[0]} and ${EMBLEM.bottom[0]}</b> The crown is worn by the club voted No. 1 in the last revealed power rankings, the poo by the club voted last. They stay until the next rankings are revealed.</p>`;
    $("#prList").innerHTML = pr.order.map((id) => {
      const { t, head, sinceRow, seasonRow } = bits(id);
      return `<li class="pr-card" data-id="${id}">
        <span class="pr-card__rank" aria-hidden="true"></span>
        <span class="pr-card__handle" aria-hidden="true" title="Drag to reorder"><svg viewBox="0 0 16 16"><circle cx="5" cy="4" r="1.3"/><circle cx="11" cy="4" r="1.3"/><circle cx="5" cy="8" r="1.3"/><circle cx="11" cy="8" r="1.3"/><circle cx="5" cy="12" r="1.3"/><circle cx="11" cy="12" r="1.3"/></svg></span>
        <div class="pr-card__main">
          ${head}
          ${sinceRow}
          ${seasonRow}
          <label class="pr-card__note"><span class="visually-hidden">Note on ${esc(t.name)} (optional)</span>
            <textarea rows="2" maxlength="280" placeholder="Hot take on ${esc(t.name)} (optional)" data-id="${id}">${esc(pr.notes[id] || "")}</textarea></label>
        </div>
        <span class="pr-card__move">
          <button type="button" class="pr-up" aria-label="Move ${esc(t.name)} up"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg></button>
          <button type="button" class="pr-down" aria-label="Move ${esc(t.name)} down"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg></button>
        </span>
      </li>`;
    }).join("");
    numberCards();
    prApplyStatView();
  }
  function prApplyStatView() {
    const v = pr.statView || "since";
    $("#prList").dataset.view = v;
    if ($("#prMine")) $("#prMine").dataset.view = v;
    $$("#prStatView [data-v]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === v)));
  }
  function numberCards() {
    const cards = $$("#prList .pr-card");
    pr.order = cards.map((c) => +c.dataset.id);
    cards.forEach((c, i) => {
      $(".pr-card__rank", c).textContent = i + 1;
      $(".pr-up", c).disabled = i === 0;
      $(".pr-down", c).disabled = i === cards.length - 1;
      c.setAttribute("aria-label", `${i + 1}. ${state.byRoster[c.dataset.id].name}`);
    });
  }
  function moveCard(card, dir) {
    const sib = dir < 0 ? card.previousElementSibling : card.nextElementSibling;
    if (!sib) return;
    const before = card.getBoundingClientRect().top;
    dir < 0 ? sib.before(card) : sib.after(card);
    // slide from the old spot to the new one
    if (!reduceMotion()) {
      const delta = before - card.getBoundingClientRect().top;
      card.animate([{ transform: `translateY(${delta}px)` }, { transform: "none" }], { duration: 220, easing: "cubic-bezier(.16,1,.3,1)" });
    }
    numberCards();
    $("#prStatus").textContent = `${state.byRoster[card.dataset.id].name} moved to ${pr.order.indexOf(+card.dataset.id) + 1}.`;
  }
  function bindBallot() {
    const list = $("#prList");
    list.addEventListener("click", (e) => {
      const b = e.target.closest(".pr-up, .pr-down");
      if (!b) return;
      const card = b.closest(".pr-card");
      moveCard(card, b.classList.contains("pr-up") ? -1 : 1);
      const again = $(b.classList.contains("pr-up") ? ".pr-up" : ".pr-down", card);
      (again.disabled ? $(b.classList.contains("pr-up") ? ".pr-down" : ".pr-up", card) : again).focus();
    });
    list.addEventListener("input", (e) => {
      if (e.target.matches("textarea")) pr.notes[e.target.dataset.id] = e.target.value;
    });
    // drag to reorder: the card follows the pointer and swaps past a neighbour's midpoint
    list.addEventListener("pointerdown", (e) => {
      const handle = e.target.closest(".pr-card__handle");
      if (!handle || e.button > 0) return;
      e.preventDefault();
      const card = handle.closest(".pr-card");
      let startY = e.clientY;
      card.classList.add("is-drag");
      handle.setPointerCapture(e.pointerId);
      const move = (ev) => {
        let dy = ev.clientY - startY;
        const prev = card.previousElementSibling, next = card.nextElementSibling;
        if (next && dy > next.offsetHeight / 2) { next.after(card); startY += next.offsetHeight + 10; dy = ev.clientY - startY; numberCards(); }
        else if (prev && dy < -prev.offsetHeight / 2) { prev.before(card); startY -= prev.offsetHeight + 10; dy = ev.clientY - startY; numberCards(); }
        card.style.transform = `translateY(${dy}px)`;
      };
      const up = () => {
        card.classList.remove("is-drag");
        card.style.transform = "";
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        handle.removeEventListener("pointercancel", up);
        numberCards();
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
      handle.addEventListener("pointercancel", up);
    });
  }
  async function submitBallot() {
    const btn = $("#prSubmit"), err = $("#prErr2");
    btn.disabled = true; btn.textContent = "Submitting…"; err.textContent = "";
    const notes = {};
    pr.order.forEach((id) => { const n = (pr.notes[id] || "").trim(); if (n) notes[state.byRoster[id].manager.toLowerCase()] = n; });
    try {
      const res = await rpc("submit_ballot", {
        p_week: pr.week, p_voter: pr.voter, p_code: pr.code,
        p_rankings: pr.order.map((id) => state.byRoster[id].manager.toLowerCase()), p_notes: notes,
      });
      if (!res.ok) { err.textContent = res.error; return; }
      $("#prDoneList").innerHTML = pr.order.map((id) => `<li>${crest(state.byRoster[id])}<b>${club(state.byRoster[id])}</b></li>`).join("");
      prStep(3);
      pr.viewing = pr.week;
      loadPRResults();
    } catch (e) {
      console.error(e);
      err.textContent = "Couldn't submit. Check your connection and try again. Your ranking is still here.";
    } finally {
      btn.disabled = false; btn.textContent = "Submit ballot";
    }
  }

  // latest round with public results (3+ ballots) decides who wears the crown and the poo
  async function loadEmblems() {
    try {
      const rounds = (await rpc("get_rounds")).slice(0, 3);
      for (const round of rounds) {
        const res = await rpc("get_results", { p_week: round.week });
        if (res.revealed && res.teams && res.teams.length >= 2)
          return { week: round.week, top: res.teams[0].manager, bottom: res.teams[res.teams.length - 1].manager };
      }
      return null;
    } catch (_) { return null; }
  }

  function initPower() {
    if (!$("#prResults")) return;
    pr.scored = (state.league.settings && state.league.settings.last_scored_leg) || Math.max(1, state.week - 1);
    pr.week = prRoundAtOrBefore(pr.scored) || PR_ROUNDS[0];
    pr.viewing = pr.week;
    $$(".js-pr-week").forEach((e) => (e.textContent = pr.week));
    $$(".js-pr-next").forEach((e) => (e.textContent = pr.week + 1));
    try {
      const saved = JSON.parse(localStorage.getItem(PR_STORE) || "null");
      if (saved) { pr.voter = saved.voter; $("#prCode").value = saved.code; }
    } catch (_) {}
    renderWho();
    bindBallot();
    $("#prGo").addEventListener("click", startBallot);
    $("#prCode").addEventListener("keydown", (e) => { if (e.key === "Enter") startBallot(); });
    $("#prBack").addEventListener("click", () => prStep(1));
    $("#prSubmit").addEventListener("click", submitBallot);
    $("#prEdit").addEventListener("click", () => startBallot());
    // from the ballot to the form tab (the ballot itself only lives on the rankings tab)
    $("#prJumpForm").addEventListener("click", () => { prSetView("since"); const v = $("#prView"); window.scrollTo(0, v.getBoundingClientRect().top + scrollY - 96); });
    $("#prArchive").addEventListener("change", async (e) => {
      pr.viewing = +e.target.value;
      if (pr.viewing !== pr.week) {
        try { pr.archive = await rpc("get_results", { p_week: pr.viewing }); } catch (_) { pr.archive = null; }
      }
      renderPRResults();
    });
    loadPRResults();
  }

  // ---------- HOME SNAPSHOT ----------
  function renderHomeSnap() {
    const table = $("#homeTable");
    if (table) {
      table.innerHTML = state.teams.map((t) => `
        <li class="mini-row${t.pos <= PLAYOFF_SPOTS ? " is-po" : ""}${t.pos === state.teams.length ? " is-spoon" : ""}">
          <a href="clubs.html#club-${t.rosterId}">
            <span class="mini-pos">${t.pos}</span>${crest(t)}<span class="mini-name">${club(t)}</span>
            <span class="mini-rec">${t.w}-${t.d}-${t.l}</span><span class="mini-pts">${num(t.pf)}</span>
          </a>
        </li>`).join("");
    }
    const feed = $("#homeFeed");
    if (feed && state.txns.length) {
      feed.innerHTML = state.txns.slice(0, 4).map((tx) => {
        const { head, main } = txnSummary(tx);
        const bid = tx.type === "waiver" && tx.settings && tx.settings.waiver_bid;
        const label = { waiver: "Waiver", free_agent: "Free agent", trade: "Trade" }[tx.type] || tx.type;
        return `<li class="mini-feed__item">${main ? crest(main) : ""}
          <span class="mini-feed__body"><span class="feed__type ${tx.type}">${label}</span><span class="mini-feed__head">${head}</span></span>
          <span class="mini-feed__side">${bid ? `<b>$${bid}</b>` : ""}<small>${when(tx.status_updated || tx.created)}</small></span></li>`;
      }).join("");
    }
  }

  // ---------- reveal + nav state ----------
  function observeReveals() {
    const io = new IntersectionObserver((entries) => {
      entries.forEach((e) => {
        if (!e.isIntersecting) return;
        const siblings = [...e.target.parentElement.children];
        e.target.style.transitionDelay = e.target.matches(".tk, .derby") ? `${Math.min(siblings.indexOf(e.target), 10) * 50}ms` : "";
        e.target.classList.add("is-in");
        io.unobserve(e.target);
      });
    }, { threshold: 0.12, rootMargin: "0px 0px -40px 0px" });
    $$(".reveal:not(.is-in), .tk:not(.is-in)").forEach((el) => io.observe(el));
  }

  // mobile menu
  const toggle = $("#navToggle"), menu = $("#mobileMenu");
  toggle.addEventListener("click", () => {
    const open = toggle.getAttribute("aria-expanded") !== "true";
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
    menu.hidden = !open;
    // the home nav is see-through over the hero; go solid while the menu is open so it reads on paper
    const nav = $("#nav");
    nav.classList.toggle("is-open", open);
    document.documentElement.classList.toggle("menu-open", open);   // page behind stays put while the menu scrolls
    nav.classList.toggle("is-solid", open || window.scrollY > 40 || nav.classList.contains("is-page"));
  });
  menu.addEventListener("click", (e) => { if (e.target.tagName === "A") toggle.click(); });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    hideTip();
    if (!menu.hidden) { toggle.click(); toggle.focus(); }
    else if ($("#clubProfile") && !$("#clubProfile").hidden) closeClub();
  });

  // ---------- boot ----------
  function showError(err) {
    console.error(err);
    const box = `<div class="error-box" role="alert"><strong>Couldn't reach Sleeper.</strong> Check your connection and try again.<br><button type="button" onclick="location.reload()">Retry</button></div>`;
    const target = $("main .section") || $("main");
    if (target) target.insertAdjacentHTML("afterbegin", box);
  }

  // ---------- LINEUP PLANNER (planner.html) ----------
  // A club's squad grouped by kick-off time for one gameweek. Sleeper locks a player at his club's kick-off,
  // and a player who has played can't be benched or dropped, so the planner shows what's still movable when,
  // checks a planned XI is legal, and warns when nobody droppable is left for the last day.
  const plan = { ready: false, club: null, week: null, weeks: [], ko: {}, live: {}, picks: {} };
  const PLAN_KEY = "mater-plan";
  const PLAN_SLOT_NAME = { F: "forward", M: "midfielder", D: "defender", GK: "goalkeeper", FM_FLEX: "forward or midfielder", MD_FLEX: "midfielder or defender", FMD_FLEX: "outfield player" };
  const planSlots = () => ((state.league && state.league.roster_positions) || []).filter((s) => s !== "BN" && s !== "IR");
  const planAllowed = (slot) => FLEX[slot] || [slot];
  // fit a set of players into the XI slots (augmenting paths); returns the slot each player takes, and empty slots
  function planFit(pids) {
    const slots = planSlots(), owner = slots.map(() => null);
    const elig = (pid) => { const p = state.players[pid] || {}; return p.ps && p.ps.length ? p.ps : [p.p]; };
    const tryPlace = (pid, seen) => {
      for (let i = 0; i < slots.length; i++) {
        if (seen.has(i) || !planAllowed(slots[i]).some((x) => elig(pid).includes(x))) continue;
        seen.add(i);
        if (owner[i] === null || tryPlace(owner[i], seen)) { owner[i] = pid; return true; }
      }
      return false;
    };
    // place goalkeepers and single-position players first so flex slots stay free for the dual-position ones
    const order = [...pids].sort((a, b) => elig(a).length - elig(b).length);
    const unplaced = order.filter((pid) => !tryPlace(pid, new Set()));
    const lines = { D: 0, M: 0, F: 0 };
    owner.forEach((pid, i) => {
      if (pid === null || slots[i] === "GK") return;
      const ok = planAllowed(slots[i]), own = elig(pid).find((x) => ok.includes(x));
      if (lines[own] !== undefined) lines[own]++;
    });
    return { empty: slots.filter((_, i) => owner[i] === null), unplaced, formation: `${lines.D}-${lines.M}-${lines.F}` };
  }
  async function initPlanner() {
    const root = $("#planRoot");
    if (!root || plan.ready || !Object.keys(state.players || {}).length) return;
    plan.ready = true;
    const [ko] = await Promise.all([
      fetch("data/kickoffs.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      state.model ? null : fetch("data/model.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).then((m) => { if (m) state.model = m; }).catch(() => {}),
    ]);
    if (!ko || !ko.gw) { root.innerHTML = `<p class="pending-note">Couldn't load the kick-off times. Try refreshing.</p>`; return; }
    const now = Date.now();
    plan.ko = Object.fromEntries(Object.entries(ko.gw).map(([w, fs]) => [+w, fs.map(([h, a, k]) => ({ h, a, k: Date.parse(k) }))]));
    // this gameweek (until its last match has had time to finish) and the next two
    plan.weeks = Object.keys(plan.ko).map(Number).sort((a, b) => a - b).filter((w) => Math.max(...plan.ko[w].map((f) => f.k)) + 2.5 * 36e5 > now).slice(0, 3);
    if (!plan.weeks.length) { root.innerHTML = `<p class="pending-note">The season's over: no gameweeks left to plan.</p>`; return; }
    plan.week = plan.weeks[0];
    try { plan.picks = JSON.parse(localStorage.getItem(PLAN_KEY) || "{}") || {}; } catch (_) { plan.picks = {}; }
    const saved = +localStorage.getItem(`${PLAN_KEY}-club`);
    const hash = +((location.hash.match(/^#plan-(\d+)$/) || [])[1]);
    plan.club = state.byRoster[hash] ? hash : state.byRoster[saved] ? saved : state.teams[0].rosterId;
    // live minutes for a gameweek that has started: a player who has played can't be benched or dropped
    const season = state.league.season;
    await Promise.all(plan.weeks.filter((w) => plan.ko[w].some((f) => f.k <= now)).map(async (w) => { plan.live[w] = await get(`/stats/${SPORT}/regular/${season}/${w}`).catch(() => ({})); }));
    root.addEventListener("click", (e) => {
      const c = e.target.closest("[data-planclub]");
      if (c) { plan.club = +c.dataset.planclub; try { localStorage.setItem(`${PLAN_KEY}-club`, plan.club); } catch (_) {} history.replaceState(null, "", `#plan-${plan.club}`); renderPlanner(); return; }
      const w = e.target.closest("[data-planweek]");
      if (w) { plan.week = +w.dataset.planweek; renderPlanner(); return; }
      if (e.target.closest("[data-planreset]")) { delete plan.picks[`${plan.club}|${plan.week}`]; planSave(); renderPlanner(); return; }
      const p = e.target.closest("[data-planpid]");
      if (p && !p.disabled) {
        const key = `${plan.club}|${plan.week}`, set = new Set(planXI());
        set.has(p.dataset.planpid) ? set.delete(p.dataset.planpid) : set.add(p.dataset.planpid);
        plan.picks[key] = [...set]; planSave(); renderPlanner();
      }
    });
    renderPlanner();
  }
  const planSave = () => { try { localStorage.setItem(PLAN_KEY, JSON.stringify(plan.picks)); } catch (_) {} };
  // the squad for the chosen club and week, each player with his match, lock state and projection
  function planRows() {
    const t = state.byRoster[plan.club], w = plan.week, now = Date.now(), m = state.model, live = plan.live[w] || {};
    const fx = {};
    for (const f of plan.ko[w] || []) { (fx[f.h] ||= []).push({ opp: f.a, home: true, k: f.k }); (fx[f.a] ||= []).push({ opp: f.h, home: false, k: f.k }); }
    const proj = (pid) => { const x = m && m.players && m.players[pid], i = m ? w - m.nextGw : -1; return x && x.w && i >= 0 && i < x.w.length ? x.w[i] : null; };
    return t.players.filter((pid) => !t.reserve.includes(pid)).map((pid) => {
      const p = state.players[pid] || { n: `Player ${pid}`, ps: [], p: "", c: "", i: "" }, games = (fx[p.c] || []).sort((a, b) => a.k - b.k);
      const k = games.length ? games[0].k : null, l = live[pid];
      return { pid, p, games, k, locked: k !== null && now >= k, played: !!(l && l.min), pts: l && l.min ? scorePts(l) : null, proj: proj(pid), sleeperXI: t.starters.includes(pid) };
    });
  }
  // the planned XI: a locked player stays where Sleeper has him; everyone else follows the manager's picks
  function planXI(rows = planRows()) {
    const mine = plan.picks[`${plan.club}|${plan.week}`];
    return rows.filter((r) => (r.locked || !mine ? r.sleeperXI : mine.includes(r.pid))).map((r) => r.pid);
  }
  function renderPlanner() {
    const root = $("#planRoot"), t = state.byRoster[plan.club];
    if (!root || !t) return;
    const rows = planRows(), xi = new Set(planXI(rows)), byPid = Object.fromEntries(rows.map((r) => [r.pid, r]));
    const fit = planFit([...xi]), w = plan.week, fixtures = plan.ko[w] || [];
    const dayFmt = (k) => new Date(k).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
    const timeFmt = (k) => new Date(k).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    const dayKey = (k) => new Date(k).toDateString();
    const posTag = (p) => (p.ps && p.ps.length ? p.ps : [p.p]).map((x) => ({ GK: "GK", D: "DEF", M: "MID", F: "FWD" }[x] || x)).join("/");
    const short = (r) => r.p.l || r.p.n;
    const projXI = [...xi].reduce((s, pid) => s + ((byPid[pid] && byPid[pid].proj) || 0), 0);
    const clubs = `<div class="plan-clubs" role="radiogroup" aria-label="Club">${state.teams.map((x) => `<button type="button" role="radio" aria-checked="${x.rosterId === plan.club}" class="plan-club${x.rosterId === plan.club ? " is-on" : ""}" data-planclub="${x.rosterId}">${crest(x, "sm")}<span>${esc(x.name)}</span></button>`).join("")}</div>`;
    const weeks = `<div class="filters plan-weeks" role="group" aria-label="Gameweek">${plan.weeks.map((x, i) => `<button type="button" class="chip${x === w ? " is-active" : ""}" data-planweek="${x}" aria-pressed="${x === w}">GW${x}${i === 0 ? (plan.ko[x].some((f) => f.k <= Date.now()) ? " · Live" : " · Next") : ""}</button>`).join("")}</div>`;

    // ---- checks ----
    const checks = [];   // [level, html]  level: ok | warn | bad
    const xiRows = [...xi].map((pid) => byPid[pid]).filter(Boolean);
    if (xi.size === 11 && !fit.empty.length) checks.push(["ok", `Your planned XI is full and legal: <b>${fit.formation}</b>.`]);
    else {
      const need = fit.empty.map((s) => PLAN_SLOT_NAME[s] || s);
      checks.push(["bad", xi.size > 11 ? `You've picked <b>${xi.size}</b> players. Take ${xi.size - 11} out.` : `Your planned XI has <b>${xi.size} of 11</b>${need.length ? `: still needs a ${need.join(", a ")}` : ""}.`]);
      if (fit.unplaced.length && xi.size <= 11) checks.push(["bad", `No legal slot left for ${fit.unplaced.map((pid) => `<b>${esc(short(byPid[pid]))}</b>`).join(", ")}: you have too many at that position.`]);
    }
    const blank = xiRows.filter((r) => !r.games.length);
    if (blank.length) checks.push(["bad", `${blank.map((r) => `<b>${esc(short(r))}</b>`).join(", ")} ${blank.length > 1 ? "have" : "has"} no match this gameweek.`]);
    const out = xiRows.filter((r) => /^(Out|Sus|IR)/i.test(r.p.i || "") && !r.played);
    if (out.length) checks.push(["bad", `${out.map((r) => `<b>${esc(short(r))}</b> (${esc(r.p.i)})`).join(", ")} ${out.length > 1 ? "are" : "is"} in your XI.`]);
    const doubt = xiRows.filter((r) => /^(GTD|Doubt|Questionable)/i.test(r.p.i || "") && !r.locked);
    // cover: a bench player who kicks off at the same time or later and could take his place legally
    const bench = rows.filter((r) => !xi.has(r.pid) && !r.locked && r.games.length && !/^(Out|Sus|IR)/i.test(r.p.i || ""));
    const coverFor = (s) => bench.filter((b) => b.k >= s.k && planFit([...xi].filter((x) => x !== s.pid).concat(b.pid)).empty.length <= fit.empty.length);
    if (doubt.length) checks.push(["warn", doubt.map((r) => { const c = coverFor(r); return `<b>${esc(short(r))}</b> is doubtful (${esc(r.p.i)}). ${c.length ? `If he's ruled out at team news, ${c.slice(0, 2).map((b) => `<b>${esc(short(b))}</b>`).join(" or ")} can still come in.` : `<b>Nobody on your bench who plays at the same time or later can replace him.</b>`}`; }).join("<br>")]);
    const noCover = xiRows.filter((r) => r.games.length && !r.locked && !doubt.includes(r) && !coverFor(r).length);
    if (noCover.length) checks.push(["warn", `No late cover for ${noCover.map((r) => `<b>${esc(short(r))}</b> (${dayFmt(r.k)} ${timeFmt(r.k)})`).join(", ")}. ${noCover.length > 1 ? "If one of them is" : "If he's"} ruled out at team news, nobody on your bench who plays at the same time or later can take his place.`]);
    // the last-day squeeze: who could still be dropped for a free agent on the gameweek's final day
    if (fixtures.length) {
      const lastK = Math.max(...fixtures.map((f) => f.k)), lastDay = dayKey(lastK), dayName = new Date(lastK).toLocaleDateString(undefined, { weekday: "long" });
      const spares = rows.filter((r) => !xi.has(r.pid) && (!r.games.length || dayKey(r.k) === lastDay) && !r.played).sort((a, b) => (a.proj || 0) - (b.proj || 0));
      if (Date.now() > lastK) {}
      else if (!spares.length) checks.push(["bad", `<b>No spare on ${dayName}.</b> Every bench player will have played before ${dayName}'s matches. If a starter is ruled out late, you can't drop anyone to make room for a free agent. Keep a fringe player whose club plays on ${dayName} (or not at all) on your bench.`]);
      else {
        const s = spares[0], good = (s.proj || 0) >= 6;
        checks.push([good ? "warn" : "ok", `On ${dayName} you can still drop ${spares.slice(0, 3).map((r) => `<b>${esc(short(r))}</b>${r.proj != null ? ` (${num(r.proj)})` : ""}`).join(", ")} to pick someone up.${good ? ` That's ${spares.length > 1 ? "your weakest late spare, and he's" : "your only late spare, and he's"} a useful player: consider swapping an early-kickoff bench player for a free agent who plays on ${dayName}.` : ""}`]);
      }
    }
    const icon = { ok: "✓", warn: "!", bad: "✕" };
    const summary = `<div class="plan-sum">
      <div class="plan-sum__head">${crest(t, "md")}<div><h2>${esc(t.name)} · Gameweek ${w}</h2><p><b>${xi.size}</b>/11 planned${xi.size === 11 && !fit.empty.length ? ` · ${fit.formation}` : ""}${projXI ? ` · projected <b>${num(projXI)}</b>` : ""}</p></div>
      ${plan.picks[`${plan.club}|${w}`] ? `<button type="button" class="chip" data-planreset>Reset to Sleeper lineup</button>` : ""}</div>
      <ul class="plan-checks">${checks.map(([lv, h]) => `<li class="is-${lv}"><span aria-hidden="true">${icon[lv]}</span><p>${h}</p></li>`).join("")}</ul>
      <p class="chart-note">Tap a player to move him in or out of your planned XI. It starts as your current Sleeper lineup and is saved on this device only: make the changes on Sleeper too. Times are in your time zone.</p>
    </div>`;

    // ---- timeline: one column per kick-off ----
    const groups = {};
    for (const r of rows) (groups[r.k ?? "none"] ||= []).push(r);
    const order = { GK: 0, D: 1, M: 2, F: 3 };
    const chip = (r) => {
      const inXI = xi.has(r.pid), g = r.games[0], tag = r.p.i ? `<em class="plan-p__inj">${esc(r.p.i)}</em>` : "";
      const opp = r.games.map((x) => `${x.home ? "v" : "@"} ${esc(x.opp)}`).join(", ");
      const right = r.played ? `<i>${num(r.pts)} pts</i>` : r.proj != null ? `<i>${num(r.proj)}</i>` : "";
      const lockMsg = r.locked ? (r.played ? "Played: can't be benched or dropped" : "Locked: his match has kicked off") : inXI ? "In your planned XI: tap to bench him" : "On the bench: tap to start him";
      return `<button type="button" class="plan-p${inXI ? " is-xi" : ""}${r.locked ? " is-locked" : ""}" data-planpid="${esc(r.pid)}" aria-pressed="${inXI}" ${r.locked ? "disabled" : ""} title="${esc(lockMsg)}">
        <span class="plan-p__pos">${posTag(r.p)}</span><span class="plan-p__nm"><b>${esc(r.p.n)}</b><small>${g ? opp : "No match"}${tag}</small></span>${right}${r.locked ? `<span class="plan-p__lock" aria-label="Locked">🔒</span>` : ""}</button>`;
    };
    const cols = Object.keys(groups).sort((a, b) => (a === "none") - (b === "none") || a - b).map((k) => {
      const rs = groups[k].sort((a, b) => xi.has(b.pid) - xi.has(a.pid) || (order[a.p.p] ?? 9) - (order[b.p.p] ?? 9) || (b.proj || 0) - (a.proj || 0));
      const kk = +k, started = k !== "none" && Date.now() >= kk;
      const games = k === "none" ? "" : fixtures.filter((f) => f.k === kk).map((f) => `${f.h} v ${f.a}`).join(" · ");
      const nXI = rs.filter((r) => xi.has(r.pid)).length;
      return `<section class="plan-col${started ? " is-started" : ""}">
        <header class="plan-col__head"><b>${k === "none" ? "No match" : `${dayFmt(kk)} · ${timeFmt(kk)}`}</b><small>${k === "none" ? "These players don't play this gameweek" : esc(games)}</small><span>${nXI} in XI · ${rs.length - nXI} on bench${started ? " · kicked off" : ""}</span></header>
        <div class="plan-col__list">${rs.map(chip).join("")}</div></section>`;
    }).join("");
    const ir = t.reserve.length ? `<p class="chart-note">Injured reserve (not counted): ${t.reserve.map((pid) => esc((state.players[pid] || {}).n || pid)).join(", ")}.</p>` : "";
    root.innerHTML = `${clubs}${weeks}${summary}<div class="plan-time">${cols}</div>${ir}`;
  }

  async function boot() {
    try {
      const [league, users, rosters, sportState, matchRows, cupRows, emblems, lineupRows, fixtureRows] = await Promise.all([
        get(`/league/${LEAGUE_ID}`), get(`/league/${LEAGUE_ID}/users`), get(`/league/${LEAGUE_ID}/rosters`), get(`/state/${SPORT}`).catch(() => ({})),
        getCSV("data/matchups.csv"), getCSV("data/cup.csv"), loadEmblems(), $("#muList") || $("#gzRoot") || $("#homeNews") || $("#clubGrid") || $("#derbies") || $("#bracket") || $("#tableGA") || $("#recRows") ? getCSV("data/lineups.csv") : [],
        $("#muList") || $("#prResults") ? getCSV("data/fixtures.csv") : [],
      ]);
      state.lineups = lineupRows;
      state.league = league;
      state.week = sportState.display_week || sportState.week || (league.settings && league.settings.leg) || 1;
      state.teams = rank(buildTeams(users, rosters));
      state.byRoster = Object.fromEntries(state.teams.map((t) => [t.rosterId, t]));
      state.derbies = buildDerbies();
      if (emblems) {
        state.prEmblemWeek = emblems.week;
        const top = teamByManager(emblems.top), bottom = teamByManager(emblems.bottom);
        if (top) top.prTag = "top";
        if (bottom && bottom !== top) bottom.prTag = "bottom";
      }
      state.results = loadResults(matchRows);
      state.fixtures = (fixtureRows || []).map((r) => ({ week: +r.week, home: rosterOf(r.home), away: rosterOf(r.away) })).filter((m) => m.week && m.home && m.away);
      state.cupRows = loadCupRows(cupRows);
      // local preview only (never on the live site): cup.html?mockcup shows a made-up draw and results to the final
      if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname) && new URLSearchParams(location.search).has("mockcup")) state.cupRows = mockCupRows();
      state.hasResults = state.results.length > 0;
      deriveFromResults();
      state.rankHistory = buildRankHistory();
      state.cupLevels = buildCup();

      renderHero();
      renderHomeSnap();
      renderTable();
      renderSplits();
      renderGA();
      renderClubs();
      renderH2HPicker();
      renderMatrix();
      renderDerbies();
      renderCup();
      renderVictoryRoad();
      renderWeekly();
      renderMatchups();
      initPower();
      observeReveals();

      // players, transactions and weekly stats are heavier: render the rest once they land
      const legs = Math.max(state.week, (league.settings && league.settings.leg) || 1);
      const scored = (league.settings && league.settings.last_scored_leg) || Math.max(0, state.week - 1);
      const season = league.season || sportState.season;
      const [players, statsWeeks, ...txnLegs] = await Promise.all([
        loadPlayers().catch(() => ({})),
        Promise.all(Array.from({ length: $("#clubGrid") || $("#hubGroups") || $("#draftBoard") || $("#playerDb") ? scored : 0 }, (_, i) => get(`/stats/${SPORT}/regular/${season}/${i + 1}`).catch(() => ({})))),
        ...Array.from({ length: legs }, (_, i) => get(`/league/${LEAGUE_ID}/transactions/${i + 1}`).catch(() => [])),
      ]);
      state.players = players;
      renderMatchups();
      renderGazette();
      renderHomeNews();
      const { proj, season: seasonPts } = buildProjections(statsWeeks, league.scoring_settings || {});
      state.projections = proj;
      state.seasonPts = seasonPts;
      if ($("#draftBoard")) { state.playerTotals = buildPlayerTotals(statsWeeks, league.scoring_settings || {}); state.scoredWeeks = statsWeeks.length; }
      if ($("#playerDb")) { state.playerTotals = buildPlayerTotals(statsWeeks, league.scoring_settings || {}); initPlayerDb(); }
      if ($("#hubGroups")) {
        state.playerTotals = buildPlayerTotals(statsWeeks, league.scoring_settings || {});
        initHub();
        renderHub();
      }
      state.txns = txnLegs.flat().filter((t) => t && t.status === "complete").sort((a, b) => (b.status_updated || b.created) - (a.status_updated || a.created));

      renderFeed();
      renderTicker();
      renderRecords();
      renderClubs();   // again, now star men (season points) are known
      initDraft();
      initTrade();
      initOpponents();
      initPlanner();
      if ($("#derbies")) loadPhotos($$("#derbies [data-photo]").map((e) => e.dataset.photo), $("#derbies"));
      renderMarket();
      renderHomeSnap();
      observeReveals();

      const dh = location.hash.match(/^#derby-([\w-]+)$/);
      if (dh && $(`#derby-${dh[1]}`)) {
        const card = $(`#derby-${dh[1]}`);
        card.classList.add("is-in", "is-target");
        card.scrollIntoView({ block: "center" });
      }
      const m = location.hash.match(/^#club-(\d+)$/);
      if (m) openClub(+m[1], true);

      $("#updated").textContent = `Last updated ${new Date().toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`;
    } catch (err) {
      showError(err);
    }
  }
  boot();
})();
