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

// src/netzkino/index.js
var API = "https://api.netzkino.de.simplecache.net/capi-2.0a";
async function getStreams(tmdbId, mediaType) {
  if (mediaType !== "movie") return [];
  try {
    const meta = await getMeta(tmdbId, mediaType);
    const words = meta.titles.map((t) => t.split(/[^\wäöüß]+/i).sort((a, b) => b.length - a.length)[0]);
    for (const q of meta.titles.concat(words).filter((q2, i, a) => q2 && a.indexOf(q2) === i)) {
      const posts = (await getJson(`${API}/search?q=${encodeURIComponent(q)}&d=www`)).posts || [];
      const items = posts.map((p) => {
        const f = p.custom_fields || {};
        return { title: p.title, year: (f.Jahr || [])[0], imdb: ((f["IMDb-Link"] || [])[0] || "").split("/").pop(), streams: f.Streaming || [] };
      });
      const hit = meta.imdbId && items.find((i) => i.imdb === meta.imdbId) || pickBest(items, meta);
      if (hit) {
        return hit.streams.map((slug) => ({
          name: "Netzkino",
          title: `${hit.title} \xB7 MP4`,
          url: `https://pmd.netzkino-seite.netzkino.de/${slug}.mp4`,
          quality: "720p",
          headers: { Referer: "https://www.netzkino.de/" }
        }));
      }
    }
  } catch (e) {
    console.error(`[Netzkino] ${e.message}`);
  }
  return [];
}
module.exports = provider(getStreams, { id: "netzkino", lang: "de", ttl: 21600 });
