// WatchParty link store (sync.mudworld.space/v1/links): Aniworld and s.to show a captcha once one IP opened a few
// hoster links. Every link a device found is kept there for the whole family, and when a device hits the captcha it
// asks the captcha helper on the home PC (real Chrome) to fetch the links. All calls are awaited: Nuvio closes a
// plugin's runtime as soon as getStreams settles, and a request still running then can crash the app.
import { getJson, postJson } from './http.js';

const STORE = 'https://sync.mudworld.space/v1/links';
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function storedLinks(key) {
    try {
        const d = await getJson(`${STORE}?k=${encodeURIComponent(key)}`);
        return Array.isArray(d.links) ? d.links : [];
    } catch (e) {
        return [];
    }
}

export async function saveLinks(key, links) {
    if (!links.length) return;
    try { await postJson(STORE, { k: key, links }); } catch (e) { /* the store is a bonus */ }
}

export async function dropLink(key, embed) {
    try { await postJson(`${STORE}/bad`, { k: key, embed }); } catch (e) { /* ignore */ }
}

// ---- fast path by TMDB episode ------------------------------------------------------------------------------------
// "<site>:tmdb/<tmdbId>/<season>/<episode>/p<part>" (films: season and episode 0). Asked before anything else, so a
// prefetched episode plays without a single request to the site (no search, no season pages, no captcha).
const tmdbKey = (site, tmdbId, season, episode, part) => `${site}:tmdb/${tmdbId}/${season || 0}/${episode || 0}/p${part}`;

// how many working hosters a plugin keeps per part; prefetching (node with WP_PREFETCH=1) keeps all of them
export const LINK_LIMIT = (typeof process !== 'undefined' && process.env && process.env.WP_PREFETCH) ? 8 : 2;

const RANK = ['voe', 'filemoon', 'vidmoly', 'vidoza', 'streamtape'];
const rank = l => (/^deutsch$/i.test(l.lang || '') ? 0 : /dt\.|deutsch/i.test(l.lang || '') ? 10 : 20)
    + (RANK.indexOf(String(l.provider || '').toLowerCase()) + 1 || RANK.length + 1);

// streams for this episode straight from the store, [] when it is not there (or every stored link is dead)
// Re-enabled in 1.0.24 now that iPad Build 19 (QuickJS drain, crash-free AES-GCM, 4 MB stack) is verified stable.
const FAST_PATH = true;

export async function fromTmdbStore(site, label, tmdbId, season, episode, resolveEmbed, referer) {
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
        const name = used.length > 1 ? `${label} · Teil ${i + 1}/${used.length}` : label;
        let found = 0;
        for (const l of links.slice().sort((x, y) => rank(x) - rank(y))) {
            if (found >= 2) break;
            const streams = await resolveEmbed(l.embed, referer);
            if (!streams.length) {
                await dropLink(tmdbKey(site, tmdbId, season, episode, i + 1), l.embed);
                continue;
            }
            found++;
            out.push(...streams.map(st => ({ name, title: `${st.host} · ${l.lang}`, url: st.url, quality: st.quality, headers: st.headers })));
        }
        // a part without a working link: take the normal way, which looks at every part again
        if (!found) return [];
    }
    return out;
}

// remember the working links of every part under the TMDB episode (only when every part has some)
export async function saveTmdbLinks(site, tmdbId, season, episode, partLinks) {
    if (!partLinks.length || partLinks.some(l => !l.length)) return;
    for (const [i, links] of partLinks.entries()) {
        await saveLinks(tmdbKey(site, tmdbId, season, episode, i + 1), links);
    }
}

// ---- universal language-separated embed & stream cache (movies + series) ------------------------------------------
// Strict separation by language bucket ("de" vs "en") and mediaType ("movie" vs "tv") so German and English links
// can never mix and movie/series TMDB IDs can never collide.
const mediaKey = (site, lang, mediaType, tmdbId, season, episode) => {
    const type = mediaType === 'movie' ? 'movie' : 'tv';
    const s = type === 'movie' ? 0 : (+season || 0);
    const e = type === 'movie' ? 0 : (+episode || 0);
    return `${site}:${lang}:tmdb/${type}/${tmdbId}/${s}/${e}`;
};

export function langBucket(label) {
    const t = String(label || '').trim();
    if (/deutsch|german|ger[\s._-]*sub|dt\.\s*ut|\bde\b|\bomu\b/i.test(t)) return 'de';
    if (/englisch|english|\beng\b|\ben\b|\bov\b/i.test(t)) return 'en';
    return null;
}

export async function fromMediaEmbedStore(site, lang, mediaType, tmdbId, season, episode, resolveFn, formatFn) {
    if (!FAST_PATH || (lang !== 'de' && lang !== 'en')) return [];
    const key = `${mediaKey(site, lang, mediaType, tmdbId, season, episode)}/p1`;
    const links = await storedLinks(key);
    if (!links.length) return [];
    const out = [];
    let found = 0;
    for (const l of links.slice().sort((x, y) => rank(x) - rank(y))) {
        if (found >= 3) break;
        const streams = await resolveFn(l.embed);
        if (!streams.length) {
            await dropLink(key, l.embed);
            continue;
        }
        found++;
        out.push(...streams.map(st => formatFn(st, l)));
    }
    return out;
}

export async function saveMediaEmbedStore(site, lang, mediaType, tmdbId, season, episode, entries) {
    if ((lang !== 'de' && lang !== 'en') || !entries || !entries.length) return;
    const key = `${mediaKey(site, lang, mediaType, tmdbId, season, episode)}/p1`;
    await saveLinks(key, entries);
}

export async function fromStreamCache(site, lang, mediaType, tmdbId, season, episode) {
    if (!FAST_PATH || (lang !== 'de' && lang !== 'en')) return [];
    const key = mediaKey(site, lang, mediaType, tmdbId, season, episode);
    try {
        const d = await getJson(`${STORE}/streams?k=${encodeURIComponent(key)}`);
        return Array.isArray(d.streams) ? d.streams : [];
    } catch (e) {
        return [];
    }
}

export async function saveStreamCache(site, lang, mediaType, tmdbId, season, episode, streams, ttl = 3600) {
    if ((lang !== 'de' && lang !== 'en') || !streams || !streams.length) return;
    const key = mediaKey(site, lang, mediaType, tmdbId, season, episode);
    try {
        await postJson(`${STORE}/streams`, { k: key, ttl, streams: streams.slice(0, 12) });
    } catch (e) { /* cache is a bonus */ }
}

// ask the helper and wait for its answer (it opens the page in Chrome, which takes a few seconds)
export async function askHelper(keys, pages, maxMs = 20000) {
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
        await sleep(2000);
        for (const k of keys) {
            if (found[k]) continue;
            const links = await storedLinks(k);
            if (links.length) found[k] = links;
        }
    }
    return found;
}
