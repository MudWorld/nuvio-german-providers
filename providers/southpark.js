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

// src/southpark/index.js
var BASE = "https://www.southpark.de";
var TOPAZ = "https://topaz.paramount.tech/topaz/api";
async function getStreams(tmdbId, mediaType, season, episode) {
  if (String(tmdbId) !== "2190" || mediaType !== "tv" || !season) return [];
  try {
    let path = "/seasons/south-park";
    if (season !== 1) {
      const m = (await getText(BASE + path)).match(new RegExp(`/seasons/south-park/[a-z0-9]+/staffel-${season}"`));
      if (!m) return [];
      path = m[0].slice(0, -1);
    }
    const mgid = (await getText(BASE + path)).match(/mgid:arc:season:southpark\.intl:[0-9a-f-]+/);
    if (!mgid) return [];
    const items = (await getJson(`${BASE}/api/context/${encodeURIComponent(mgid[0])}/episode/1/100`)).items || [];
    const ep = items.find((i) => {
      const h = i.meta.header.title;
      const m = String(h && h.text || h).match(/S(\d+)\D+(\d+)/);
      return m && Number(m[1]) === season && Number(m[2]) === episode;
    });
    if (!ep) return [];
    const streams = [];
    for (const [ns, lang] of [["de", "Deutsch"], ["en", "Englisch"]]) {
      const res = await getJson(`${TOPAZ}/mgid:arc:episode:shared.southpark.gsa.${ns}:${ep.id}/mica.json?clientPlatform=mobile`);
      const src = res.stitchedstream && res.stitchedstream.source;
      if (src) streams.push({ name: "South Park", title: `S${season}E${episode} ${ep.meta.subHeader || ""} \xB7 ${lang} \xB7 HLS`, url: src, quality: "auto" });
    }
    return streams;
  } catch (e) {
    console.error(`[South Park] ${e.message}`);
  }
  return [];
}
module.exports = provider(getStreams, { id: "southpark", lang: "both", ttl: 3600 });
