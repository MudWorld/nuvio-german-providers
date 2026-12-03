const BASE_URL = "https://vidly.pro";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36";
const HEADERS = {
    "User-Agent": USER_AGENT,
    "Referer": `${BASE_URL}/`,
};

async function fetchText(url) {
    try {
        const response = await fetch(url, { method: "GET", headers: HEADERS });
        return response && response.ok ? await response.text() : null;
    } catch (error) {
        return null;
    }
}

function buildPageUrl(tmdbId, mediaType, season, episode) {
    const id = String(tmdbId || "").trim();
    if (!/^\d+$/.test(id)) return null;
    if (mediaType === "tv") {
        if (!(season > 0 && episode > 0)) return null;
        return `${BASE_URL}/embed/tv/${id}/${season}/${episode}`;
    }
    return `${BASE_URL}/embed/movie/${id}`;
}

function vidlyStreams(html) {
    if (!html || !html.trim()) return [];
    const text = html.replace(/\\\//g, "/")
        .replace(/\\u0026/g, "&")
        .replace(/\\u003d/g, "=")
        .replace(/\\u003f/g, "?");
    const matches = text.match(/https?:\/\/[^"'\s<>\\]+\.m3u8[^"'\s<>\\]*/gi) || [];
    return [...new Set(matches.map((value) => value.trim()).filter((url) => url.startsWith("http")))];
}

function resolveUrl(base, ref) {
    if (/^https?:\/\//i.test(ref)) return ref;
    const origin = (base.match(/^(https?:\/\/[^/]+)/i) || [])[1] || "";
    if (ref.startsWith("/")) return origin + ref;
    const clean = base.split("?")[0].split("#")[0];
    return clean.substring(0, clean.lastIndexOf("/") + 1) + ref;
}

function attr(line, name) {
    const match = line.match(new RegExp(`(?:^|[,:])${name}=("[^"]*"|[^,]*)`, "i"));
    return match ? match[1].replace(/^"|"$/g, "") : "";
}

function parseMaster(text, baseUrl) {
    if (!text || !text.includes("#EXTM3U")) return null;
    let height = 0;
    const audio = [];
    const subtitles = [];
    for (const line of text.split(/\r?\n/)) {
        if (line.startsWith("#EXT-X-STREAM-INF")) {
            const res = attr(line, "RESOLUTION").match(/^\d+x(\d+)$/i);
            if (res && Number(res[1]) > height) height = Number(res[1]);
        } else if (line.startsWith("#EXT-X-MEDIA")) {
            const type = attr(line, "TYPE").toUpperCase();
            const name = attr(line, "NAME");
            const language = attr(line, "LANGUAGE");
            const uri = attr(line, "URI");
            const label = (name || language).replace(/^\s*\[\d+\]\s*/, "");
            if (type === "AUDIO" && (label || language)) {
                const entry = `${language} ${label}`.trim();
                if (entry && !audio.includes(entry)) audio.push(entry);
            }
            if (type === "SUBTITLES" && uri) {
                subtitles.push({
                    url: resolveUrl(baseUrl, uri),
                    language: label || "Unknown",
                    name: label || "Unknown",
                });
            }
        }
    }
    const hasEnglish = audio.length === 0 || audio.some((a) => /\b(en|eng|english)\b/i.test(a));
    const hasGerman = audio.some((a) => /\b(de|deu|ger|german|deutsch)\b/i.test(a));
    return { height, audio, hasEnglish, hasGerman, subtitles };
}

function buildStream(url, master) {
    const height = master ? master.height : 0;
    const quality = height ? `${height}p` : "Auto";
    const langLabel = master && master.hasGerman ? "English / Deutsch" : "English";
    const stream = {
        name: `Vidly · ${langLabel} (${quality})`,
        title: `Vidly · ${langLabel} · HLS ${quality}`,
        url,
        quality,
        language: "en",
        type: "hls",
        headers: { "User-Agent": USER_AGENT, "Referer": `${BASE_URL}/` },
        height,
    };
    if (master && master.subtitles.length) {
        stream.subtitles = master.subtitles;
    }
    return stream;
}

async function getStreams(tmdbId, mediaType, season, episode) {
    try {
        const page = buildPageUrl(tmdbId, mediaType, season, episode);
        if (!page) return [];

        const html = await fetchText(page);
        const urls = vidlyStreams(html).slice(0, 4);

        const streams = await Promise.all(urls.map(async (url) => {
            const master = parseMaster(await fetchText(url), url);
            if (!master) return null;
            if (!master.hasEnglish) return null;
            if (master.height >= 1 && master.height < 480) return null;
            return buildStream(url, master);
        }));

        return streams
            .filter(Boolean)
            .sort((left, right) => right.height - left.height)
            .map(({ height, ...stream }) => stream);
    } catch (error) {
        return [];
    }
}

module.exports = { getStreams };
/* WatchParty shared server stream cache (strictly :en:, movies + series) */
(function __wpAttachEnCache() {
    var __orig = (typeof module !== 'undefined' && module.exports && module.exports.getStreams) || (typeof getStreams === 'function' ? getStreams : null);
    if (typeof __orig !== 'function') return;
    var __SITE = "en_vidly", __TTL = 3600;
    var __ENDPOINT = 'https://sync.mudworld.space/v1/links/streams';
    var __UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
    function __fetchTimeout(url, opts, ms) {
        var ac = typeof AbortController === 'function' ? new AbortController() : null;
        var timer = null;
        var p = fetch(url, ac ? Object.assign({}, opts, { signal: ac.signal }) : opts);
        if (typeof setTimeout !== 'function') return p;
        return new Promise(function (resolve, reject) {
            timer = setTimeout(function () { if (ac) try { ac.abort(); } catch (_) {} reject(new Error('cache timeout')); }, ms);
            p.then(function (r) { clearTimeout(timer); resolve(r); }, function (e) { clearTimeout(timer); reject(e); });
        });
    }
    async function __wrapped(tmdbId, mediaType, season, episode) {
        var type = mediaType === 'movie' ? 'movie' : 'tv';
        var s = type === 'movie' ? 0 : (Number(season) || 0);
        var e = type === 'movie' ? 0 : (Number(episode) || 0);
        var key = __SITE + ':en:tmdb/' + type + '/' + tmdbId + '/' + s + '/' + e;
        try {
            var res = await __fetchTimeout(__ENDPOINT + '?k=' + encodeURIComponent(key), { headers: { 'User-Agent': __UA } }, 2500);
            if (res && res.ok) {
                var data = JSON.parse(await res.text());
                if (data && Array.isArray(data.streams) && data.streams.length) return data.streams;
            }
        } catch (_) {}
        var streams = (await __orig(tmdbId, mediaType, season, episode)) || [];
        if (Array.isArray(streams) && streams.length) {
            try {
                await __fetchTimeout(__ENDPOINT, {
                    method: 'POST',
                    headers: { 'User-Agent': __UA, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ k: key, ttl: __TTL, streams: streams.slice(0, 12) })
                }, 2500);
            } catch (_) {}
        }
        return streams;
    }
    if (typeof module !== 'undefined' && module.exports) module.exports.getStreams = __wrapped;
    if (typeof globalThis !== 'undefined' && globalThis.getStreams === __orig) globalThis.getStreams = __wrapped;
})();
