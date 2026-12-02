import { getText, request, UA, send } from '../../shared/http.js';
import { score } from '../../shared/match.js';

export const SERIENSTREAM_BASES = ['https://serienstream.to', 'https://serienstream.cx', 'https://s.to'];

// Try the active base first, falling back through alternative mirrors on transport/5xx/challenge errors
export async function getSiteText(bases, state, pathOrFn, optsForBase) {
    const ordered = [state.base].concat(bases.filter(b => b !== state.base));
    let lastErr;
    for (const base of ordered) {
        const path = typeof pathOrFn === 'function' ? pathOrFn(base) : pathOrFn;
        const opts = typeof optsForBase === 'function' ? optsForBase(base) : optsForBase;
        try {
            const res = await request(base + path, opts);
            const html = await res.text();
            if (!html || /cf-turnstile|Just a moment|challenge-platform/i.test(html.slice(0, 4096))) {
                throw new Error(`blocked/empty ${base}${path}`);
            }
            state.base = base;
            return html;
        } catch (e) {
            lastErr = e;
        }
    }
    throw lastErr || new Error('all site domains failed');
}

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

// Episode numbers inside the season pages. Aniworld names the original (Japanese) number and the German one of
// each row ("Der Nebelkobold (1/2)[DE Episode 53] - The Mist Goblin Murder (1/2) [JP Episode 52]", older pages
// "[DE 01]" and "[Episode 22]"); Serienstream names the German one ("The Mist Goblin Legend Murder Case (1)
// [Episode 053]"). The German broadcast split some episodes in two, so the row numbers drift away from the
// original numbers that TMDB and the apps use (Detektiv Conan: one season, 1221 episodes).
const numberIn = (re, text) => { const m = re.exec(text); return m ? +m[1] : null; };
// since 12/2026: <tr class="episode-row" onclick="window.location='/anime/<slug>/staffel-1/episode-5'">; before: data-episode-season-id
export const ANIWORLD_ROWS = html => [
    ...html.matchAll(/class="episode-row[^"]*"[^>]*staffel-\d+\/episode-(\d+)'[\s\S]*?<\/tr>/g),
    ...html.matchAll(/data-episode-season-id="(\d+)"[\s\S]*?<\/tr>/g),
].map(m => ({
    ep: +m[1], num: numberIn(/\[(?:JP )?Episode (\d+)\]/, m[0]), de: numberIn(/\[DE (?:Episode )?(\d+)\]/, m[0]),
}));
export const SERIENSTREAM_ROWS = html => [...html.matchAll(/staffel-\d+\/episode-(\d+)'"\s*>[\s\S]*?<\/tr>/g)].map(m => ({
    ep: +m[1], num: numberIn(/\[Episode (\d+)\]/, m[0]),
}));

async function seasonRows(base, link, s, cache, parse) {
    if (cache.has(s)) return cache.get(s);
    const html = await getText(`${base}${link}/staffel-${s}`).catch(() => '');
    const rows = parse(html);
    const seasons = [...html.matchAll(new RegExp(`${link}/staffel-(\\d+)"`, 'g'))].map(x => +x[1]);
    const numbered = rows.filter(r => r.num != null);
    const page = {
        rows, last: seasons.length ? Math.max(...seasons) : s,
        first: numbered.length ? numbered[0].num : null, end: numbered.length ? numbered[numbered.length - 1].num : null,
        usable: rows.length > 0 && numbered.length * 2 >= rows.length,
    };
    cache.set(s, page);
    return page;
}

// The rows numbered [target], searched from [season] on (later seasons by halving). null when the pages carry no
// numbers, the numbers restart per season (then they are not absolute), or the episode is not there.
async function rowsNumbered(base, link, season, target, cache, parse) {
    const start = await seasonRows(base, link, season, cache, parse);
    if (!start.usable || start.first == null) return null;
    const hits = (page, s) => {
        const rows = page.rows.filter(r => r.num === target);
        return rows.length ? { season: s, rows } : null;
    };
    if (target <= start.end) return hits(start, season);
    let lo = season + 1, hi = start.last;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const page = await seasonRows(base, link, mid, cache, parse);
        if (!page.usable || page.first == null || page.first <= start.end) return null;
        if (target < page.first) hi = mid - 1;
        else if (target > page.end) lo = mid + 1;
        else return hits(page, mid);
    }
    return null;
}

// Aniworld: the rows of season [season] episode [episode] counted the original way (first number of the requested
// season + episode - 1; season 1 = absolute numbering). Every row in order (an episode split for German TV has two:
// part 1 and part 2), each { path, de } with its German number. null when the site gives no original numbers.
export async function originalNumberRows(base, link, season, episode) {
    if (!(season >= 1) || !(episode >= 1)) return null;
    const cache = new Map();
    const start = await seasonRows(base, link, season, cache, ANIWORLD_ROWS);
    if (!start.usable || start.first == null) return null;
    const found = await rowsNumbered(base, link, season, start.first + episode - 1, cache, ANIWORLD_ROWS);
    return found && found.rows.map(r => ({ path: `${link}/staffel-${found.season}/episode-${r.ep}`, de: r.de }));
}

export async function originalNumberPath(base, link, season, episode) {
    const rows = await originalNumberRows(base, link, season, episode);
    return rows && rows.map(r => r.path);
}

// Serienstream: the row with German number [de] (its "[Episode 053]"), searched over all seasons. Later seasons
// carry no such tag, but their rows go on counting the German way, so then count rows across seasons.
export async function germanNumberPath(base, link, de) {
    const found = await rowsNumbered(base, link, 1, de, new Map(), SERIENSTREAM_ROWS).catch(() => null);
    if (found) return `${link}/staffel-${found.season}/episode-${found.rows[0].ep}`;
    return (await splitSeasonPath(base, link, 1, de)) || `${link}/staffel-1/episode-${de}`;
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
