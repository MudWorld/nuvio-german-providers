import { getText, provider } from '../../shared/http.js';
import { getMeta } from '../../shared/tmdb.js';
import { pickBest } from '../../shared/match.js';
import { load, all } from '../../shared/dom.js';
import { resolveEmbed } from '../../shared/extractors/index.js';
import { fromMediaEmbedStore, saveMediaEmbedStore } from '../../shared/linkstore.js';

const BASE = 'https://filmpalast.to';
const pad = n => String(n).padStart(2, '0');

// series are listed as one entry per episode, titled "<Show> S01E02"
async function findPage(meta, season, episode) {
    const tag = meta.type === 'tv' ? ` S${pad(season)}E${pad(episode)}` : '';
    for (const t of meta.titles) {
        const $ = load(await getText(`${BASE}/search/title/${encodeURIComponent(t + tag)}`));
        const items = all($, '#content .glowliste h2 a').map(a => {
            const m = a.attr('title').match(/^(.*) S(\d+)E(\d+)$/);
            return { title: m ? m[1] : a.attr('title'), s: m && +m[2], e: m && +m[3], url: 'https:' + a.attr('href').replace(/^https?:/, '') };
        }).filter(i => (tag ? i.s === season && i.e === episode : !i.s));
        const hit = pickBest(items, meta);
        if (hit) return hit.url;
    }
    return null;
}

async function getStreams(tmdbId, mediaType, season, episode) {
    try {
        const fast = await fromMediaEmbedStore(
            'filmpalast', 'de', mediaType, tmdbId, season, episode,
            url => resolveEmbed(url, BASE + '/'),
            s => ({
                name: 'FilmPalast',
                title: `${s.host} · Deutsch${s.quality !== 'auto' ? ' · ' + s.quality : ''}`,
                url: s.url,
                quality: s.quality,
                headers: s.headers,
            })
        );
        if (fast.length) return fast;

        const meta = await getMeta(tmdbId, mediaType);
        const url = await findPage(meta, season, episode);
        if (!url) return [];
        const $ = load(await getText(url));
        const mirrors = all($, '#content ul.currentStreamLinks').map(ul => {
            const a = $('a.iconPlay', ul).first();
            return { host: $('.hostName', ul).text().trim(), link: a.attr('data-player-url') || a.attr('href') };
        }).filter(m => /^https?:/.test(m.link || ''));
        const workingEmbeds = [];
        const streams = await Promise.all(mirrors.map(m => resolveEmbed(m.link, BASE + '/').then(r => {
            if (r.length) workingEmbeds.push({ provider: m.host || r[0].host || 'hoster', lang: 'Deutsch', embed: m.link });
            return r.map(s => ({
                name: 'FilmPalast',
                title: `${m.host || s.host} · Deutsch${s.quality !== 'auto' ? ' · ' + s.quality : ''}`,
                url: s.url,
                quality: s.quality,
                headers: s.headers,
            }));
        })));
        if (workingEmbeds.length) await saveMediaEmbedStore('filmpalast', 'de', mediaType, tmdbId, season, episode, workingEmbeds);
        return [].concat(...streams);
    } catch (e) {
        console.error(`[FilmPalast] ${e.message}`);
    }
    return [];
}

module.exports = provider(getStreams);
