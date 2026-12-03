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
  let lang = hit ? hit[1] : "Deutsch", title2 = s.title;
  const sub = SUBBED.find(([re]) => re.test(fileNames[s.url] || ""));
  if (sub && !/UT|OmU/.test(lang)) {
    lang = sub[1];
    title2 = hit ? title2.replace(hit[0], lang) : [title2, lang].filter(Boolean).join(" \xB7 ");
  }
  const quality = s.quality && s.quality !== "auto" ? s.quality : /\.m3u8|\/hls|master/i.test(s.url) ? "HLS" : "MP4";
  const host = ((s.title || "").split(" \xB7 ")[0].match(/^[\w-]+\.[a-z]{2,}$/) || [])[0];
  return { lang, stream: Object.assign({}, s, { name: [s.name, lang, host].filter(Boolean).join(" \xB7 "), title: title2, quality }) };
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
  const title2 = d.title || d.name;
  const originalTitle = d.original_title || d.original_name;
  const englishTitle = en && (en.data.title || en.data.name);
  const date = d.release_date || d.first_air_date || "";
  return {
    tmdbId: String(tmdbId),
    type,
    title: title2,
    originalTitle,
    englishTitle,
    year: date ? Number(date.slice(0, 4)) : null,
    imdbId: (d.external_ids || {}).imdb_id || d.imdb_id || null,
    titles: [title2, originalTitle, englishTitle].concat(alts).filter((t, i, a) => t && a.indexOf(t) === i)
  };
}

// shared/match.js
function norm(s) {
  s = String(s || "").toLowerCase();
  if (s.normalize) s = s.normalize("NFD").replace(/[̀-ͯ]/g, "");
  return s.replace(/ß/g, "ss").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
}
function score(title2, year, meta) {
  const t = norm(title2);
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

// src/ard/index.js
var API = "https://api.ardmediathek.de";
var ACCESSIBLE = /Audiodeskription|Gebärdensprache|Klare Sprache/i;
var LANGS2 = { deu: "Deutsch", eng: "Englisch", fra: "Franz\xF6sisch", ov: "OV" };
var title = (t) => (t.shortTitle || t.longTitle || t.title || "").trim();
var targetId = (t) => ((t.links || {}).target || {}).id || t.id;
var search = (kind, q) => getJson(`${API}/search-system/search/${kind}/ard?query=${encodeURIComponent(q)}&pageSize=30&platform=MEDIA_THEK&sortingCriteria=SCORE_DESC`).then((r) => r.teasers || []);
async function findShow(meta, types) {
  for (const q of meta.titles) {
    const shows = (await search("shows", q)).filter((t) => types.test(t.coreAssetType || ""));
    const hit = pickBest(shows.map((t) => ({ title: title(t), id: targetId(t) })), meta);
    if (hit) return hit;
  }
  return null;
}
async function groupingTeasers(showId, compilation) {
  const page = await getJson(`${API}/page-gateway/pages/ard/grouping/${showId}?seasoned=true&embedded=true`);
  let widgets = (page.widgets || []).filter((w) => w.compilationType === compilation);
  if (!widgets.length) widgets = (page.widgets || []).filter((w) => /^itemsOf/.test(w.compilationType || ""));
  const out = [];
  for (const w of widgets) {
    let teasers = w.teasers || [];
    const self = ((w.links || {}).self || {}).href;
    if (self && w.pagination && teasers.length < w.pagination.totalElements) {
      teasers = [];
      for (let p = 0; teasers.length < Math.min(w.pagination.totalElements, 1e3); p++) {
        const next = (await getJson(self.replace(/pageNumber=\d+/, `pageNumber=${p}`).replace(/pageSize=\d+/, "pageSize=200"))).teasers || [];
        if (!next.length) break;
        teasers = teasers.concat(next);
      }
    }
    for (const t of teasers) {
      if ((t.coreAssetType === "EPISODE" || /Originalversion|\(OV\)/.test(title(t))) && !ACCESSIBLE.test(title(t))) out.push(t);
    }
  }
  return out;
}
async function tmdbEpisodeName(tmdbId, season, episode) {
  try {
    return (await getJson(`https://api.themoviedb.org/3/tv/${tmdbId}/season/${season}/episode/${episode}?api_key=${globalThis.TMDB_API_KEY}&language=de-DE`)).name;
  } catch (e) {
    return null;
  }
}
async function findEpisodes(meta, season, episode) {
  const show = await findShow(meta, /SERIES$/);
  if (!show) return [];
  const teasers = await groupingTeasers(show.id, "itemsOfSeason");
  const tag = new RegExp(`\\(S0*${season}/E0*${episode}\\)`);
  let hits = teasers.filter((t) => tag.test(title(t)));
  if (!hits.length) {
    const name = norm(await tmdbEpisodeName(meta.tmdbId, season, episode));
    if (name.length > 3) hits = teasers.filter((t) => norm(title(t)).split(norm(show.title))[0].trim() === name || norm(title(t)) === name);
  }
  return hits;
}
async function findMovie(meta) {
  const show = await findShow(meta, /^SINGLE$/);
  if (show) return groupingTeasers(show.id, "itemsOfShow");
  for (const q of meta.titles) {
    const vods = (await search("vods", q)).filter((t) => t.coreAssetType === "EPISODE" && t.duration >= 3e3 && !ACCESSIBLE.test(title(t)));
    const hit = pickBest(vods.map((t) => ({ title: title(t), t })), meta);
    if (hit) return [hit.t];
  }
  return [];
}
async function streamsOf(teaser) {
  const item = await getJson(`${API}/page-gateway/pages/ard/item/${targetId(teaser)}?embedded=true&mcV6=true`);
  const player = (item.widgets || []).find((w) => /^player/.test(w.type || ""));
  const embedded = player && player.mediaCollection && player.mediaCollection.embedded;
  if (!embedded) return [];
  let media = [].concat.apply([], (embedded.streams || []).map((s) => s.media || []));
  const standard = media.filter((m) => !(m.audios || []).some((a) => a.kind === "audio-description" || a.kind === "speech-optimized"));
  if (standard.length) media = standard;
  return media.filter((m) => m.url).map((m) => {
    const hls = /mpegurl/i.test(m.mimeType || "") || /\.m3u8/.test(m.url);
    const lang = ((m.audios || [])[0] || {}).languageCode;
    return {
      name: "ARD",
      title: [title(teaser), LANGS2[lang] || lang, m.forcedLabel, hls ? "HLS" : "MP4"].filter(Boolean).join(" \xB7 "),
      url: m.url.startsWith("//") ? "https:" + m.url : m.url,
      quality: hls ? "auto" : m.maxVResolutionPx ? `${m.maxVResolutionPx}p` : "auto",
      res: hls ? 1e5 : m.maxVResolutionPx || 0
    };
  });
}
async function getStreams(tmdbId, mediaType, season, episode) {
  try {
    const meta = await getMeta(tmdbId, mediaType);
    const teasers = mediaType === "tv" ? await findEpisodes(meta, season || 1, episode || 1) : await findMovie(meta);
    const seen = {};
    const streams = [].concat.apply([], await Promise.all(teasers.map(streamsOf))).filter((s) => !seen[s.url] && (seen[s.url] = true)).sort((a, b) => b.res - a.res);
    return streams.map((s) => ({ name: s.name, title: s.title, url: s.url, quality: s.quality }));
  } catch (e) {
    console.error(`[ARD] ${e.message}`);
  }
  return [];
}
module.exports = provider(getStreams, { id: "ard", lang: "de", ttl: 21600 });
