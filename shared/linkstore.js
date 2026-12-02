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
// Switched off in 1.0.15: with an instant answer the apps started playing while other plugins still had requests
// running, and the app crashed (reported 02.12.2026 with 1.0.14). The keys are still written for later.
const FAST_PATH = false;

export async function fromTmdbStore(site, label, tmdbId, season, episode, resolveEmbed, referer) {
    if (!FAST_PATH) return [];
    const parts = await Promise.all([1, 2, 3].map(p => storedLinks(tmdbKey(site, tmdbId, season, episode, p))));
    const count = parts.findIndex(p => !p.length);
    const used = count < 0 ? parts : parts.slice(0, count);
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
    await Promise.all(partLinks.map((links, i) => saveLinks(tmdbKey(site, tmdbId, season, episode, i + 1), links)));
}

// ask the helper and wait for its answer (it opens the page in Chrome, which takes a few seconds)
export async function askHelper(keys, pages, maxMs = 20000) {
    try {
        await Promise.all(keys.map((k, i) => postJson(`${STORE}/wanted`, { k, page: pages[i] })));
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
