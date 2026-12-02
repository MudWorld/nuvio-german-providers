import { getText, provider } from '../../shared/http.js';
import { getMeta } from '../../shared/tmdb.js';
import { load, all } from '../../shared/dom.js';
import { resolveEmbed } from '../../shared/extractors/index.js';
import { askHelper, dropLink, fromTmdbStore, LINK_LIMIT, saveLinks, saveTmdbLinks, storedLinks } from '../../shared/linkstore.js';
import { bySlug, followRedirect, getSiteText, germanNumberPath, originalNumberRows, pickSeries, SERIENSTREAM_BASES, splitSeasonPath } from './common.js';

const CANONICAL_BASE = 'https://serienstream.to';
const ANIWORLD = 'https://aniworld.to';
const HOSTER_ORDER = ['voe', 'filemoon', 'vidmoly', 'vidoza', 'streamtape'];
const HOSTER_RANK = name => {
    const i = HOSTER_ORDER.indexOf(String(name || '').toLowerCase());
    return i < 0 ? HOSTER_ORDER.length : i;
};

async function getStreams(tmdbId, mediaType, season, episode) {
    if (mediaType !== 'tv' || season == null || episode == null) return [];
    const prefetch = LINK_LIMIT > 2;
    const site = { base: SERIENSTREAM_BASES[0] };
    try {
        // prefetched (or already watched by someone in the family): straight from the link store, no request to s.to
        if (!prefetch) {
            const fast = await fromTmdbStore('serienstream', 'Serienstream', tmdbId, season, episode, resolveEmbed, CANONICAL_BASE + '/');
            if (fast.length) return fast;
        }
        const meta = await getMeta(tmdbId, mediaType);
        let series = null;
        for (const q of meta.titles) {
            const html = await getSiteText(
                SERIENSTREAM_BASES,
                site,
                `/suche?term=${encodeURIComponent(q)}&tab=shows`,
                base => ({ headers: { Referer: `${base}/suche` } }),
            );
            const $ = load(html);
            const items = all($, 'a.show-cover').map(a => ({ link: a.attr('href'), title: $('img', a).attr('alt') }));
            if ((series = await pickSeries(items, meta, site.base))) break;
        }
        if (!series) {
            for (const base of [site.base].concat(SERIENSTREAM_BASES.filter(b => b !== site.base))) {
                series = await bySlug(base, '/serie/', meta);
                if (series) {
                    site.base = base;
                    break;
                }
            }
        }
        if (!series) return [];
        const base = site.base;
        // data-redirect-gate-tier="turnstile" only names the captcha s.to shows once an IP opened too many hoster
        // links; until then /r still redirects. So the links are tried and the search stops at the first captcha.
        // Without Aniworld's numbers an anime would be counted the German way and open the wrong episode (asked for
        // 65, got 63), so a blocked Aniworld (403) means no result rather than a wrong one.
        let aniworldBlocked = false;
        await getText(`${ANIWORLD}/anime/${series.link.split('/').pop()}`).catch(e => {
            aniworldBlocked = !/HTTP 404/.test(e.message);
        });
        if (aniworldBlocked) {
            console.error('[Serienstream] Aniworld numbers unavailable, skipped to avoid a wrong episode');
            return [];
        }
        const episodePage = async path => {
            const epUrl = base + path;
            const canonicalUrl = CANONICAL_BASE + path;
            // an episode that does not exist answers 404
            const $ = load(await getText(epUrl).catch(() => ''));
            // "Provider" links always answer 410
            const links = all($, '.link-wrapper button').filter(b => b.attr('data-provider-name') !== 'Provider').map(b => ({
                url: b.attr('data-play-url'), lang: b.attr('data-language-label'), langId: b.attr('data-language-id'),
                provider: b.attr('data-provider-name') || '',
            })).filter(l => l.url && !/dood/i.test(l.provider))
                .sort((x, y) => HOSTER_RANK(x.provider) - HOSTER_RANK(y.provider));
            return { epUrl, canonicalUrl, path, links };
        };
        // Anime that Aniworld also lists (Detektiv Conan): Serienstream counts the German way like Aniworld, whose rows
        // name the original number the apps ask for and the German one. So look up the German number(s) there and
        // open the row(s) Serienstream tags with it; an episode split for German TV gives part 1 and part 2.
        let parts = null;
        const aw = await originalNumberRows(ANIWORLD, `/anime/${series.link.split('/').pop()}`, season, episode).catch(() => null);
        if (aw && aw.every(r => r.de != null)) {
            const found = await Promise.all(aw.map(r => germanNumberPath(base, series.link, r.de).catch(() => null)));
            if (found.every(Boolean)) parts = found;
        }
        let pages;
        if (parts) pages = await Promise.all(parts.map(episodePage));
        else {
            let page = await episodePage(`${series.link}/staffel-${season}/episode-${episode}`);
            if (!page.links.length) {
                const split = await splitSeasonPath(base, series.link, season, episode);
                if (split) page = await episodePage(split);
            }
            pages = [page];
        }
        const result = [];
        let gated = false;
        const missing = [];
        const nameOf = i => (pages.length > 1 ? `Serienstream · Teil ${i + 1}/${pages.length}` : 'Serienstream');
        const keyOf = i => 'serienstream:' + pages[i].path;
        // links from the family's link store (sync.mudworld.space) before asking s.to
        const worked = pages.map(() => []);
        const fromStore = async (i, links) => {
            let found = 0;
            const sorted = links.slice().sort((x, y) => (/^deutsch$/i.test(x.lang) ? 0 : 10) + HOSTER_RANK(x.provider)
                - ((/^deutsch$/i.test(y.lang) ? 0 : 10) + HOSTER_RANK(y.provider)));
            for (const l of sorted) {
                if (found >= LINK_LIMIT) break;
                const streams = await resolveEmbed(l.embed, pages[i].epUrl);
                if (!streams.length) { await dropLink(keyOf(i), l.embed); continue; }
                found++;
                worked[i].push({ provider: l.provider, lang: l.lang, embed: l.embed });
                result.push(...streams.map(st => ({
                    name: nameOf(i), title: `${st.host} · ${l.lang}`, url: st.url, quality: st.quality, headers: st.headers,
                })));
            }
            return found;
        };
        for (const [i, { epUrl, links }] of pages.entries()) {
            if (!prefetch && await fromStore(i, await storedLinks(keyOf(i)))) continue;
            if (gated) { missing.push(i); continue; }
            const name = nameOf(i);
            const fresh = [];
            // s.to shows a captcha instead of redirecting after a few links per IP, so spend links on German first
            // (1 = Deutsch, 3 = Ger-Sub, 2 = Englisch), one after the other, at most two working hosters, and stop
            // at the first captcha page
            for (const langId of ['1', '3', '2']) {
                let found = 0;
                for (const l of links.filter(x => x.langId === langId)) {
                    if (found >= LINK_LIMIT) break;
                    const embed = await followRedirect(base + l.url, epUrl).catch(() => null);
                    if (!embed || /serienstream\.(?:to|cx)|s\.to\//i.test(embed)) {
                        gated = true;
                        console.error('[Serienstream] hoster links need a captcha right now, asking the captcha helper');
                        break;
                    }
                    const streams = (await resolveEmbed(embed, epUrl)).map(st => ({
                        name, title: `${st.host} · ${l.lang}`, url: st.url, quality: st.quality, headers: st.headers,
                    }));
                    if (streams.length) {
                        found++;
                        fresh.push({ provider: l.provider, lang: l.lang, embed });
                    }
                    result.push(...streams);
                }
                if (found || gated) break;
            }
            worked[i].push(...fresh);
            await saveLinks(keyOf(i), fresh);
            if (!fresh.length && gated) missing.push(i);
        }
        if (missing.length) {
            const keys = missing.map(keyOf);
            const answered = await askHelper(keys, missing.map(i => pages[i].canonicalUrl), 14000);
            for (const [j, i] of missing.entries()) if (answered[keys[j]]) await fromStore(i, answered[keys[j]]);
        }
        await saveTmdbLinks('serienstream', tmdbId, season, episode, worked);
        if (result.length) return result;
    } catch (e) {
        console.error(`[Serienstream] ${e.message}`);
    }
    return [];
}

module.exports = provider(getStreams);
