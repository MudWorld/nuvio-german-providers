import { getText, provider } from '../../shared/http.js';
import { getMeta } from '../../shared/tmdb.js';
import { norm } from '../../shared/match.js';
import { load, all } from '../../shared/dom.js';
import { resolveEmbed } from '../../shared/extractors/index.js';
import { askHelper, dropLink, fromTmdbStore, LINK_LIMIT, saveLinks, saveTmdbLinks, storedLinks } from '../../shared/linkstore.js';
import { bySlug, followRedirect, originalNumberPath, pickSeries, splitSeasonPath } from '../serienstream/common.js';

const BASE = 'https://aniworld.to';
// since 12/2026 the series live at /anime/<slug> (the old /anime/stream/<slug> paths answer with a 301)
const SERIES_LINK = /^\/anime\/(?:stream\/)?[^/]+$/;
// data-lang-key as the site's language box names them: 1 Deutsch, 2 "mit Untertitel Englisch", 3 "mit Untertitel Deutsch"
const LANG = { 1: 'Deutsch', 2: 'Japanisch, engl. UT', 3: 'Japanisch, dt. UT' };
// German first: Nuvio TV runs a plugin's requests one after the other, so this is also the order they resolve in
const ORDER = { 1: 0, 3: 1, 2: 2 };

// the language from the button label ("Deutsch · Synchron", "Deutsch · Untertitel", "Englisch · Untertitel")
const langOf = l => {
    const label = String(l.label || '');
    if (/synchron/i.test(label)) return { text: 'Deutsch', rank: 0 };
    if (/untertitel/i.test(label)) return /deutsch/i.test(label) ? { text: 'Japanisch, dt. UT', rank: 1 } : { text: 'Japanisch, engl. UT', rank: 2 };
    return { text: LANG[l.lang] || '', rank: ORDER[l.lang] || 0 };
};

// Aniworld lets an IP open only a few hoster links in a row before it asks for a Turnstile captcha, so only the
// hosters we can read are asked for, best first. Doodstream always answers with a Cloudflare challenge.
const HOSTER_ORDER = ['voe', 'filemoon', 'vidmoly', 'vidoza', 'streamtape'];
const hosterRank = l => {
    const i = HOSTER_ORDER.indexOf(String(l.provider || '').toLowerCase());
    return i < 0 ? HOSTER_ORDER.length : i;
};
const SKIP_HOSTER = /dood/i;
// stored links: German dub first, then German subtitles; VOE, Filemoon, Vidmoly before the rest
const storeRank = l => (/^deutsch$/i.test(l.lang || '') ? 0 : /dt\./i.test(l.lang || '') ? 10 : 20) + hosterRank(l);

const clean = s => String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#0?39;/g, "'").replace(/&quot;/g, '"').trim();

// search page since 12/2026 (the old POST /ajax/search answers 404): cards with <a href="/anime/<slug>"> and
// <h6 class="show-title" title="…">; idea from AniWorld-Downloader (MIT)
async function search(q) {
    const html = await getText(`${BASE}/suche?term=${encodeURIComponent(q)}`);
    const out = [];
    for (const m of html.matchAll(/<a href="(\/anime\/[^"/]+)" class="d-block show-cover"[\s\S]*?<h6 class="show-title[^"]*" title="([^"]*)"/g)) {
        if (!out.some(i => i.link === m[1])) out.push({ link: m[1], title: clean(m[2]) });
    }
    return out;
}

// movies: standalone films are their own entry (staffel-1/episode-1), franchise films sit in staffel-0 ("... [Movie]: Naruto Staffel 0 Episode 2")
async function findMovie(meta) {
    const queries = [].concat(...meta.titles.map(t => [t, t.split(/\s[-–:]\s|:\s/).pop()]))
        .filter((q, i, a) => q.length > 3 && a.indexOf(q) === i);
    for (const q of queries) {
        const items = await search(q);
        const series = await pickSeries(items.filter(i => SERIES_LINK.test(i.link)), meta, BASE);
        if (series) return series.link + '/staffel-1/episode-1';
        const film = items.find(i => /\/staffel-0\/episode-\d+$/.test(i.link) && norm(i.title.split(']:')[0]).includes(norm(q)));
        if (film) return film.link;
    }
    return null;
}

async function episodePage(path) {
    const epUrl = BASE + path;
    const html = await getText(epUrl);
    const $ = load(html);
    // since 12/2026: <button class="… hb-host-item" data-link-id data-play-url="/r?t=…" data-provider-name="VOE"
    // data-language-id="1" data-language-label="Deutsch · Synchron">, listed twice (desktop and mobile menu)
    const links = [];
    for (const m of html.matchAll(/<button[^>]*\bdata-play-url="[^"]*"[^>]*>/g)) {
        const attr = n => ((m[0].match(new RegExp(`\\b${n}="([^"]*)"`)) || [])[1] || '').replace(/&amp;/g, '&');
        const url = attr('data-play-url');
        if (url && !links.some(l => l.url === url)) {
            links.push({ url, lang: attr('data-language-id'), label: attr('data-language-label'), provider: attr('data-provider-name') });
        }
    }
    // older layout
    if (!links.length) {
        for (const li of all($, '.hosterSiteVideo ul li')) {
            if (li.attr('data-link-target')) links.push({ url: li.attr('data-link-target'), lang: li.attr('data-lang-key') });
        }
    }
    links.sort((x, y) => langOf(x).rank - langOf(y).rank || hosterRank(x) - hosterRank(y));
    return { epUrl, $, links };
}

