import { getText, UA, send } from '../../shared/http.js';
import { score } from '../../shared/match.js';

// Aniworld and Serienstream hide hosters behind a 30x redirect. Let the client follow it and take the final URL:
// aniworld sends that 301 with "content-encoding: gzip" and an empty body, which OkHttp (Nuvio desktop/Android)
// can only survive by not reading it, and Nuvio strips any Accept-Encoding a plugin sets (iOS ignores manual redirects anyway).
export async function followRedirect(url, referer) {
    const res = await send(url, { headers: { 'User-Agent': UA, Referer: referer } });
    return res.url && res.url !== url ? res.url : null;
}

// exact title matches only; several (remakes, same-name shows) -> the one whose page links the TMDB IMDb id
export async function pickSeries(items, meta, base) {
    const hits = items.filter(i => score(i.title, null, meta) >= 3);
    if (hits.length > 1 && meta.imdbId) {
        for (const h of hits) if ((await getText(base + h.link)).includes(meta.imdbId)) return h;
    }
    return hits[0] || null;
}

// Rows of a season page: [{ ep: 24, jp: 52 }]. Aniworld names the original (Japanese) number of each episode
// ("Der Nebelkobold (1/2)[DE Episode 53] - The Mist Goblin Murder (1/2) [JP Episode 52]", older pages "[Episode 22]").
// The German broadcast split some episodes in two, so the row number drifts away from the original number.
async function seasonRows(base, link, s, cache) {
    if (cache.has(s)) return cache.get(s);
    const html = await getText(`${base}${link}/staffel-${s}`).catch(() => '');
    const rows = [];
    for (const m of html.matchAll(/data-episode-season-id="(\d+)"[\s\S]*?<\/tr>/g)) {
        const jp = /\[(?:JP )?Episode (\d+)\]/.exec(m[0]);
        rows.push({ ep: +m[1], jp: jp ? +jp[1] : null });
    }
    const seasons = [...html.matchAll(new RegExp(`${link}/staffel-(\\d+)"`, 'g'))].map(x => +x[1]);
    const numbered = rows.filter(r => r.jp != null);
    const page = {
        rows, last: seasons.length ? Math.max(...seasons) : s,
        first: numbered.length ? numbered[0].jp : null, end: numbered.length ? numbered[numbered.length - 1].jp : null,
        usable: rows.length > 0 && numbered.length * 2 >= rows.length,
    };
    cache.set(s, page);
    return page;
}

// TMDB and the apps count episodes the Japanese way (Detektiv Conan: one season, 1221 episodes). When the site gives
// those numbers, find the episode by them instead of by row: original number = first number of the requested
// season + episode - 1 (season 1 = absolute numbering). Later seasons are found by halving. Returns every row with
// that number in order (an episode split for German TV has two: part 1 and part 2), or null when the site gives no
// original numbers or the episode is not there, so the caller keeps its old way.
export async function originalNumberPath(base, link, season, episode) {
    if (!(season >= 1) || !(episode >= 1)) return null;
    const cache = new Map();
    const start = await seasonRows(base, link, season, cache);
    if (!start.usable || start.first == null) return null;
    const target = start.first + episode - 1;
    const hits = (page, s) => {
        const rows = page.rows.filter(r => r.jp === target);
        return rows.length ? rows.map(r => `${link}/staffel-${s}/episode-${r.ep}`) : null;
    };
    if (target <= start.end) return hits(start, season);
    let lo = season + 1, hi = start.last;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const page = await seasonRows(base, link, mid, cache);
        // numbers that start again in a later season are per season, not absolute: keep the old way
        if (!page.usable || page.first == null || page.first <= start.end) return null;
        if (target < page.first) hi = mid - 1;
        else if (target > page.end) lo = mid + 1;
        else return hits(page, mid);
    }
    return null;
}

// TMDB lists many anime as one season with absolute numbering (Re:ZERO S1 E78) where both sites split them into
// seasons (staffel-4/episode-12): walk the season pages from the requested one and subtract their episode counts.
// null when the episode is in the requested season after all, or past the last season.
export async function splitSeasonPath(base, link, season, episode) {
    for (let s = season; ; s++) {
        const html = await getText(`${base}${link}/staffel-${s}`).catch(() => '');
        const count = new Set(html.match(new RegExp(`${link}/staffel-${s}/episode-\\d+`, 'g'))).size;
        if (!count || (s === season && episode <= count)) return null;
        if (episode <= count) return `${link}/staffel-${s}/episode-${episode}`;
        episode -= count;
    }
}

// both sites' search misses many exact titles (s.to has "Dark" only on result page 3), so guess the slug and verify via IMDb id
export async function bySlug(base, prefix, meta) {
    if (!meta.imdbId) return null;
    for (const t of meta.titles) {
        const link = prefix + t.toLowerCase().replace(/['’]/g, '').replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
            .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const html = await getText(base + link).catch(() => '');
        if (html.includes(meta.imdbId)) return { link, title: t };
    }
    return null;
}
