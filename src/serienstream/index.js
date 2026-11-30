import { getText, provider } from '../../shared/http.js';
import { getMeta } from '../../shared/tmdb.js';
import { load, all } from '../../shared/dom.js';
import { resolveEmbed } from '../../shared/extractors/index.js';
import { bySlug, followRedirect, germanNumberPath, originalNumberRows, pickSeries, splitSeasonPath } from './common.js';

const BASE = 'https://serienstream.to';
const ANIWORLD = 'https://aniworld.to';

async function getStreams(tmdbId, mediaType, season, episode) {
    if (mediaType !== 'tv' || season == null || episode == null) return [];
    try {
        const meta = await getMeta(tmdbId, mediaType);
        let series = null;
        for (const q of meta.titles) {
            const $ = load(await getText(`${BASE}/suche?term=${encodeURIComponent(q)}&tab=shows`, { headers: { Referer: `${BASE}/suche` } }));
            const items = all($, 'a.show-cover').map(a => ({ link: a.attr('href'), title: $('img', a).attr('alt') }));
            if ((series = await pickSeries(items, meta, BASE))) break;
        }
        series = series || await bySlug(BASE, '/serie/', meta);
        if (!series) return [];
        // Since 30.11.2026 s.to hands out hoster links only after a captcha (Cloudflare Turnstile / Altcha, the
        // "redirect gate"); /r then answers a frame page instead of the redirect. A plugin cannot pass that, and
        // trying costs requests (also on Aniworld) for nothing, so stop here while the gate is on.
        const probe = await getText(`${BASE}${series.link}/staffel-1/episode-1`).catch(() => '');
        const gate = (probe.match(/data-redirect-gate-tier="([^"]*)"/) || [])[1];
        if (gate && gate !== 'none') {
            console.error(`[Serienstream] hoster links need a captcha (${gate}), skipped`);
            return [];
        }
        // Without Aniworld's numbers an anime would be counted the German way and open the wrong episode (asked for
        // 65, got 63), so a blocked Aniworld (403) means no result rather than a wrong one.
        let aniworldBlocked = false;
        await getText(`${ANIWORLD}/anime/stream/${series.link.split('/').pop()}`).catch(e => {
            aniworldBlocked = !/HTTP 404/.test(e.message);
        });
        if (aniworldBlocked) {
            console.error('[Serienstream] Aniworld numbers unavailable, skipped to avoid a wrong episode');
            return [];
        }
        const episodePage = async path => {
            const epUrl = BASE + path;
            // an episode that does not exist answers 404
            const $ = load(await getText(epUrl).catch(() => ''));
            // "Provider" links always answer 410
            const links = all($, '.link-wrapper button').filter(b => b.attr('data-provider-name') !== 'Provider').map(b => ({
                url: b.attr('data-play-url'), lang: b.attr('data-language-label'), langId: b.attr('data-language-id'),
            }));
            return { epUrl, links };
        };
        // Anime that Aniworld also lists (Detektiv Conan): Serienstream counts the German way like Aniworld, whose rows
        // name the original number the apps ask for and the German one. So look up the German number(s) there and
        // open the row(s) Serienstream tags with it; an episode split for German TV gives part 1 and part 2.
        let parts = null;
        const aw = await originalNumberRows(ANIWORLD, `/anime/stream/${series.link.split('/').pop()}`, season, episode).catch(() => null);
        if (aw && aw.every(r => r.de != null)) {
            const found = await Promise.all(aw.map(r => germanNumberPath(BASE, series.link, r.de).catch(() => null)));
            if (found.every(Boolean)) parts = found;
        }
        let pages;
        if (parts) pages = await Promise.all(parts.map(episodePage));
        else {
            let page = await episodePage(`${series.link}/staffel-${season}/episode-${episode}`);
            if (!page.links.length) {
                const split = await splitSeasonPath(BASE, series.link, season, episode);
                if (split) page = await episodePage(split);
            }
            pages = [page];
        }
        const result = [];
        for (const [i, { epUrl, links }] of pages.entries()) {
            const name = pages.length > 1 ? `Serienstream · Teil ${i + 1}/${pages.length}` : 'Serienstream';
            // s.to shows a captcha instead of redirecting after ~10 links per IP, so spend links on German first
            // (1 = Deutsch, 3 = Ger-Sub, 2 = Englisch) and only fall back to the next language if nothing played
            for (const langId of ['1', '3', '2']) {
                const out = await Promise.all(links.filter(l => l.langId === langId).map(async l => {
                    const embed = await followRedirect(BASE + l.url, epUrl).catch(() => null);
                    return (await resolveEmbed(embed, epUrl)).map(s => ({
                        name, title: `${s.host} · ${l.lang}`, url: s.url, quality: s.quality, headers: s.headers,
                    }));
                }));
                const streams = [].concat(...out);
                if (streams.length) { result.push(...streams); break; }
            }
        }
        if (result.length) return result;
    } catch (e) {
        console.error(`[Serienstream] ${e.message}`);
    }
    return [];
}

module.exports = provider(getStreams);