const PREFETCH = LINK_LIMIT > 2;

async function getStreams(tmdbId, mediaType, season, episode) {
    try {
        // prefetched (or already watched by someone in the family): straight from the link store, no request to Aniworld
        if (!PREFETCH) {
            const fast = await fromTmdbStore('aniworld', 'Aniworld', tmdbId, season, episode, resolveEmbed, BASE + '/');
            if (fast.length) return fast;
        }
        const meta = await getMeta(tmdbId, mediaType);
        let path = null, series = null, parts = null;
        if (mediaType === 'movie') path = await findMovie(meta);
        else if (season != null && episode != null) {
            // the search wants short queries: 'Frieren: Beyond Journey's End' finds nothing, 'Frieren' does
            const queries = [].concat(...meta.titles.map(t => [t, t.split(/\s[-–:]\s|:\s/)[0]])).filter((q, i, a) => q.length > 3 && a.indexOf(q) === i);
            for (const q of queries) {
                series = await pickSeries((await search(q)).filter(i => SERIES_LINK.test(i.link)), meta, BASE);
                if (series) break;
            }
            series = series || await bySlug(BASE, '/anime/', meta);
            // German seasons split some episodes in two (Conan: [DE 53] and [DE 54] are both JP 52), so look the
            // episode up by its original number first; row numbers only when the site gives none
            parts = series ? await originalNumberPath(BASE, series.link, season, episode).catch(() => null) : null;
            if (parts) path = parts[0], series = null;
            else if (series) path = `${series.link}/staffel-${season}/episode-${episode}`;
        }
        if (!path) return [];
        let page = await episodePage(path);
        // an episode that does not exist answers 200 without hosters
        if (!page.links.length && series) {
            const split = await splitSeasonPath(BASE, series.link, season, episode);
            if (split) page = await episodePage(split);
        }
        // split for German TV: part 2 is its own row; offer its links too, named "Teil 2/2", after part 1's
        const pages = [page];
        if (parts && parts.length > 1) pages.push(...await Promise.all(parts.slice(1).map(p => episodePage(p).catch(() => null))));
        // Per part: links from the family's link store first; otherwise one after the other, only the best language,
        // stopping at Aniworld's captcha page; found links go to the store; on a captcha the helper is asked.
        const out = [];
        const valid = pages.filter(Boolean);
        const nameOf = i => (valid.length > 1 ? `Aniworld · Teil ${i + 1}/${valid.length}` : 'Aniworld');
        const worked = valid.map(() => []);
        const fromStore = async (i, key, links) => {
            let found = 0;
            const sorted = links.slice().sort((x, y) => storeRank(x) - storeRank(y));
            for (const l of sorted) {
                if (found >= LINK_LIMIT) break;
                const streams = await resolveEmbed(l.embed, valid[i].epUrl);
                if (!streams.length) { await dropLink(key, l.embed); continue; }
                found++;
                worked[i].push({ provider: l.provider, lang: l.lang, embed: l.embed });
                out.push(...streams.map(st => ({
                    name: nameOf(i), title: `${st.host} · ${l.lang}`, url: st.url, quality: st.quality, headers: st.headers,
                })));
            }
            return found;
        };
        let gated = false;
        const missing = [];
        for (let i = 0; i < valid.length; i++) {
            const pg = valid[i];
            const key = 'aniworld:' + pg.epUrl.slice(BASE.length);
            if (!PREFETCH && await fromStore(i, key, await storedLinks(key))) continue;
            if (gated) { missing.push(i); continue; }
            const usable = pg.links.filter(l => !SKIP_HOSTER.test(l.provider || ''));
            const bestRank = usable.length ? Math.min(...usable.map(l => langOf(l).rank)) : 0;
            const fresh = [];
            for (const l of usable.filter(x => langOf(x).rank === bestRank)) {
                if (fresh.length >= LINK_LIMIT) break;
                const embed = await followRedirect(BASE + l.url, pg.epUrl).catch(() => null);
                if (!embed || /aniworld\.to/i.test(embed)) {
                    gated = true;
                    console.error('[Aniworld] hoster links need a captcha right now, asking the captcha helper');
                    break;
                }
                const lang = langOf(l).text || pg.$(`.changeLanguageBox img[data-lang-key="${l.lang}"]`).attr('title') || '';
                const streams = (await resolveEmbed(embed, pg.epUrl)).map(st => ({
                    name: nameOf(i), title: `${st.host} · ${lang}`, url: st.url, quality: st.quality, headers: st.headers,
                }));
                if (!streams.length) continue;
                fresh.push({ provider: l.provider || streams[0].title.split(' · ')[0], lang, embed });
                out.push(...streams);
            }
            worked[i].push(...fresh);
            await saveLinks(key, fresh);
            if (!fresh.length && gated) missing.push(i);
        }
        if (missing.length) {
            const keys = missing.map(i => 'aniworld:' + valid[i].epUrl.slice(BASE.length));
            const answered = await askHelper(keys, missing.map(i => valid[i].epUrl), 14000);
            for (const [j, i] of missing.entries()) if (answered[keys[j]]) await fromStore(i, keys[j], answered[keys[j]]);
        }
        await saveTmdbLinks('aniworld', tmdbId, mediaType === 'movie' ? 0 : season, mediaType === 'movie' ? 0 : episode, worked);
        return out;
    } catch (e) {
        console.error(`[Aniworld] ${e.message}`);
    }
    return [];
}

module.exports = provider(getStreams);
