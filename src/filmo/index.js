import { getText, request, UA, send, provider } from '../../shared/http.js';
import { getMeta } from '../../shared/tmdb.js';
import { norm, pickBest } from '../../shared/match.js';
import { load, all } from '../../shared/dom.js';
import { resolveEmbed } from '../../shared/extractors/index.js';
import { fromMediaEmbedStore, saveMediaEmbedStore } from '../../shared/linkstore.js';

const BASE = 'https://filmo.to';

async function moviePage(url) {
    const res = await request(url);
    const cookies = {};
    String(res.headers.get('set-cookie') || '').replace(/(?:^|[,;]\s*)(XSRF-TOKEN|filmo-session)=([^;,\s]+)/g, (m, k, v) => { cookies[k] = v; });
    const html = await res.text();
    const $ = load(html);
    const csrf = $('meta[name="csrf-token"]').attr('content') || '';
    const year = all($, 'div.details-group dl').map(dl => dl.find('dt').text().trim() === 'Erscheinungsdatum' ? dl.find('dd').text().trim().slice(0, 4) : '').find(Boolean);
    return { url, $, cookies, csrf, year };
}

// chip payload -> slug (POST /n) -> /n/<slug> either 302s to the hoster or shows a "leaving Filmo" page with the link
async function embedUrl(payload, cookies, csrf, refererUrl) {
    const cookie = Object.keys(cookies).map(k => `${k}=${cookies[k]}`).join('; ');
    const headers = { 'User-Agent': UA };
    if (cookie) headers.Cookie = cookie;
    const postHeaders = Object.assign({
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: refererUrl || BASE + '/',
    }, headers);
    if (csrf) postHeaders['X-CSRF-TOKEN'] = csrf;
    if (cookies['XSRF-TOKEN']) postHeaders['X-XSRF-TOKEN'] = decodeURIComponent(cookies['XSRF-TOKEN']);
    const slug = JSON.parse(await getText(`${BASE}/n`, {
        method: 'POST',
        body: JSON.stringify({ p: payload }),
        headers: postHeaders,
    })).x;
    // follow instead of reading the 30x itself, see serienstream/common.js
    const url = `${BASE}/n/${slug}`;
    const res = await send(url, { headers });
    if (res.url && res.url !== url) return res.url;
    return ((await res.text()).match(/<a class="open" href="([^"]+)"/) || [])[1];
}

async function getStreams(tmdbId, mediaType) {
    if (mediaType !== 'movie') return [];
    try {
        const fast = await fromMediaEmbedStore(
            'filmo', 'de', 'movie', tmdbId, 0, 0,
            url => resolveEmbed(url, BASE + '/'),
            (s, l) => ({
                name: 'Filmo',
                title: `${s.host} · ${l.lang || 'Deutsch'}`,
                url: s.url,
                quality: s.quality !== 'auto' ? s.quality : (((l.lang || '').match(/\d{3,4}p/) || [])[0] || 'auto'),
                headers: s.headers,
            })
        );
        if (fast.length) return fast;

        const meta = await getMeta(tmdbId, mediaType);
        const titles = meta.titles.map(norm);
        let hit = null;
        for (const q of meta.titles) {
            const $ = load(await getText(`${BASE}/search?q=${encodeURIComponent(q)}`));
            const urls = all($, 'section.search-top-results article > a, a.movie-poster-grid-card')
                .filter(a => titles.includes(norm(a.find('[class*=__title]').text())))
                .map(a => a.attr('href'))
                .filter((u, i, arr) => u && arr.indexOf(u) === i)
                .slice(0, 4);
            const pages = await Promise.all(urls.map(u => moviePage(u.startsWith('http') ? u : BASE + u).catch(() => null)));
            hit = pickBest(pages.filter(Boolean).map(p => Object.assign(p, { title: p.$('.primary-container h1').text().trim() })), meta);
            if (hit) break;
        }
        if (!hit) return [];
        const seen = {};
        const chips = all(hit.$, '.provider-chip').filter(c => {
            const id = c.attr('data-movie-link-id') || c.attr('data-p');
            return seen[id] ? false : (seen[id] = true);
        });
        const workingEmbeds = [];
        const out = await Promise.all(chips.map(async chip => {
            const label = chip.text().replace(/\s+/g, ' ').trim();
            try {
                const embed = await embedUrl(chip.attr('data-p'), hit.cookies, hit.csrf, hit.url);
                const resolved = await resolveEmbed(embed, BASE + '/');
                if (resolved.length && embed) {
                    workingEmbeds.push({ provider: resolved[0].host || 'hoster', lang: label || 'Deutsch', embed });
                }
                return resolved.map(s => {
                    const q = s.quality !== 'auto' ? s.quality : ((label.match(/\d{3,4}p/) || [])[0] || 'auto');
                    return { name: 'Filmo', title: `${s.host} · ${label}`, url: s.url, quality: q, headers: s.headers };
                });
            } catch (e) {
                console.error(`[Filmo] ${label}: ${e.message}`);
                return [];
            }
        }));
        if (workingEmbeds.length) {
            await saveMediaEmbedStore('filmo', 'de', 'movie', tmdbId, 0, 0, workingEmbeds);
        }
        return [].concat(...out);
    } catch (e) {
        console.error(`[Filmo] ${e.message}`);
    }
    return [];
}

module.exports = provider(getStreams);
