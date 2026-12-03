export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// Nuvio on iOS closes the QuickJS runtime as soon as getStreams settles (or after its 60 s timeout); a fetch still
// in flight at that moment aborts the whole app. So every request goes through send(), and provider() only
// answers once none is running. After DEADLINE_MS no new request starts, to stay clear of Nuvio's timeout.
// Nuvio TV's fetch blocks, so a plugin's requests run one after the other and cannot be aborted, and it runs ten
// plugins at a time: a slow one holds a slot the others wait for. The budget is what keeps that short.
const DEADLINE_MS = 25000;
// A host that accepts the connection and never answers (moflix.rpmplay.xyz) used to hold getStreams until Nuvio's own
// 60 s timeout, which throws away every stream the other hosts had found. So a caller stops waiting for one request
// after REQUEST_TIMEOUT_MS, and getStreams answers at the latest GRACE_MS after the deadline even if one is still open:
// Nuvio closes the runtime at 60 s regardless, so answering at 30 s with what was found costs nothing.
const REQUEST_TIMEOUT_MS = 15000;
const GRACE_MS = 5000;
let running = 0, idle = [], deadline = Infinity;
// a runtime without timers just keeps the old behaviour (wait for every request)
const later = (fn, ms) => (typeof setTimeout === 'function' ? setTimeout(fn, ms) : null);
const cancel = t => { if (t !== null && typeof clearTimeout === 'function') clearTimeout(t); };

export function send(url, opts) {
    if (Date.now() > deadline) return Promise.reject(new Error(`deadline reached, skipped ${url}`));
    running++;
    const done = () => { if (--running === 0) idle.splice(0).forEach(resolve => resolve()); };
    const req = fetch(url, opts).then(res => { done(); return res; }, err => { done(); throw err; });
    let timer;
    const timeout = new Promise((_, reject) => { timer = later(() => reject(new Error(`timeout ${url}`)), REQUEST_TIMEOUT_MS); });
    return Promise.race([req, timeout]).then(res => { cancel(timer); return res; }, err => { cancel(timer); throw err; });
}

// Nuvio mobile/desktop show only `name` and `quality` (not `title`), Nuvio TV shows `name - quality` plus `title`,
// so the language goes into the name and 'auto' becomes the stream format.
const SUBBED = [[/ger(man)?[\s._-]*sub|untertitel deutsch/i, 'Original, dt. UT'], [/eng(lish)?[\s._-]*sub|untertitel englisch/i, 'Original, engl. UT']];
const LANGS = [[/japanisch, dt\. ut/i, 'Japanisch, dt. UT'], [/japanisch, engl\. ut/i, 'Japanisch, engl. UT']].concat(SUBBED, [
    [/\bomu\b/i, 'OmU'], [/\bov\b/i, 'OV'], [/englisch|\ben\b/i, 'Englisch'], [/franz|\bfr\b/i, 'Französisch'], [/spanisch/i, 'Spanisch'],
    [/japanisch/i, 'Japanisch'], [/deutsch|\bde\b/i, 'Deutsch']]);

// stream URL -> the hoster's file name, where the hoster shows one. Sites like huhu.to file "…GerSub.720p…" under plain
// German, so a file name that says "subbed" beats a title that only says German.
export const fileNames = {};

function decorate(s) {
    const hit = LANGS.find(([re]) => re.test(s.title || ''));
    let lang = hit ? hit[1] : 'Deutsch', title = s.title;
    const sub = SUBBED.find(([re]) => re.test(fileNames[s.url] || ''));
    if (sub && !/UT|OmU/.test(lang)) {
        lang = sub[1];
        // Nuvio TV shows the title under the name, so it must not keep saying "Deutsch"
        title = hit ? title.replace(hit[0], lang) : [title, lang].filter(Boolean).join(' · ');
    }
    const quality = s.quality && s.quality !== 'auto' ? s.quality : (/\.m3u8|\/hls|master/i.test(s.url) ? 'HLS' : 'MP4');
    const host = ((s.title || '').split(' · ')[0].match(/^[\w-]+\.[a-z]{2,}$/) || [])[0];
    return { lang, stream: Object.assign({}, s, { name: [s.name, lang, host].filter(Boolean).join(' · '), title, quality }) };
}

const STREAM_CACHE_ENDPOINT = 'https://sync.mudworld.space/v1/links/streams';

function streamCacheKey(site, lang, mediaType, tmdbId, season, episode) {
    const type = mediaType === 'movie' ? 'movie' : 'tv';
    const s = type === 'movie' ? 0 : (+season || 0);
    const e = type === 'movie' ? 0 : (+episode || 0);
    return `${site}:${lang}:tmdb/${type}/${tmdbId}/${s}/${e}`;
}

