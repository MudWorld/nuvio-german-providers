// shared/http.js
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
var DEADLINE_MS = 25e3;
var REQUEST_TIMEOUT_MS = 15e3;
var GRACE_MS = 5e3;
var running = 0;
var idle = [];
var deadline = Infinity;
var later = (fn, ms) => typeof setTimeout === "function" ? setTimeout(fn, ms) : null;
var cancel = (t) => {
  if (t !== null && typeof clearTimeout === "function") clearTimeout(t);
};
function send(url, opts) {
  if (Date.now() > deadline) return Promise.reject(new Error(`deadline reached, skipped ${url}`));
  running++;
  const done = () => {
    if (--running === 0) idle.splice(0).forEach((resolve) => resolve());
  };
  const req = fetch(url, opts).then((res) => {
    done();
    return res;
  }, (err) => {
    done();
    throw err;
  });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = later(() => reject(new Error(`timeout ${url}`)), REQUEST_TIMEOUT_MS);
  });
  return Promise.race([req, timeout]).then((res) => {
    cancel(timer);
    return res;
  }, (err) => {
    cancel(timer);
    throw err;
  });
}
var SUBBED = [[/ger(man)?[\s._-]*sub|untertitel deutsch/i, "Original, dt. UT"], [/eng(lish)?[\s._-]*sub|untertitel englisch/i, "Original, engl. UT"]];
var LANGS = [[/japanisch, dt\. ut/i, "Japanisch, dt. UT"], [/japanisch, engl\. ut/i, "Japanisch, engl. UT"]].concat(SUBBED, [
  [/\bomu\b/i, "OmU"],
  [/\bov\b/i, "OV"],
  [/englisch|\ben\b/i, "Englisch"],
  [/franz|\bfr\b/i, "Franz\xF6sisch"],
  [/spanisch/i, "Spanisch"],
  [/japanisch/i, "Japanisch"],
  [/deutsch|\bde\b/i, "Deutsch"]
]);
var fileNames = {};
function decorate(s) {
  const hit = LANGS.find(([re]) => re.test(s.title || ""));
  let lang = hit ? hit[1] : "Deutsch", title = s.title;
  const sub = SUBBED.find(([re]) => re.test(fileNames[s.url] || ""));
  if (sub && !/UT|OmU/.test(lang)) {
    lang = sub[1];
    title = hit ? title.replace(hit[0], lang) : [title, lang].filter(Boolean).join(" \xB7 ");
  }
  const quality = s.quality && s.quality !== "auto" ? s.quality : /\.m3u8|\/hls|master/i.test(s.url) ? "HLS" : "MP4";
  const host = ((s.title || "").split(" \xB7 ")[0].match(/^[\w-]+\.[a-z]{2,}$/) || [])[0];
  return { lang, stream: Object.assign({}, s, { name: [s.name, lang, host].filter(Boolean).join(" \xB7 "), title, quality }) };
}
var STREAM_CACHE_ENDPOINT = "https://sync.mudworld.space/v1/links/streams";
function streamCacheKey(site, lang, mediaType, tmdbId, season, episode) {
  const type = mediaType === "movie" ? "movie" : "tv";
  const s = type === "movie" ? 0 : +season || 0;
  const e = type === "movie" ? 0 : +episode || 0;
  return `${site}:${lang}:tmdb/${type}/${tmdbId}/${s}/${e}`;
}
async function readServerStreams(key) {
  try {
    const res = await send(`${STREAM_CACHE_ENDPOINT}?k=${encodeURIComponent(key)}`, { headers: { "User-Agent": UA } });
    if (!res.ok) return [];
    const d = JSON.parse(await res.text());
    return Array.isArray(d.streams) ? d.streams : [];
  } catch (e) {
    return [];
  }
}
async function writeServerStreams(key, streams, ttl) {
  if (!streams || !streams.length) return;
  try {
    await send(STREAM_CACHE_ENDPOINT, {
      method: "POST",
      headers: { "User-Agent": UA, "Content-Type": "application/json" },
      body: JSON.stringify({ k: key, ttl, streams: streams.slice(0, 12) })
    });
  } catch (e) {
  }
}
function provider(getStreams2, cacheOpts) {
  return {
    async getStreams(tmdbId, mediaType, season, episode) {
      deadline = Date.now() + DEADLINE_MS;
      if (mediaType !== "movie") mediaType = "tv";
      const useCache = cacheOpts && cacheOpts.id && (cacheOpts.lang === "de" || cacheOpts.lang === "en" || cacheOpts.lang === "both");
      if (useCache) {
        if (cacheOpts.lang === "both") {
          const [deCached, enCached] = [
            await readServerStreams(streamCacheKey(cacheOpts.id, "de", mediaType, tmdbId, season, episode)),
            await readServerStreams(streamCacheKey(cacheOpts.id, "en", mediaType, tmdbId, season, episode))
          ];
          if (deCached.length || enCached.length) return deCached.concat(enCached);
        } else {
          const cached = await readServerStreams(streamCacheKey(cacheOpts.id, cacheOpts.lang, mediaType, tmdbId, season, episode));
          if (cached.length) return cached;
        }
      }
      let streams = [];
      try {
        streams = await getStreams2(tmdbId, mediaType, season, episode) || [];
      } catch (e) {
        console.error(e.message);
      }
      if (running) {
        let timer;
        await new Promise((resolve) => {
          idle.push(resolve);
          timer = later(resolve, Math.max(0, deadline + GRACE_MS - Date.now()));
        });
        cancel(timer);
      }
      const rank = (lang) => lang === "Deutsch" ? 0 : /dt\. UT|OmU/.test(lang) ? 1 : 2;
      const decorated = streams.map(decorate);
      const sorted = decorated.map((d, i) => [rank(d.lang), i, d.stream]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((d) => d[2]);
      if (useCache && sorted.length) {
        const ttl = cacheOpts.ttl || 3600;
        if (cacheOpts.lang === "both") {
          const deOnly = decorated.filter((d) => d.lang === "Deutsch" || /dt\. UT|OmU/.test(d.lang)).map((d) => d.stream);
          const enOnly = decorated.filter((d) => d.lang === "Englisch" || d.lang === "OV" || /engl\. UT/.test(d.lang)).map((d) => d.stream);
          if (deOnly.length) await writeServerStreams(streamCacheKey(cacheOpts.id, "de", mediaType, tmdbId, season, episode), deOnly, ttl);
          if (enOnly.length) await writeServerStreams(streamCacheKey(cacheOpts.id, "en", mediaType, tmdbId, season, episode), enOnly, ttl);
        } else if (cacheOpts.lang === "de") {
          const deOnly = decorated.filter((d) => d.lang === "Deutsch" || /dt\. UT|OmU/.test(d.lang)).map((d) => d.stream);
          if (deOnly.length) await writeServerStreams(streamCacheKey(cacheOpts.id, "de", mediaType, tmdbId, season, episode), deOnly, ttl);
        } else {
          const enOnly = decorated.filter((d) => d.lang === "Englisch" || d.lang === "OV" || /engl\. UT/.test(d.lang)).map((d) => d.stream);
          if (enOnly.length) await writeServerStreams(streamCacheKey(cacheOpts.id, "en", mediaType, tmdbId, season, episode), enOnly, ttl);
        }
      }
      return sorted;
    }
  };
}
async function request(url, opts = {}) {
  const res = await send(url, Object.assign({}, opts, { headers: Object.assign({ "User-Agent": UA }, opts.headers) }));
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res;
}
var getText = async (url, opts) => (await request(url, opts)).text();
var getJson = async (url, opts) => JSON.parse(await getText(url, opts));
var postJson = (url, body, opts = {}) => getJson(url, Object.assign({}, opts, {
  method: "POST",
  body: JSON.stringify(body),
  headers: Object.assign({ "Content-Type": "application/json" }, opts.headers)
}));

// shared/tmdb.js
async function getMeta(tmdbId, mediaType) {
  const type = mediaType === "tv" ? "tv" : "movie";
  const d = await getJson(`https://api.themoviedb.org/3/${type}/${tmdbId}?api_key=${globalThis.TMDB_API_KEY}&language=de-DE&append_to_response=external_ids,translations,alternative_titles`);
  const tr = (d.translations || {}).translations || [];
  const en = tr.find((t) => t.iso_639_1 === "en" && t.iso_3166_1 === "US") || tr.find((t) => t.iso_639_1 === "en");
  const alts = ((d.alternative_titles || {}).titles || (d.alternative_titles || {}).results || []).filter((a) => a.iso_3166_1 === "DE" || a.iso_3166_1 === "AT").map((a) => a.title);
  const title = d.title || d.name;
  const originalTitle = d.original_title || d.original_name;
  const englishTitle = en && (en.data.title || en.data.name);
  const date = d.release_date || d.first_air_date || "";
  return {
    tmdbId: String(tmdbId),
    type,
    title,
    originalTitle,
    englishTitle,
    year: date ? Number(date.slice(0, 4)) : null,
    imdbId: (d.external_ids || {}).imdb_id || d.imdb_id || null,
    titles: [title, originalTitle, englishTitle].concat(alts).filter((t, i, a) => t && a.indexOf(t) === i)
  };
}

// shared/match.js
function norm(s) {
  s = String(s || "").toLowerCase();
  if (s.normalize) s = s.normalize("NFD").replace(/[̀-ͯ]/g, "");
  return s.replace(/ß/g, "ss").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
}
function score(title, year, meta) {
  const t = norm(title);
  if (!t) return 0;
  let s = 0;
  for (const m of meta.titles.map(norm)) {
    if (t === m) s = Math.max(s, 3);
    else if (m.length > 3 && (t.includes(m) || m.includes(t))) s = Math.max(s, 1);
  }
  if (year && meta.year) {
    const d = Math.abs(Number(year) - meta.year);
    s += d === 0 ? 2 : d === 1 ? 1 : -2;
  }
  return s;
}
function pickBest(items, meta) {
  let best = null, bestScore = 2;
  for (const it of items) {
    const s = score(it.title, it.year, meta);
    if (s > bestScore) {
      best = it;
      bestScore = s;
    }
  }
  return best;
}

// src/dmax/aurora.js
var API = "https://public.aurora.enhanced.live";
function aurora({ name, mainUrl, serviceIdentifier, mediathekSlug, apiTokenRealm }) {
  const env = `filter%5Benvironment%5D=${serviceIdentifier}&v=2&include=default`;
  async function findPage(meta) {
    const parts = [].concat(...meta.titles.map((t) => t.split(/ [-–:] |: /))).map((p) => p.trim()).filter((p) => p.length > 3);
    meta = Object.assign({}, meta, { titles: meta.titles.concat(parts).filter((t, i, a) => a.indexOf(t) === i) });
    const longest = (re) => meta.titles.map((t) => t.split(re).map((x) => x.trim()).sort((a, b) => b.length - a.length)[0]);
    const queries = meta.titles.concat(longest(/[^\wäöüß -]+/i), longest(/[^\wäöüß]+/i));
    for (const q of queries.filter((q2, i, a) => q2 && a.indexOf(q2) === i)) {
      let res;
      try {
        res = await getJson(`${API}/site/search/page/?q=${encodeURIComponent(q)}&${env}&filter%5Btype%5D=showpage&page%5Bsize%5D=50`);
      } catch (e) {
        continue;
      }
      const items = (res.data || []).map((d) => ({ title: d.title, slug: d.slug }));
      const hit = pickBest(items, meta) || pickBest(items.map((i) => ({ title: i.title.split(/ [-–:] /)[0], slug: i.slug })), meta);
      if (hit) return getJson(`${API}/site/page/${hit.slug}/?${env}&parent_slug=${mediathekSlug}`);
    }
    return null;
  }
  async function getStreams2(tmdbId, mediaType, season, episode) {
    try {
      const meta = await getMeta(tmdbId, mediaType);
      const page = await findPage(meta);
      if (!page) return [];
      const blocks = page.blocks || [];
      let videoId, label;
      if (mediaType === "tv") {
        const show = blocks.find((b) => b.showId);
        const ep = show && (show.items || []).find((i) => i.id && Number(i.seasonNumber) === Number(season) && Number(i.episodeNumber) === Number(episode));
        if (ep) {
          videoId = ep.id;
          label = `S${season}E${episode} ${ep.title || ""}`.trim();
        }
      } else {
        const v = blocks.find((b) => b.videoId && norm(b.title) === norm(page.title));
        if (v) {
          videoId = v.videoId;
          label = page.title;
        }
      }
      if (!videoId) return [];
      const token = (await getJson(`${API}/token?realm=${apiTokenRealm}`)).data.attributes.token;
      const info = await postJson(`${API}/playback/v3/videoPlaybackInfo`, {
        videoId,
        deviceInfo: { adBlocker: false, drmSupported: false, hdrCapabilities: ["SDR"], hwDecodingCapabilities: [], soundCapabilities: ["STEREO"] },
        wisteriaProperties: {}
      }, { headers: { Authorization: `Bearer ${token}`, Referer: `${mainUrl}/` } });
      return info.data.attributes.streaming.filter((s) => s.type === "hls" && !(s.protection && (s.protection.drmEnabled || s.protection.clearkeyEnabled))).map((s) => ({ name, title: `${label} \xB7 Deutsch \xB7 HLS`, url: s.url, quality: "auto" }));
    } catch (e) {
      console.error(`[${name}] ${e.message}`);
    }
    return [];
  }
  return getStreams2;
}

// src/tele5/index.js
var getStreams = aurora({ name: "TELE 5", mainUrl: "https://tele5.de", serviceIdentifier: "tele5", mediathekSlug: "mediathek", apiTokenRealm: "de" });
module.exports = provider(getStreams, { id: "tele5", lang: "de", ttl: 3600 });
