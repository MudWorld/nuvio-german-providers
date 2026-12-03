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
  const quality2 = s.quality && s.quality !== "auto" ? s.quality : /\.m3u8|\/hls|master/i.test(s.url) ? "HLS" : "MP4";
  const host = ((s.title || "").split(" \xB7 ")[0].match(/^[\w-]+\.[a-z]{2,}$/) || [])[0];
  return { lang, stream: Object.assign({}, s, { name: [s.name, lang, host].filter(Boolean).join(" \xB7 "), title, quality: quality2 }) };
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
      const rank2 = (lang) => lang === "Deutsch" ? 0 : /dt\. UT|OmU/.test(lang) ? 1 : 2;
      const decorated = streams.map(decorate);
      const sorted = decorated.map((d, i) => [rank2(d.lang), i, d.stream]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((d) => d[2]);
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
var postForm = (url, form, opts = {}) => getText(url, Object.assign({}, opts, {
  method: "POST",
  body: Object.keys(form).map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(form[k])).join("&"),
  headers: Object.assign({ "Content-Type": "application/x-www-form-urlencoded" }, opts.headers)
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

// shared/dom.js
var cheerio = require("cheerio");
var load = (html) => cheerio.load(html);
var all = ($, sel, ctx) => (ctx ? $(sel, ctx) : $(sel)).toArray().map((e) => $(e));

// shared/extractors/util.js
var origin = (url) => url.match(/^https?:\/\/[^/]+/)[0];
var scripts = (html) => (html.match(/<script[^>]*>[\s\S]*?<\/script>/gi) || []).map((s) => s.replace(/^<script[^>]*>|<\/script>$/gi, ""));
var fetchPage = (url, headers = {}) => getText(url, { headers: Object.assign({ "User-Agent": UA }, headers) });
function quality(label) {
  const m = String(label || "").match(/(\d{3,4})p/i) || String(label || "").match(/^(\d{3,4})$/);
  return m ? `${m[1]}p` : "auto";
}
function unpack(text) {
  const packed = (text.match(/eval\(function\(p,a,c,k,e,[\s\S]*?\.split\('\|'\)[^)]*\)\)/) || [])[0];
  const m = packed && packed.match(/\}\s*\('([\s\S]*)',\s*(.*?),\s*(\d+),\s*'([\s\S]*?)'\.split\('\|'\)/);
  if (!m) return null;
  const payload = m[1].replace(/\\'/g, "'");
  const radix = parseInt(m[2], 10) || 36;
  const symtab = m[4].split("|");
  if (symtab.length !== Number(m[3])) return null;
  const alphabet = radix > 36 ? (radix <= 62 ? "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ" : " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~").slice(0, radix) : null;
  const unbase = (w) => alphabet ? w.split("").reverse().reduce((n, ch, i) => n + Math.pow(radix, i) * alphabet.indexOf(ch), 0) : parseInt(w, radix);
  return payload.replace(/\b\w+\b/g, (w) => symtab[unbase(w)] || w);
}
function jwplayer(script, base) {
  const fix = (u) => {
    u = u.replace(/\\\//g, "/");
    return /^https?:/.test(u) ? u : u.startsWith("//") ? "https:" + u : u.startsWith("/") ? origin(base) + u : `${origin(base)}/${u}`;
  };
  const out = [];
  const re = /"?sources"?:\s*(\[.*?\])/g;
  let m;
  while (m = re.exec(script)) {
    try {
      const json = m[1].replace(/"?(file|label|type)"?\s*:/g, '"$1":').replace(/'/g, '"');
      for (const s of JSON.parse(json)) if (s.file) out.push({ url: fix(s.file), quality: quality(s.label) });
    } catch (e) {
    }
  }
  if (!out.length) {
    const urlRe = /[:=]\s*"([^"\s]+(\.m3u8|master\.txt)[^"\s]*)/g;
    while (m = urlRe.exec(script)) out.push({ url: fix(m[1]), quality: "auto" });
  }
  return out;
}

// shared/extractors/hosters.js
var CryptoJS = require("crypto-js");
function voeDecode(encoded) {
  let s = encoded.replace(/[a-zA-Z]/g, (c) => {
    const base = c <= "Z" ? 65 : 97;
    return String.fromCharCode((c.charCodeAt(0) - base + 13) % 26 + base);
  });
  for (const p of ["@$", "^^", "~@", "%?", "*~", "!!", "#&"]) s = s.split(p).join("_");
  s = atob(s.replace(/_/g, ""));
  s = s.split("").map((c) => String.fromCharCode(c.charCodeAt(0) - 3)).reverse().join("");
  return JSON.parse(atob(s));
}
function voeData(html) {
  const blocks = html.match(/<script\b[^>]*\btype\s*=\s*["']application\/json["'][^>]*>[\s\S]*?<\/script>/gi) || [];
  for (const block of blocks) {
    let payload;
    try {
      payload = JSON.parse(block.replace(/^<script[^>]*>|<\/script>$/gi, "").trim());
    } catch (e) {
      continue;
    }
    for (const encoded of Array.isArray(payload) ? payload : [payload]) {
      if (typeof encoded !== "string") continue;
      try {
        const data = voeDecode(encoded);
        if (data && (data.source || data.direct_access_url)) return data;
      } catch (e) {
      }
    }
  }
  const a168c = (html.match(/var a168c='([^']+)'/) || [])[1];
  if (a168c) {
    try {
      const data = voeDecode(a168c);
      if (data && data.source) return data;
    } catch (e) {
    }
  }
  const hls = (html.match(/'hls': '([^']+)'/) || [])[1];
  return hls ? { source: hls } : null;
}
async function voe(url, referer) {
  let html = await fetchPage(url, { Referer: referer || url });
  let data = voeData(html);
  if (!data) {
    const redirect = html.match(/['"](\s*https?:\/\/[^'"<>\s]+\/e\/[^'"<>\s]+)['"]/) || html.match(/(?:location\.href|window\.location(?:\.href)?)\s*=\s*['"](https?:\/\/[^'"<>\s]+)['"]/);
    if (redirect && redirect[1].trim() !== url) {
      url = redirect[1].trim();
      html = await fetchPage(url, { Referer: referer || url });
      data = voeData(html);
    }
  }
  if (!data) {
    const m3u8 = (html.match(/https?:\/\/[^\s'"<>]+?\.m3u8[^\s'"<>]*/) || [])[0];
    if (m3u8) data = { source: m3u8 };
  }
  if (!data) return [];
  const headers = { Referer: origin(url) + "/", Origin: origin(url) };
  const out = [];
  if (data.source) out.push({ url: data.source, quality: "auto", headers });
  if (data.direct_access_url) out.push({ url: data.direct_access_url, quality: "auto", headers: { Referer: url } });
  const file = (html.match(/<title>Watch ([^<|]*)/) || [])[1];
  if (file) for (const s of out) fileNames[s.url] = file;
  return out;
}
async function dood(url) {
  const embed = url.replace("/d/", "/e/");
  const res = await send(embed, { headers: { "User-Agent": UA } });
  const html = await res.text();
  const host = origin(res.url || embed);
  const pass = (html.match(/\/pass_md5\/[^']*/) || [])[0];
  if (!pass) return [];
  const prefix = await getText(host + pass, { headers: { Referer: res.url || embed } });
  let token = "";
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 10; i++) token += abc[Math.floor(Math.random() * abc.length)];
  const title = (html.match(/<title>([\s\S]*?)<\/title>/) || [])[1];
  return [{ url: `${prefix}${token}?token=${pass.split("/").pop()}&expiry=${Date.now()}`, quality: quality(title), headers: { Referer: host + "/" } }];
}
function aesDecrypt(cipherBytes, key, opts) {
  return CryptoJS.AES.decrypt(CryptoJS.lib.CipherParams.create({ ciphertext: cipherBytes }), key, opts);
}
async function vidstack(url) {
  const hash = url.split("#").pop().split("/").pop();
  const enc = (await getText(`${origin(url)}/api/v1/video?id=${hash}`, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0" }
  })).trim();
  const key = CryptoJS.enc.Utf8.parse("kiemtienmua911ca");
  for (const iv of ["1234567890oiuytr", "0123456789abcdef"]) {
    try {
      const text = aesDecrypt(CryptoJS.enc.Hex.parse(enc), key, { iv: CryptoJS.enc.Utf8.parse(iv), mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7 }).toString(CryptoJS.enc.Latin1);
      const src = (text.match(/"source":"(.*?)"/) || [])[1];
      if (src) return [{ url: src.replace(/\\\//g, "/"), quality: "auto", headers: { Referer: url, Origin: origin(url) } }];
    } catch (e) {
    }
  }
  return [];
}
async function supervideo(url) {
  const html = await fetchPage(url);
  return jwplayer(unpack(html) || "", url).map((s) => Object.assign(s, { headers: { Referer: origin(url) + "/" } }));
}
async function isValidHlsPlaylist(url, headers) {
  try {
    const res = await send(url, { headers: Object.assign({ "User-Agent": UA }, headers) });
    if (!res.ok) return false;
    const text = await res.text();
    return text.trimStart().startsWith("#EXTM3U");
  } catch (e) {
    return false;
  }
}
async function vidhidepro(url, referer) {
  const embed = url.replace(/\/(d|download|file|f)\//, "/v/");
  const html = await fetchPage(embed, { Referer: referer || embed });
  const script = unpack(html) || scripts(html).find((s) => s.includes("sources:")) || "";
  const headers = { Referer: origin(embed) + "/", Origin: origin(embed) };
  const links = (script.match(/var\s+links\s*=\s*(\{[^}]+\})/) || [])[1];
  if (links) {
    try {
      const map = JSON.parse(links);
      const urls = ["hls4", "hls3", "hls2"].map((k) => map[k]).filter((u) => typeof u === "string" && u).map((u) => u.startsWith("/") ? origin(embed) + u : u);
      for (const u of urls) {
        if (await isValidHlsPlaylist(u, headers)) {
          return [{ url: u, quality: "auto", headers }];
        }
      }
    } catch (e) {
    }
  }
  return jwplayer(script, embed).map((s) => Object.assign(s, { headers }));
}
async function streamwish(url, referer) {
  const embed = url.replace(/\/[fe]\//, "/");
  const html = await fetchPage(embed, { Referer: referer || embed });
  const script = unpack(html) || scripts(html).find((s) => s.includes('jwplayer("vplayer").setup(')) || scripts(html).find((s) => s.includes("sources:")) || "";
  return jwplayer(script, embed).map((s) => Object.assign(s, { headers: { Referer: origin(embed) + "/", Origin: origin(embed) } }));
}
async function mixdrop(url) {
  const html = await fetchPage(url.replace("/f/", "/e/"));
  const link = ((unpack(html) || html).match(/wurl.*?=.*?"(.*?)";/) || [])[1];
  return link ? [{ url: link.startsWith("//") ? "https:" + link : link, quality: "auto", headers: { Referer: url, "User-Agent": UA } }] : [];
}
var b64url = (s) => CryptoJS.enc.Base64.parse(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
var AES_SBOX = new Uint8Array(256);
var AES_RCON = [1, 2, 4, 8, 16, 32, 64, 128, 27, 54];
(function initAesSbox() {
  const exp = new Uint8Array(256);
  const log = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 256; i++) {
    exp[i] = x;
    log[x] = i;
    x = (x ^ x << 1 & 255 ^ (x & 128 ? 27 : 0)) & 255;
  }
  AES_SBOX[0] = 99;
  for (let i = 1; i < 256; i++) {
    let s = exp[(255 - log[i]) % 255];
    let y = s;
    for (let r = 0; r < 4; r++) {
      s = (s << 1 | s >>> 7) & 255;
      y ^= s;
    }
    AES_SBOX[i] = (y ^ 99) & 255;
  }
})();
function aesXtime(a) {
  return (a << 1 ^ (a & 128 ? 27 : 0)) & 255;
}
function aesExpandKey(key) {
  const nk = key.length >>> 2;
  const nr = nk + 6;
  const w = new Uint8Array(16 * (nr + 1));
  w.set(key);
  for (let i = nk; i < 4 * (nr + 1); i++) {
    let t0 = w[(i - 1) * 4], t1 = w[(i - 1) * 4 + 1], t2 = w[(i - 1) * 4 + 2], t3 = w[(i - 1) * 4 + 3];
    if (i % nk === 0) {
      const tmp = t0;
      t0 = AES_SBOX[t1] ^ AES_RCON[i / nk - 1];
      t1 = AES_SBOX[t2];
      t2 = AES_SBOX[t3];
      t3 = AES_SBOX[tmp];
    } else if (nk > 6 && i % nk === 4) {
      t0 = AES_SBOX[t0];
      t1 = AES_SBOX[t1];
      t2 = AES_SBOX[t2];
      t3 = AES_SBOX[t3];
    }
    const p = (i - nk) * 4;
    w[i * 4] = w[p] ^ t0;
    w[i * 4 + 1] = w[p + 1] ^ t1;
    w[i * 4 + 2] = w[p + 2] ^ t2;
    w[i * 4 + 3] = w[p + 3] ^ t3;
  }
  return { w, nr };
}
function aesEncryptBlock(block, ks) {
  const s = new Uint8Array(block);
  const w = ks.w;
  const nr = ks.nr;
  for (let i = 0; i < 16; i++) s[i] ^= w[i];
  for (let round = 1; round <= nr; round++) {
    for (let i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]];
    let t = s[1];
    s[1] = s[5];
    s[5] = s[9];
    s[9] = s[13];
    s[13] = t;
    t = s[2];
    s[2] = s[10];
    s[10] = t;
    t = s[6];
    s[6] = s[14];
    s[14] = t;
    t = s[15];
    s[15] = s[11];
    s[11] = s[7];
    s[7] = s[3];
    s[3] = t;
    if (round !== nr) {
      for (let c = 0; c < 4; c++) {
        const i = c * 4;
        const a0 = s[i], a1 = s[i + 1], a2 = s[i + 2], a3 = s[i + 3];
        const u = a0 ^ a1 ^ a2 ^ a3;
        s[i] = a0 ^ u ^ aesXtime(a0 ^ a1);
        s[i + 1] = a1 ^ u ^ aesXtime(a1 ^ a2);
        s[i + 2] = a2 ^ u ^ aesXtime(a2 ^ a3);
        s[i + 3] = a3 ^ u ^ aesXtime(a3 ^ a0);
      }
    }
    const off = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= w[off + i];
  }
  return s;
}
function wordArrayToBytes(wa) {
  const out = new Uint8Array(wa.sigBytes);
  for (let i = 0; i < wa.sigBytes; i++) {
    out[i] = wa.words[i >>> 2] >>> 24 - i % 4 * 8 & 255;
  }
  return out;
}
function bytesToUtf8(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++];
    if (b0 < 128) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 224) === 192) {
      out += String.fromCharCode((b0 & 31) << 6 | bytes[i++] & 63);
    } else if ((b0 & 240) === 224) {
      out += String.fromCharCode((b0 & 15) << 12 | (bytes[i++] & 63) << 6 | bytes[i++] & 63);
    } else if ((b0 & 248) === 240) {
      let cp = (b0 & 7) << 18 | (bytes[i++] & 63) << 12 | (bytes[i++] & 63) << 6 | bytes[i++] & 63;
      cp -= 65536;
      out += String.fromCharCode(55296 + (cp >> 10), 56320 + (cp & 1023));
    }
  }
  return out;
}
function gcmDecrypt(key, ivText, payloadText) {
  const iv = b64url(ivText);
  const data = b64url(payloadText);
  if (iv.sigBytes !== 12 || data.sigBytes <= 16) return null;
  const keyBytes = wordArrayToBytes(key);
  const ivBytes = wordArrayToBytes(iv);
  const cipherLen = data.sigBytes - 16;
  const cipherBytes = wordArrayToBytes(data);
  const ks = aesExpandKey(keyBytes);
  const counter = new Uint8Array(16);
  counter.set(ivBytes, 0);
  const plain = new Uint8Array(cipherLen);
  let ctr = 2;
  for (let off = 0; off < cipherLen; off += 16) {
    counter[12] = ctr >>> 24 & 255;
    counter[13] = ctr >>> 16 & 255;
    counter[14] = ctr >>> 8 & 255;
    counter[15] = ctr & 255;
    const stream = aesEncryptBlock(counter, ks);
    const n = Math.min(16, cipherLen - off);
    for (let j = 0; j < n; j++) plain[off + j] = cipherBytes[off + j] ^ stream[j];
    ctr++;
  }
  return JSON.parse(bytesToUtf8(plain));
}
async function byse(url) {
  const code = (url.match(/\/[de]\/([a-zA-Z0-9]+)/) || [])[1];
  if (!code) return [];
  let playback;
  try {
    playback = (await getJson(`${origin(url)}/api/videos/${code}`, { headers: { "User-Agent": UA, Referer: url } })).playback;
  } catch (e) {
    return [];
  }
  if (!playback || !Array.isArray(playback.key_parts)) return [];
  const parts = playback.key_parts.filter(Boolean).map(b64url);
  const join = (a, b) => CryptoJS.lib.WordArray.create().concat(a).concat(b);
  const keys = [];
  const version = parseInt(playback.version, 10);
  if (version > 0 && version <= parts.length) keys.push(join(parts[version - 1], parts[parts.length - version]));
  const halves = parts.filter((p) => p.sigBytes === 16);
  if (halves.length === 2) keys.push(join(halves[0], halves[1]), join(halves[1], halves[0]));
  for (const key of keys.filter((k) => k.sigBytes === 32)) {
    for (const [ivProp, payloadProp] of [["iv", "payload"], ["iv2", "payload2"]]) {
      if (!playback[ivProp] || !playback[payloadProp]) continue;
      let data;
      try {
        data = gcmDecrypt(key, playback[ivProp], playback[payloadProp]);
      } catch (e) {
        continue;
      }
      if (!data) continue;
      const headers = { Referer: origin(url) + "/", Origin: origin(url) };
      const sources = Array.isArray(data.sources) ? data.sources.filter((s) => s && s.url) : [];
      if (sources.length) {
        return sources.sort((a, b) => (b.height || 0) - (a.height || 0)).map((s) => ({ url: s.url, quality: s.height ? `${s.height}p` : quality(s.label), headers }));
      }
      const single = data.source || data.file;
      if (single) return [{ url: single, quality: "auto", headers }];
    }
  }
  return [];
}
async function filemoon(url, referer) {
  const api = await byse(url);
  if (api.length) return api;
  const headers = { Referer: url, "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" };
  let html = await fetchPage(url, headers);
  const iframe = (html.match(/<iframe[^>]+src="([^"]+)"/) || [])[1];
  if (iframe) html = await fetchPage(iframe, Object.assign({}, headers, { "Accept-Language": "en-US,en;q=0.5" }));
  return jwplayer(unpack(html) || "", iframe || url).map((s) => Object.assign(s, { headers: { Referer: origin(iframe || url) + "/" } }));
}
async function vidoza(url) {
  const html = await fetchPage(url);
  const line = (html.match(/sourcesCode:\s*(\[[^\n]*\])/) || [])[1];
  if (!line) return [];
  try {
    return JSON.parse(line.replace(/"?(src|type|label|res)"?\s*:/g, '"$1":')).map((s) => ({ url: s.src, quality: quality(s.res || s.label), headers: { Referer: url } }));
  } catch (e) {
    const src = (html.match(/src:\s*"([^"]+)"/) || [])[1];
    return src ? [{ url: src, quality: "auto", headers: { Referer: url } }] : [];
  }
}
async function gupload(url) {
  const html = await fetchPage(url);
  const parts = (html.match(/var\s+_p\s*=\s*\[((?:\s*'[^']+'\s*,?)+)\]/) || [])[1];
  const config = (html.match(/var\s+_cfg\s*=\s*_dp\('([^']+)'\)/) || [])[1];
  if (!parts || !config || config.indexOf("~") < 0) return [];
  const key = (parts.match(/'([^']+)'/g) || []).map((p) => p.slice(1, -1)).join("");
  if (!key) return [];
  const cipher = atob(config.slice(config.indexOf("~") + 1));
  let plain = "";
  for (let i = 0; i < cipher.length; i++) plain += String.fromCharCode(cipher.charCodeAt(i) ^ key.charCodeAt(i % key.length));
  const videoUrl = JSON.parse(plain).videoUrl;
  return typeof videoUrl === "string" && videoUrl.startsWith("https") ? [{ url: videoUrl, quality: "auto", headers: { Referer: origin(url) + "/" } }] : [];
}
async function vidmoly(url) {
  const html = await fetchPage(url, { Referer: "https://vidmoly.biz" });
  const file = (scripts(html).join("\n").match(/file\s*:\s*['"]([^'"]+?\.m3u8[^'"]*)['"]/) || [])[1];
  if (file) return [{ url: file, quality: "auto", headers: { Referer: "https://vidmoly.biz/", Origin: "https://vidmoly.biz" } }];
  return jwplayer(scripts(html).find((s) => s.includes("sources:")) || "", url).map((s) => Object.assign(s, { headers: { Referer: "https://vidmoly.biz/", Origin: "https://vidmoly.biz" } }));
}
async function streamtape(url) {
  const html = await fetchPage(url);
  const line = (html.match(/botlink'\)\.innerHTML\s*=\s*([^\n;]+)/) || [])[1];
  if (!line) return [];
  const value = line.split("+").map((part) => {
    let s = (part.match(/'([^']*)'/) || [])[1] || "";
    const re = /\.substring\((\d+)\)/g;
    let m;
    while (m = re.exec(part)) s = s.substring(Number(m[1]));
    return s;
  }).join("");
  return value ? [{ url: `https:${value}&stream=1`, quality: "auto", headers: { Referer: url } }] : [];
}
async function lulustream(url, referer) {
  const html = await postForm(`${origin(url)}/dl`, { op: "embed", file_code: url.split("/").pop(), auto: "1", referer: referer || "" });
  const script = scripts(html).find((s) => s.includes("vplayer")) || "";
  return jwplayer(script, url).map((s) => Object.assign(s, { headers: { Referer: origin(url) + "/" } }));
}
async function sniff(url, referer) {
  const html = await fetchPage(url, { Referer: referer || url });
  if (html.includes("/pass_md5/")) return dood(url);
  if (/byse|filemoon|\/api\/videos\//i.test(html)) {
    const api = await byse(url);
    if (api.length) return api;
  }
  if (html.includes("var _cfg") && html.includes("_dp(")) return gupload(url);
  if (html.includes('"/api/stream"') && html.includes("filecode")) {
    const d = await getJson(origin(url) + "/api/stream", { method: "POST", body: JSON.stringify({ filecode: url.split("/").filter(Boolean).pop(), device: "web" }), headers: { "Content-Type": "application/json", Referer: url } });
    return d.streaming_url ? [{ url: d.streaming_url, quality: "auto", headers: { Referer: origin(url) + "/" } }] : [];
  }
  const blob = (html.match(/id="token-blob"[^>]*>([^<]*)</) || [])[1];
  if (blob) {
    const d = await postJson(`${origin(url)}/api/videos/${url.split("?")[0].split("/").pop()}/resolve`, { blob: blob.trim() }, { headers: { Referer: url } });
    return d.signedVideoUrl ? [{ url: d.signedVideoUrl, quality: "auto", headers: { Referer: origin(url) + "/", Origin: origin(url) } }] : [];
  }
  const hex = (html.match(/_0x1 = '([0-9a-f|]+)'/) || [])[1];
  if (hex) {
    const s = hex.split("|").join("").replace(/../g, (b) => String.fromCharCode(parseInt(b, 16)));
    return [{ url: s.split("").reverse().join(""), quality: "auto", headers: { Referer: origin(url) + "/" } }];
  }
  if (html.includes("application/json") && /window\.location\.href|voe/i.test(html)) return voe(url, referer);
  if (/window\.location\.href = 'https?:\/\/[^']+\/e\/\w+'/.test(html)) return voe(url, referer);
  if (html.includes("sourcesCode:")) return vidoza(url);
  if (html.includes("botlink').innerHTML")) return streamtape(url);
  let found = jwplayer(unpack(html) || "", url);
  if (!found.length) found = jwplayer(scripts(html).find((s) => s.includes("sources:")) || "", url);
  return found.map((s) => Object.assign(s, { headers: { Referer: origin(url) + "/", Origin: origin(url), "User-Agent": UA } }));
}

// shared/extractors/index.js
var HOSTS = [
  [voe, ["voe.sx", "goofy-banana.com", "urochsunloath.com", "donaldlineelse.com", "charlestoughrace.com", "tubelessceliolymph.com", "simpulumlamerop.com", "nathanfromsubject.com", "yip.su", "metagnathtuggers.com"]],
  [vidstack, ["moflix.upns.xyz", "moflix.rpmplay.xyz"]],
  [supervideo, ["supervideo", "dropload", "abstream.to", "dr0pstream.com"]],
  [vidhidepro, ["vidhide", "filelions", "ryderjet.com", "moflix-stream.click", "smoothpre.com", "dhtpre.com", "peytonepre.com"]],
  [streamwish, ["streamwish", "luluvdo.com", "streamruby.com", "savefiles.com", "wishembed", "swdyu.com", "strwish"]],
  [lulustream, ["lulustream.com", "luluvdoo.com"]],
  [mixdrop, ["mixdrop", "mixdrp", "mxdrop", "mdy48tn97.com"]],
  [filemoon, ["filemoon", "byse", "bysezejataos.com"]],
  [gupload, ["gupload.xyz"]],
  [vidmoly, ["vidmoly"]],
  [vidoza, ["vidoza.net", "videzz.net"]],
  [streamtape, ["streamtape", "watchadsontape.com", "shavetape.cash"]]
];
var BLOCKED = [
  "dood",
  "d000d.com",
  "vide0.net",
  "dsvplay.com",
  "dooodster.com",
  "doods.pro",
  "playmogo.com",
  "d0000d.com",
  "ds2play.com",
  "doodstream.com",
  "do7go.com",
  "supervideo",
  "mixdrop",
  "mixdrp",
  "mxdrop",
  "m1xdrop.net",
  "miixdrop.net",
  "mdy48tn97.com",
  "md3b0j6hj.com"
];
var hostOf = (url) => (url.match(/^https?:\/\/(?:www\.)?([^/:?#]+)/i) || [])[1] || "";
var listed = (host, names) => names.some((n) => host === n || !n.includes(".") && host.includes(n));
function decoderFor(url) {
  const hit = HOSTS.find(([, names]) => listed(hostOf(url), names));
  return hit ? hit[0] : sniff;
}
async function resolveEmbed(url, referer) {
  if (!url) return [];
  if (url.startsWith("//")) url = "https:" + url;
  if (listed(hostOf(url), BLOCKED)) return [];
  try {
    const host = url.split("/")[2].replace(/^www\./, "");
    return (await decoderFor(url)(url, referer)).filter((s) => s.url).map((s) => Object.assign(s, { host }));
  } catch (e) {
    console.error(`[extractor] ${url}: ${e.message}`);
    return [];
  }
}

// shared/linkstore.js
var STORE = "https://sync.mudworld.space/v1/links";
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function storedLinks(key) {
  try {
    const d = await getJson(`${STORE}?k=${encodeURIComponent(key)}`);
    return Array.isArray(d.links) ? d.links : [];
  } catch (e) {
    return [];
  }
}
async function saveLinks(key, links) {
  if (!links.length) return;
  try {
    await postJson(STORE, { k: key, links });
  } catch (e) {
  }
}
async function dropLink(key, embed) {
  try {
    await postJson(`${STORE}/bad`, { k: key, embed });
  } catch (e) {
  }
}
var tmdbKey = (site, tmdbId, season, episode, part) => `${site}:tmdb/${tmdbId}/${season || 0}/${episode || 0}/p${part}`;
var LINK_LIMIT = typeof process !== "undefined" && process.env && process.env.WP_PREFETCH ? 8 : 2;
var RANK = ["voe", "filemoon", "vidmoly", "vidoza", "streamtape"];
var rank = (l) => (/^deutsch$/i.test(l.lang || "") ? 0 : /dt\.|deutsch/i.test(l.lang || "") ? 10 : 20) + (RANK.indexOf(String(l.provider || "").toLowerCase()) + 1 || RANK.length + 1);
var FAST_PATH = true;
async function fromTmdbStore(site, label, tmdbId, season, episode, resolveEmbed2, referer) {
  if (!FAST_PATH) return [];
  const used = [];
  for (const p of [1, 2, 3]) {
    const links = await storedLinks(tmdbKey(site, tmdbId, season, episode, p));
    if (!links.length) break;
    used.push(links);
  }
  if (!used.length) return [];
  const out = [];
  for (const [i, links] of used.entries()) {
    const name = used.length > 1 ? `${label} \xB7 Teil ${i + 1}/${used.length}` : label;
    let found = 0;
    for (const l of links.slice().sort((x, y) => rank(x) - rank(y))) {
      if (found >= 2) break;
      const streams = await resolveEmbed2(l.embed, referer);
      if (!streams.length) {
        await dropLink(tmdbKey(site, tmdbId, season, episode, i + 1), l.embed);
        continue;
      }
      found++;
      out.push(...streams.map((st) => ({ name, title: `${st.host} \xB7 ${l.lang}`, url: st.url, quality: st.quality, headers: st.headers })));
    }
    if (!found) return [];
  }
  return out;
}
async function saveTmdbLinks(site, tmdbId, season, episode, partLinks) {
  if (!partLinks.length || partLinks.some((l) => !l.length)) return;
  for (const [i, links] of partLinks.entries()) {
    await saveLinks(tmdbKey(site, tmdbId, season, episode, i + 1), links);
  }
}
async function askHelper(keys, pages, maxMs = 2e4) {
  try {
    for (const [i, k] of keys.entries()) {
      await postJson(`${STORE}/wanted`, { k, page: pages[i] });
    }
  } catch (e) {
    return {};
  }
  const found = {};
  const until = Date.now() + maxMs;
  while (Date.now() < until && Object.keys(found).length < keys.length) {
    await sleep(2e3);
    for (const k of keys) {
      if (found[k]) continue;
      const links = await storedLinks(k);
      if (links.length) found[k] = links;
    }
  }
  return found;
}

// src/serienstream/common.js
async function followRedirect(url, referer) {
  const res = await send(url, { headers: { "User-Agent": UA, Referer: referer } });
  return res.url && res.url !== url ? res.url : null;
}
async function pickSeries(items, meta, base) {
  const hits = items.filter((i) => score(i.title, null, meta) >= 3);
  if (hits.length > 1 && meta.imdbId) {
    for (const h of hits) if ((await getText(base + h.link)).includes(meta.imdbId)) return h;
  }
  return hits[0] || null;
}
var numberIn = (re, text) => {
  const m = re.exec(text);
  return m ? +m[1] : null;
};
var ANIWORLD_ROWS = (html) => [
  ...html.matchAll(/class="episode-row[^"]*"[^>]*staffel-\d+\/episode-(\d+)'[\s\S]*?<\/tr>/g),
  ...html.matchAll(/data-episode-season-id="(\d+)"[\s\S]*?<\/tr>/g)
].map((m) => ({
  ep: +m[1],
  num: numberIn(/\[(?:JP )?Episode (\d+)\]/, m[0]),
  de: numberIn(/\[DE (?:Episode )?(\d+)\]/, m[0])
}));
async function seasonRows(base, link, s, cache, parse) {
  if (cache.has(s)) return cache.get(s);
  const html = await getText(`${base}${link}/staffel-${s}`).catch(() => "");
  const rows = parse(html);
  const seasons = [...html.matchAll(new RegExp(`${link}/staffel-(\\d+)"`, "g"))].map((x) => +x[1]);
  const numbered = rows.filter((r) => r.num != null);
  const page = {
    rows,
    last: seasons.length ? Math.max(...seasons) : s,
    first: numbered.length ? numbered[0].num : null,
    end: numbered.length ? numbered[numbered.length - 1].num : null,
    usable: rows.length > 0 && numbered.length * 2 >= rows.length
  };
  cache.set(s, page);
  return page;
}
async function rowsNumbered(base, link, season, target, cache, parse) {
  const start = await seasonRows(base, link, season, cache, parse);
  if (!start.usable || start.first == null) return null;
  const hits = (page, s) => {
    const rows = page.rows.filter((r) => r.num === target);
    return rows.length ? { season: s, rows } : null;
  };
  if (target <= start.end) return hits(start, season);
  let lo = season + 1, hi = start.last;
  while (lo <= hi) {
    const mid = lo + hi >> 1;
    const page = await seasonRows(base, link, mid, cache, parse);
    if (!page.usable || page.first == null || page.first <= start.end) return null;
    if (target < page.first) hi = mid - 1;
    else if (target > page.end) lo = mid + 1;
    else return hits(page, mid);
  }
  return null;
}
async function originalNumberRows(base, link, season, episode) {
  if (!(season >= 1) || !(episode >= 1)) return null;
  const cache = /* @__PURE__ */ new Map();
  const start = await seasonRows(base, link, season, cache, ANIWORLD_ROWS);
  if (!start.usable || start.first == null) return null;
  const found = await rowsNumbered(base, link, season, start.first + episode - 1, cache, ANIWORLD_ROWS);
  return found && found.rows.map((r) => ({ path: `${link}/staffel-${found.season}/episode-${r.ep}`, de: r.de }));
}
async function originalNumberPath(base, link, season, episode) {
  const rows = await originalNumberRows(base, link, season, episode);
  return rows && rows.map((r) => r.path);
}
async function splitSeasonPath(base, link, season, episode) {
  for (let s = season; ; s++) {
    const html = await getText(`${base}${link}/staffel-${s}`).catch(() => "");
    const count = new Set(html.match(new RegExp(`${link}/staffel-${s}/episode-\\d+`, "g"))).size;
    if (!count || s === season && episode <= count) return null;
    if (episode <= count) return `${link}/staffel-${s}/episode-${episode}`;
    episode -= count;
  }
}
async function bySlug(base, prefix, meta) {
  if (!meta.imdbId) return null;
  for (const t of meta.titles) {
    const link = prefix + t.toLowerCase().replace(/['’]/g, "").replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const html = await getText(base + link).catch(() => "");
    if (html.includes(meta.imdbId)) return { link, title: t };
  }
  return null;
}

// src/aniworld/index.js
var BASE = "https://aniworld.to";
var SERIES_LINK = /^\/anime\/(?:stream\/)?[^/]+$/;
var LANG = { 1: "Deutsch", 2: "Japanisch, engl. UT", 3: "Japanisch, dt. UT" };
var ORDER = { 1: 0, 3: 1, 2: 2 };
var langOf = (l) => {
  const label = String(l.label || "");
  if (/synchron/i.test(label)) return { text: "Deutsch", rank: 0 };
  if (/untertitel/i.test(label)) return /deutsch/i.test(label) ? { text: "Japanisch, dt. UT", rank: 1 } : { text: "Japanisch, engl. UT", rank: 2 };
  return { text: LANG[l.lang] || "", rank: ORDER[l.lang] || 0 };
};
var HOSTER_ORDER = ["voe", "filemoon", "vidmoly", "vidoza", "streamtape"];
var hosterRank = (l) => {
  const i = HOSTER_ORDER.indexOf(String(l.provider || "").toLowerCase());
  return i < 0 ? HOSTER_ORDER.length : i;
};
var SKIP_HOSTER = /dood/i;
var storeRank = (l) => (/^deutsch$/i.test(l.lang || "") ? 0 : /dt\./i.test(l.lang || "") ? 10 : 20) + hosterRank(l);
var clean = (s) => String(s || "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&#0?39;/g, "'").replace(/&quot;/g, '"').trim();
async function search(q) {
  const html = await getText(`${BASE}/suche?term=${encodeURIComponent(q)}`);
  const out = [];
  for (const m of html.matchAll(/<a href="(\/anime\/[^"/]+)" class="d-block show-cover"[\s\S]*?<h6 class="show-title[^"]*" title="([^"]*)"/g)) {
    if (!out.some((i) => i.link === m[1])) out.push({ link: m[1], title: clean(m[2]) });
  }
  return out;
}
async function findMovie(meta) {
  const queries = [].concat(...meta.titles.map((t) => [t, t.split(/\s[-–:]\s|:\s/).pop()])).filter((q, i, a) => q.length > 3 && a.indexOf(q) === i);
  for (const q of queries) {
    const items = await search(q);
    const series = await pickSeries(items.filter((i) => SERIES_LINK.test(i.link)), meta, BASE);
    if (series) return series.link + "/staffel-1/episode-1";
    const film = items.find((i) => /\/staffel-0\/episode-\d+$/.test(i.link) && norm(i.title.split("]:")[0]).includes(norm(q)));
    if (film) return film.link;
  }
  return null;
}
async function episodePage(path) {
  const epUrl = BASE + path;
  const html = await getText(epUrl);
  const $ = load(html);
  const links = [];
  for (const m of html.matchAll(/<button[^>]*\bdata-play-url="[^"]*"[^>]*>/g)) {
    const attr = (n) => ((m[0].match(new RegExp(`\\b${n}="([^"]*)"`)) || [])[1] || "").replace(/&amp;/g, "&");
    const url = attr("data-play-url");
    if (url && !links.some((l) => l.url === url)) {
      links.push({ url, lang: attr("data-language-id"), label: attr("data-language-label"), provider: attr("data-provider-name") });
    }
  }
  if (!links.length) {
    for (const li of all($, ".hosterSiteVideo ul li")) {
      if (li.attr("data-link-target")) links.push({ url: li.attr("data-link-target"), lang: li.attr("data-lang-key") });
    }
  }
  links.sort((x, y) => langOf(x).rank - langOf(y).rank || hosterRank(x) - hosterRank(y));
  return { epUrl, $, links };
}
var PREFETCH = LINK_LIMIT > 2;
async function getStreams(tmdbId, mediaType, season, episode) {
  try {
    if (!PREFETCH) {
      const fast = await fromTmdbStore("aniworld", "Aniworld", tmdbId, season, episode, resolveEmbed, BASE + "/");
      if (fast.length) return fast;
    }
    const meta = await getMeta(tmdbId, mediaType);
    let path = null, series = null, parts = null;
    if (mediaType === "movie") path = await findMovie(meta);
    else if (season != null && episode != null) {
      const queries = [].concat(...meta.titles.map((t) => [t, t.split(/\s[-–:]\s|:\s/)[0]])).filter((q, i, a) => q.length > 3 && a.indexOf(q) === i);
      for (const q of queries) {
        series = await pickSeries((await search(q)).filter((i) => SERIES_LINK.test(i.link)), meta, BASE);
        if (series) break;
      }
      series = series || await bySlug(BASE, "/anime/", meta);
      parts = series ? await originalNumberPath(BASE, series.link, season, episode).catch(() => null) : null;
      if (parts) path = parts[0], series = null;
      else if (series) path = `${series.link}/staffel-${season}/episode-${episode}`;
    }
    if (!path) return [];
    let page = await episodePage(path);
    if (!page.links.length && series) {
      const split = await splitSeasonPath(BASE, series.link, season, episode);
      if (split) page = await episodePage(split);
    }
    const pages = [page];
    if (parts && parts.length > 1) pages.push(...await Promise.all(parts.slice(1).map((p) => episodePage(p).catch(() => null))));
    const out = [];
    const valid = pages.filter(Boolean);
    const nameOf = (i) => valid.length > 1 ? `Aniworld \xB7 Teil ${i + 1}/${valid.length}` : "Aniworld";
    const worked = valid.map(() => []);
    const fromStore = async (i, key, links) => {
      let found = 0;
      const sorted = links.slice().sort((x, y) => storeRank(x) - storeRank(y));
      for (const l of sorted) {
        if (found >= LINK_LIMIT) break;
        const streams = await resolveEmbed(l.embed, valid[i].epUrl);
        if (!streams.length) {
          await dropLink(key, l.embed);
          continue;
        }
        found++;
        worked[i].push({ provider: l.provider, lang: l.lang, embed: l.embed });
        out.push(...streams.map((st) => ({
          name: nameOf(i),
          title: `${st.host} \xB7 ${l.lang}`,
          url: st.url,
          quality: st.quality,
          headers: st.headers
        })));
      }
      return found;
    };
    let gated = false;
    const missing = [];
    for (let i = 0; i < valid.length; i++) {
      const pg = valid[i];
      const key = "aniworld:" + pg.epUrl.slice(BASE.length);
      if (!PREFETCH && await fromStore(i, key, await storedLinks(key))) continue;
      if (gated) {
        missing.push(i);
        continue;
      }
      const usable = pg.links.filter((l) => !SKIP_HOSTER.test(l.provider || ""));
      const bestRank = usable.length ? Math.min(...usable.map((l) => langOf(l).rank)) : 0;
      const fresh = [];
      for (const l of usable.filter((x) => langOf(x).rank === bestRank)) {
        if (fresh.length >= LINK_LIMIT) break;
        const embed = await followRedirect(BASE + l.url, pg.epUrl).catch(() => null);
        if (!embed || /aniworld\.to/i.test(embed)) {
          gated = true;
          console.error("[Aniworld] hoster links need a captcha right now, asking the captcha helper");
          break;
        }
        const lang = langOf(l).text || pg.$(`.changeLanguageBox img[data-lang-key="${l.lang}"]`).attr("title") || "";
        const streams = (await resolveEmbed(embed, pg.epUrl)).map((st) => ({
          name: nameOf(i),
          title: `${st.host} \xB7 ${lang}`,
          url: st.url,
          quality: st.quality,
          headers: st.headers
        }));
        if (!streams.length) continue;
        fresh.push({ provider: l.provider || streams[0].title.split(" \xB7 ")[0], lang, embed });
        out.push(...streams);
      }
      worked[i].push(...fresh);
      await saveLinks(key, fresh);
      if (!fresh.length && gated) missing.push(i);
    }
    if (missing.length) {
      const keys = missing.map((i) => "aniworld:" + valid[i].epUrl.slice(BASE.length));
      const answered = await askHelper(keys, missing.map((i) => valid[i].epUrl), 14e3);
      for (const [j, i] of missing.entries()) if (answered[keys[j]]) await fromStore(i, keys[j], answered[keys[j]]);
    }
    await saveTmdbLinks("aniworld", tmdbId, mediaType === "movie" ? 0 : season, mediaType === "movie" ? 0 : episode, worked);
    return out;
  } catch (e) {
    console.error(`[Aniworld] ${e.message}`);
  }
  return [];
}
module.exports = provider(getStreams);