async function readServerStreams(key) {
    try {
        const res = await send(`${STREAM_CACHE_ENDPOINT}?k=${encodeURIComponent(key)}`, { headers: { 'User-Agent': UA } });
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
            method: 'POST',
            headers: { 'User-Agent': UA, 'Content-Type': 'application/json' },
            body: JSON.stringify({ k: key, ttl, streams: streams.slice(0, 12) }),
        });
    } catch (e) { /* cache is a bonus */ }
}

export function provider(getStreams, cacheOpts) {
    return {
        async getStreams(tmdbId, mediaType, season, episode) {
            deadline = Date.now() + DEADLINE_MS;
            // Nuvio's "Test provider" passes 'series' where playback passes 'tv'
            if (mediaType !== 'movie') mediaType = 'tv';
            const useCache = cacheOpts && cacheOpts.id && (cacheOpts.lang === 'de' || cacheOpts.lang === 'en' || cacheOpts.lang === 'both');
            if (useCache) {
                if (cacheOpts.lang === 'both') {
                    const [deCached, enCached] = [
                        await readServerStreams(streamCacheKey(cacheOpts.id, 'de', mediaType, tmdbId, season, episode)),
                        await readServerStreams(streamCacheKey(cacheOpts.id, 'en', mediaType, tmdbId, season, episode)),
                    ];
                    if (deCached.length || enCached.length) return deCached.concat(enCached);
                } else {
                    const cached = await readServerStreams(streamCacheKey(cacheOpts.id, cacheOpts.lang, mediaType, tmdbId, season, episode));
                    if (cached.length) return cached;
                }
            }
            let streams = [];
            try {
                streams = (await getStreams(tmdbId, mediaType, season, episode)) || [];
            } catch (e) {
                console.error(e.message);
            }
            if (running) {
                let timer;
                await new Promise(resolve => {
                    idle.push(resolve);
                    timer = later(resolve, Math.max(0, deadline + GRACE_MS - Date.now()));
                });
                cancel(timer);
            }
            // German dub first, then German subtitles, then the rest; within a group the provider's own order stays
            const rank = lang => (lang === 'Deutsch' ? 0 : /dt\. UT|OmU/.test(lang) ? 1 : 2);
            const decorated = streams.map(decorate);
            const sorted = decorated.map((d, i) => [rank(d.lang), i, d.stream]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(d => d[2]);
            if (useCache && sorted.length) {
                const ttl = cacheOpts.ttl || 3600;
                if (cacheOpts.lang === 'both') {
                    const deOnly = decorated.filter(d => d.lang === 'Deutsch' || /dt\. UT|OmU/.test(d.lang)).map(d => d.stream);
                    const enOnly = decorated.filter(d => d.lang === 'Englisch' || d.lang === 'OV' || /engl\. UT/.test(d.lang)).map(d => d.stream);
                    if (deOnly.length) await writeServerStreams(streamCacheKey(cacheOpts.id, 'de', mediaType, tmdbId, season, episode), deOnly, ttl);
                    if (enOnly.length) await writeServerStreams(streamCacheKey(cacheOpts.id, 'en', mediaType, tmdbId, season, episode), enOnly, ttl);
                } else if (cacheOpts.lang === 'de') {
                    const deOnly = decorated.filter(d => d.lang === 'Deutsch' || /dt\. UT|OmU/.test(d.lang)).map(d => d.stream);
                    if (deOnly.length) await writeServerStreams(streamCacheKey(cacheOpts.id, 'de', mediaType, tmdbId, season, episode), deOnly, ttl);
                } else {
                    const enOnly = decorated.filter(d => d.lang === 'Englisch' || d.lang === 'OV' || /engl\. UT/.test(d.lang)).map(d => d.stream);
                    if (enOnly.length) await writeServerStreams(streamCacheKey(cacheOpts.id, 'en', mediaType, tmdbId, season, episode), enOnly, ttl);
                }
            }
            return sorted;
        },
    };
}

export async function request(url, opts = {}) {
    const res = await send(url, Object.assign({}, opts, { headers: Object.assign({ 'User-Agent': UA }, opts.headers) }));
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
    return res;
}

export const getText = async (url, opts) => (await request(url, opts)).text();

export const getJson = async (url, opts) => JSON.parse(await getText(url, opts));

export const postJson = (url, body, opts = {}) => getJson(url, Object.assign({}, opts, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: Object.assign({ 'Content-Type': 'application/json' }, opts.headers),
}));

export const postForm = (url, form, opts = {}) => getText(url, Object.assign({}, opts, {
    method: 'POST',
    body: Object.keys(form).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(form[k])).join('&'),
    headers: Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, opts.headers),
}));

export function absolute(url, base) {
    if (!url) return url;
    if (url.startsWith('//')) return 'https:' + url;
    if (/^https?:/.test(url)) return url;
    const origin = base.match(/^https?:\/\/[^/]+/)[0];
    return url.startsWith('/') ? origin + url : base.replace(/[^/]*$/, '') + url;
}
