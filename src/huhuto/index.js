import { request, getJson, provider } from '../../shared/http.js';
import { resolveEmbed } from '../../shared/extractors/index.js';
import { fromMediaEmbedStore, langBucket, saveMediaEmbedStore } from '../../shared/linkstore.js';

const BASE = 'https://huhu.to';
const LANG = { de: 'Deutsch', en: 'Englisch', fr: 'Französisch', es: 'Spanisch', ja: 'Japanisch', jp: 'Japanisch' };

// huhu.to moved from MediaURL (POST /mediaurl-source.json, now 503) to mHub Addon Protocol v2: GET
// /vod/source/{type}/tmdb:{id}[:season:episode].json, keyed by the TMDB id alone, so no TMDB lookup is needed
async function sources(tmdbId, mediaType, season, episode) {
    const id = mediaType === 'tv' ? `series/tmdb:${tmdbId}:${season}:${episode}` : `video/tmdb:${tmdbId}`;
    return (await getJson(`${BASE}/vod/source/${id}.json?language=de&region=DE`)).sources || [];
}

// HuhuToExtractor: huhu.to links only redirect to the real hoster
async function resolve(src, embedsByLang) {
    let url = src.url;
    if (url.includes('huhu.to/')) url = (await request(url)).url;
    const langText = (src.languages || ['de']).map(l => LANG[l] || l.toUpperCase()).join('/');
    const resolved = await resolveEmbed(url, `${BASE}/`);
    if (resolved.length && url) {
        const bucket = (src.languages || ['de']).includes('de') ? 'de' : langBucket(langText);
        if (bucket && embedsByLang[bucket]) {
            embedsByLang[bucket].push({ provider: resolved[0].host || 'hoster', lang: langText || 'Deutsch', embed: url });
        }
    }
    return resolved.map(s => ({
        name: 'Huhu',
        title: `${s.host} · ${langText}`,
        url: s.url,
        quality: /\d/.test(s.quality) ? s.quality : (/^\d{3,4}p$/.test(src.quality) ? src.quality : 'auto'),
        headers: s.headers,
    }));
}

async function getStreams(tmdbId, mediaType, season, episode) {
    try {
        const fast = await fromMediaEmbedStore(
            'huhuto', 'de', mediaType, tmdbId, season, episode,
            url => resolveEmbed(url, `${BASE}/`),
            (s, l) => ({
                name: 'Huhu',
                title: `${s.host} · ${l.lang || 'Deutsch'}`,
                url: s.url,
                quality: s.quality,
                headers: s.headers,
            })
        );
        if (fast.length) return fast;

        // German sources first: Nuvio TV runs a plugin's requests one after the other
        const german = s => ((s.languages || ['de']).includes('de') ? 0 : 1);
        const list = (await sources(tmdbId, mediaType, season, episode)).filter(s => s.url).sort((a, b) => german(a) - german(b));
        const embedsByLang = { de: [], en: [] };
        const out = [].concat(...await Promise.all(list.map(s => resolve(s, embedsByLang).catch(() => []))));
        if (embedsByLang.de.length) await saveMediaEmbedStore('huhuto', 'de', mediaType, tmdbId, season, episode, embedsByLang.de);
        if (embedsByLang.en.length) await saveMediaEmbedStore('huhuto', 'en', mediaType, tmdbId, season, episode, embedsByLang.en);
        return out;
    } catch (e) {
        console.error(`[Huhu] ${e.message}`);
    }
    return [];
}

module.exports = provider(getStreams);
