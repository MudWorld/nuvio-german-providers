import { getJson, getText, provider } from '../../shared/http.js';
import { getMeta } from '../../shared/tmdb.js';
import { pickBest } from '../../shared/match.js';
import { load, all } from '../../shared/dom.js';
import { resolveEmbed } from '../../shared/extractors/index.js';
import { fromMediaEmbedStore, saveMediaEmbedStore } from '../../shared/linkstore.js';

const BASE = 'https://www.kellerkino.com';

async function getStreams(tmdbId, mediaType) {
    if (mediaType !== 'movie') return [];
    try {
        const fast = await fromMediaEmbedStore(
            'kellerkino', 'de', 'movie', tmdbId, 0, 0,
            url => resolveEmbed(url, BASE + '/'),
            s => ({
                name: 'KellerKino',
                title: `${s.host} · Deutsch · ${s.quality}`,
                url: s.url,
                quality: s.quality,
                headers: s.headers,
            })
        );
        if (fast.length) return fast;

        const meta = await getMeta(tmdbId, mediaType);
        for (const q of meta.titles) {
            // the HTML search (?s=) sits behind a Cloudflare challenge, the WordPress REST search does not (no year, so exact titles only)
            const results = await getJson(`${BASE}/wp-json/wp/v2/search?search=${encodeURIComponent(q)}&per_page=20`);
            const items = results.filter(r => r.subtype === 'post').map(r => ({
                title: String(r.title).replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/&amp;/g, '&'),
                url: r.url,
            }));
            const hit = pickBest(items, meta);
            if (!hit) continue;
            const page = load(await getText(hit.url));
            const imdb = page('article.movie-detail .nfo-movie-imdb-id').text().replace(/^[:\s]+/, '').trim();
            if (imdb && meta.imdbId && imdb !== meta.imdbId) continue;
            const embeds = all(page, 'iframe').map(e => e.attr('src')).filter(Boolean).map(u => (u.startsWith('//') ? 'https:' + u : u));
            const workingEmbeds = [];
            const lists = await Promise.all(embeds.map(async embed => {
                const r = await resolveEmbed(embed, BASE + '/');
                if (r.length) workingEmbeds.push({ provider: r[0].host || 'hoster', lang: 'Deutsch', embed });
                return r;
            }));
            if (workingEmbeds.length) await saveMediaEmbedStore('kellerkino', 'de', 'movie', tmdbId, 0, 0, workingEmbeds);
            return [].concat(...lists).map(s => ({
                name: 'KellerKino',
                title: `${s.host} · Deutsch · ${s.quality}`,
                url: s.url,
                quality: s.quality,
                headers: s.headers,
            }));
        }
    } catch (e) {
        console.error(`[KellerKino] ${e.message}`);
    }
    return [];
}

module.exports = provider(getStreams);
