/**
 * Bingr Provider Plugin for Nuvio / Universal Streaming Architecture
 *
 * Implements high-speed parallel scraping across Bingr streaming providers
 * (Vidbolt, Cinezo/Punkflix, Flikhub, Filmu/Singularity, Vidy)
 * with dynamic real-time multi-audio detection and cross-server subtitle aggregation.
 *
 * Audio language is dynamically determined in real-time from media metadata,
 * stream properties, and source payloads (e.g. Japanese for anime, English for US films,
 * and Multi whenever multiple audio tracks are detected).
 */

const BASE_URL = 'https://bingr.one';
const TMDB_PROXY_URL = 'https://db.wecollege.net/3';

const DEFAULT_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    'Referer': BASE_URL + '/',
    'Origin': BASE_URL
};

// Dynamic language lookup dictionary
const LANGUAGE_MAP = {
    'en': { name: 'English', tag: 'ENG', code: 'en' },
    'eng': { name: 'English', tag: 'ENG', code: 'en' },
    'ja': { name: 'Japanese', tag: 'JPN', code: 'ja' },
    'jpn': { name: 'Japanese', tag: 'JPN', code: 'ja' },
    'ko': { name: 'Korean', tag: 'KOR', code: 'ko' },
    'kor': { name: 'Korean', tag: 'KOR', code: 'ko' },
    'es': { name: 'Spanish', tag: 'SPA', code: 'es' },
    'spa': { name: 'Spanish', tag: 'SPA', code: 'es' },
    'fr': { name: 'French', tag: 'FRA', code: 'fr' },
    'fra': { name: 'French', tag: 'FRA', code: 'fr' },
    'de': { name: 'German', tag: 'GER', code: 'de' },
    'ger': { name: 'German', tag: 'GER', code: 'de' },
    'it': { name: 'Italian', tag: 'ITA', code: 'it' },
    'ita': { name: 'Italian', tag: 'ITA', code: 'it' },
    'hi': { name: 'Hindi', tag: 'HIN', code: 'hi' },
    'hin': { name: 'Hindi', tag: 'HIN', code: 'hi' },
    'zh': { name: 'Chinese', tag: 'CHI', code: 'zh' },
    'chi': { name: 'Chinese', tag: 'CHI', code: 'zh' },
    'ru': { name: 'Russian', tag: 'RUS', code: 'ru' },
    'rus': { name: 'Russian', tag: 'RUS', code: 'ru' },
    'pt': { name: 'Portuguese', tag: 'POR', code: 'pt' },
    'por': { name: 'Portuguese', tag: 'POR', code: 'pt' },
    'ar': { name: 'Arabic', tag: 'ARA', code: 'ar' },
    'ara': { name: 'Arabic', tag: 'ARA', code: 'ar' },
    'multi': { name: 'Multi', tag: 'MULTI', code: 'multi' }
};

function getLanguageInfo(code) {
    if (!code) return { name: 'English', tag: 'ENG', code: 'en' };
    const lower = String(code).toLowerCase().trim();
    if (LANGUAGE_MAP[lower]) return LANGUAGE_MAP[lower];
    for (const k in LANGUAGE_MAP) {
        if (LANGUAGE_MAP[k].name.toLowerCase() === lower) {
            return LANGUAGE_MAP[k];
        }
    }
    return {
        name: lower.charAt(0).toUpperCase() + lower.slice(1),
        tag: lower.slice(0, 3).toUpperCase(),
        code: lower.slice(0, 2)
    };
}

async function fetchWithTimeout(url, options, timeoutMs) {
    timeoutMs = timeoutMs || 5000;
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var fetchOpts = controller ? Object.assign({}, options || {}, { signal: controller.signal }) : (options || {});
    var timer;
    var timeoutPromise = new Promise(function(_, reject) {
        timer = setTimeout(function() {
            if (controller) {
                try { controller.abort(); } catch (_) {}
            }
            reject(new Error('Request timeout (' + timeoutMs + 'ms)'));
        }, timeoutMs);
    });

    try {
        var res = await Promise.race([
            fetch(url, fetchOpts),
            timeoutPromise
        ]);
        clearTimeout(timer);
        return res;
    } catch (err) {
        clearTimeout(timer);
        throw err;
    }
}

/**
 * Resolves TMDB metadata dynamically in real-time.
 */
async function resolveMetadata(tmdbId, mediaType, extraArgs) {
    extraArgs = extraArgs || {};
    let title = extraArgs.title || extraArgs.name || '';
    let year = extraArgs.year || (extraArgs.releaseDate ? extraArgs.releaseDate.substring(0, 4) : '');
    let imdbId = extraArgs.imdbId || '';
    let totalSeasons = extraArgs.totalSeasons || '';
    let origLang = extraArgs.originalLanguage || extraArgs.original_language || '';
    let isAnime = mediaType === 'anime';

    if (!title || !year || !origLang) {
        try {
            const tmdbType = mediaType === 'movie' ? 'movie' : 'tv';
            const metaRes = await fetchWithTimeout(TMDB_PROXY_URL + '/' + tmdbType + '/' + tmdbId, {
                headers: DEFAULT_HEADERS
            }, 5000);
            if (metaRes.ok) {
                const meta = await metaRes.json();
                title = title || meta.title || meta.name || '';
                const relDate = meta.release_date || meta.first_air_date || '';
                year = year || (relDate ? relDate.substring(0, 4) : '');
                imdbId = imdbId || meta.imdb_id || (meta.external_ids ? meta.external_ids.imdb_id : '') || '';
                totalSeasons = totalSeasons || meta.number_of_seasons || '';
                origLang = origLang || meta.original_language || '';
                if (meta.genres && Array.isArray(meta.genres)) {
                    if (meta.genres.some(g => g.id === 16 || (g.name && g.name.toLowerCase() === 'animation'))) {
                        isAnime = true;
                    }
                }
                if (origLang === 'ja') isAnime = true;
            }
        } catch (e) {
            console.log('[Bingr] Metadata lookup fallback note: ' + e.message);
        }
    }

    return {
        title: title || ('Media ' + tmdbId),
        year: year ? String(year) : '2020',
        imdbId: imdbId || '',
        totalSeasons: totalSeasons ? String(totalSeasons) : '1',
        originalLanguage: origLang || (isAnime ? 'ja' : 'en'),
        isAnime: isAnime
    };
}

/**
 * Query Vidbolt provider endpoint across all partner servers (Orion, Callisto, Vega, Zephyr).
 */
async function queryVidbolt(tmdbId, mediaType, season, episode, meta, timeoutMs) {
    const streams = [];
    const subtitles = [];
    const headers = {
        'User-Agent': DEFAULT_HEADERS['User-Agent'],
        'Referer': 'https://vidbolt.xyz/'
    };

    let queryPath = 'id=' + encodeURIComponent(tmdbId);
    if (mediaType === 'movie') {
        queryPath = 'type=movie&' + queryPath;
    } else if (mediaType === 'anime') {
        queryPath = 'type=anime&' + queryPath + '&episode=' + (episode || 1);
    } else {
        queryPath = 'type=tv&' + queryPath + '&season=' + (season || 1) + '&episode=' + (episode || 1);
    }

    const vidboltServers = ['orion', 'callisto', 'vega', 'zephyr'];
    const seenUrls = new Set();

    const serverPromises = vidboltServers.map(async (srv) => {
        try {
            const res = await fetchWithTimeout('https://vidbolt.xyz/api/resolve?' + queryPath + '&only=' + srv, {
                headers
            }, timeoutMs || 4000);

            if (res.ok) {
                const data = await res.json();
                const streamObj = data.stream;
                if (streamObj && Array.isArray(streamObj.sources)) {
                    const serverName = streamObj.server ? (streamObj.server.charAt(0).toUpperCase() + streamObj.server.slice(1)) : (srv.charAt(0).toUpperCase() + srv.slice(1));

                    // Collect subtitles
                    if (Array.isArray(streamObj.subtitles)) {
                        for (let s of streamObj.subtitles) {
                            if (s && s.url) {
                                subtitles.push({
                                    url: s.url,
                                    language: s.lang || s.label || 'English',
                                    name: s.label || s.lang || 'English',
                                    headers
                                });
                            }
                        }
                    }

                    // Check if Vidbolt returned live action dubs for an anime target
                    if (meta.isAnime && meta.originalLanguage === 'ja') {
                        const hasJa = streamObj.sources.some(s => (s.language || '').toLowerCase().indexOf('jap') >= 0);
                        const hasLiveActionDubs = streamObj.sources.some(s => {
                            var l = (s.language || '').toLowerCase();
                            return l === 'hindi' || l === 'tamil' || l === 'telugu' || l === 'arabic';
                        });
                        if (!hasJa && hasLiveActionDubs && streamObj.sources.length >= 4) {
                            return;
                        }
                    }

                    // Check audio count across sources
                    const detectedLangs = new Set();
                    streamObj.sources.forEach(src => {
                        if (src.language) detectedLangs.add(src.language.toLowerCase());
                    });

                    for (let src of streamObj.sources) {
                        if (!src || !src.url || seenUrls.has(src.url)) continue;
                        seenUrls.add(src.url);

                        let isMulti = detectedLangs.size > 1;
                        let langInfo;

                        if (src.language) {
                            langInfo = getLanguageInfo(src.language);
                        } else if (isMulti) {
                            langInfo = { name: 'Multi', tag: 'MULTI', code: 'multi' };
                        } else {
                            langInfo = getLanguageInfo(meta.originalLanguage);
                        }

                        const qualityLabel = src.quality ? String(src.quality) : '1080p';
                        const isHls = src.kind === 'hls' || src.url.includes('.m3u8');

                        const isMovie = mediaType === 'movie';
                        const epTag = !isMovie ? ('S' + String(season || 1).padStart(2, '0') + 'E' + String(episode || 1).padStart(2, '0')) : '';
                        const titlePrefix = !isMovie ? (meta.title + ' ' + epTag) : (meta.title + (meta.year ? ' (' + meta.year + ')' : ''));

                        streams.push({
                            name: 'Bingr | Vidbolt - ' + serverName + ' • ' + langInfo.name + ' [' + langInfo.tag + '] (' + qualityLabel + ')',
                            title: titlePrefix + ' [' + langInfo.tag + '] - Vidbolt ' + serverName + ' [' + qualityLabel + ']',
                            url: src.url,
                            quality: qualityLabel,
                            size: isMovie ? '2.0 GB' : '750 MB',
                            type: isHls ? 'm3u8' : 'mp4',
                            format: isHls ? 'hls' : 'mp4',
                            provider: 'bingr',
                            language: langInfo.code,
                            headers
                        });
                    }
                }
            }
        } catch (err) {
            // ignore server error
        }
    });

    await Promise.allSettled(serverPromises);
    return { streams, subtitles };
}

/**
 * Query Cinezo / Punkflix (Jennifer) provider endpoint.
 */
async function queryPunkflix(tmdbId, mediaType, season, episode, meta, timeoutMs) {
    const streams = [];
    const subtitles = [];

    try {
        const headers = {
            'User-Agent': DEFAULT_HEADERS['User-Agent'],
            'Referer': 'https://player.cinezo.live/'
        };

        let url;
        if (mediaType === 'movie') {
            url = 'https://punkflix.net/movie/' + tmdbId + '.json';
        } else {
            url = 'https://punkflix.net/tv/' + tmdbId + '/' + (season || 1) + '/' + (episode || 1) + '.json';
        }

        const res = await fetchWithTimeout(url, { headers }, timeoutMs || 7000);

        if (res.ok) {
            const data = await res.json();

            // Extract subtitles
            if (Array.isArray(data.subtitles)) {
                for (let sub of data.subtitles) {
                    if (sub && sub.url) {
                        const langInfo = getLanguageInfo(sub.language || 'en');
                        subtitles.push({
                            url: sub.url,
                            language: langInfo.name,
                            name: sub.title ? (langInfo.name + ' (' + sub.title + ')') : langInfo.name,
                            headers
                        });
                    }
                }
            }

            // Real-time dynamic audio detection
            let isMulti = false;
            let audioLang = null;
            let multiTokens = [];

            if (Array.isArray(data.audio) && data.audio.length > 1) {
                isMulti = true;
                const distinctLangs = Array.from(new Set(data.audio.map(a => a.language).filter(l => l && l !== 'und')));
                multiTokens = distinctLangs.map(l => getLanguageInfo(l).tag);
            } else if (Array.isArray(data.audio) && data.audio.length === 1) {
                const aud = data.audio[0];
                if (aud.language && aud.language !== 'und') {
                    audioLang = aud.language;
                }
            }

            let langInfo;
            let tagString;
            if (isMulti) {
                langInfo = { name: 'Multi', tag: 'MULTI', code: 'multi' };
                tagString = multiTokens.length > 0 ? ('[MULTI] [' + multiTokens.join(' · ') + ']') : '[MULTI]';
            } else if (audioLang) {
                langInfo = getLanguageInfo(audioLang);
                tagString = '[' + langInfo.tag + ']';
            } else {
                langInfo = getLanguageInfo(meta.originalLanguage);
                tagString = '[' + langInfo.tag + ']';
            }

            const qualityLabel = (data.quality && data.quality.resolution) ? data.quality.resolution : '1080p';
            const isMovie = mediaType === 'movie';
            const epTag = !isMovie ? ('S' + String(season || 1).padStart(2, '0') + 'E' + String(episode || 1).padStart(2, '0')) : '';
            const titlePrefix = !isMovie ? (meta.title + ' ' + epTag) : (meta.title + (meta.year ? ' (' + meta.year + ')' : ''));

            // HLS stream
            if (data.stream && data.stream.hls) {
                streams.push({
                    name: 'Bingr | Cinezo - Jennifer • ' + langInfo.name + ' ' + tagString + ' (' + qualityLabel + ')',
                    title: titlePrefix + ' ' + tagString + ' - Cinezo Jennifer [' + qualityLabel + ']',
                    url: data.stream.hls,
                    quality: qualityLabel,
                    size: isMovie ? '2.0 GB' : '750 MB',
                    type: 'm3u8',
                    format: 'hls',
                    provider: 'bingr',
                    language: langInfo.code,
                    headers
                });
            }

            // Remux / direct file stream
            if (data.stream && (data.stream.remux || data.stream.original)) {
                const fileUrl = data.stream.remux || data.stream.original;
                streams.push({
                    name: 'Bingr | Cinezo - Direct • ' + langInfo.name + ' ' + tagString + ' (' + qualityLabel + ')',
                    title: titlePrefix + ' ' + tagString + ' - Cinezo Direct [' + qualityLabel + ']',
                    url: fileUrl,
                    quality: qualityLabel,
                    size: isMovie ? '2.2 GB' : '850 MB',
                    type: 'mp4',
                    format: 'mp4',
                    provider: 'bingr',
                    language: langInfo.code,
                    headers
                });
            }
        }
    } catch (err) {
        if (err.name !== 'AbortError') {
            console.log('[Bingr] Punkflix query error: ' + err.message);
        }
    }

    return { streams, subtitles };
}

/**
 * Query Cinezo / Flikhub (Berlin) provider endpoint.
 */
async function queryFlikhub(tmdbId, mediaType, season, episode, meta, timeoutMs) {
    const streams = [];
    const subtitles = [];

    try {
        const headers = {
            'User-Agent': DEFAULT_HEADERS['User-Agent'],
            'Referer': 'https://player.cinezo.live/'
        };

        let url;
        if (mediaType === 'movie') {
            url = 'https://proxy1.flikhub.net/movie?id=' + tmdbId + '&mode=json&sources=berlin&hevc=1';
        } else {
            url = 'https://proxy1.flikhub.net/tv?id=' + tmdbId + '&season=' + (season || 1) + '&episode=' + (episode || 1) + '&mode=json&sources=berlin&hevc=1';
        }

        const res = await fetchWithTimeout(url, { headers }, timeoutMs || 7000);

        if (res.ok) {
            const data = await res.json();

            // Extract subtitles
            if (Array.isArray(data.subtitles)) {
                for (let sub of data.subtitles) {
                    if (sub && sub.url) {
                        const langInfo = getLanguageInfo(sub.lang || sub.language || 'en');
                        subtitles.push({
                            url: sub.url,
                            language: langInfo.name,
                            name: sub.label || langInfo.name,
                            headers
                        });
                    }
                }
            }

            const langInfo = getLanguageInfo(meta.originalLanguage);

            const isMovie = mediaType === 'movie';
            const epTag = !isMovie ? ('S' + String(season || 1).padStart(2, '0') + 'E' + String(episode || 1).padStart(2, '0')) : '';
            const titlePrefix = !isMovie ? (meta.title + ' ' + epTag) : (meta.title + (meta.year ? ' (' + meta.year + ')' : ''));

            if (data.source && data.source.url) {
                streams.push({
                    name: 'Bingr | Flikhub - Berlin • ' + langInfo.name + ' [' + langInfo.tag + '] (1080p)',
                    title: titlePrefix + ' [' + langInfo.tag + '] - Flikhub Berlin [1080p]',
                    url: data.source.url,
                    quality: '1080p',
                    size: isMovie ? '2.0 GB' : '750 MB',
                    type: 'm3u8',
                    format: 'hls',
                    provider: 'bingr',
                    language: langInfo.code,
                    headers
                });
            }
        }
    } catch (err) {
        if (err.name !== 'AbortError') {
            console.log('[Bingr] Flikhub query error: ' + err.message);
        }
    }

    return { streams, subtitles };
}

/**
 * Query Filmu / Singularity provider endpoint.
 */
async function queryFilmu(tmdbId, mediaType, season, episode, meta, timeoutMs) {
    const streams = [];
    const subtitles = [];

    try {
        const headers = {
            'User-Agent': DEFAULT_HEADERS['User-Agent'],
            'Referer': 'https://embed.filmu.in/'
        };

        let url;
        if (mediaType === 'movie') {
            url = 'https://embed.filmu.in/api/singularity-movie?id=' + encodeURIComponent(tmdbId);
        } else {
            url = 'https://embed.filmu.in/api/singularity-tv?tmdb=' + encodeURIComponent(tmdbId) + '&s=' + (season || 1) + '&e=' + (episode || 1);
        }

        const res = await fetchWithTimeout(url, { headers }, timeoutMs || 7000);

        if (res.ok) {
            const data = await res.json();
            const langInfo = getLanguageInfo(meta.originalLanguage);

            const isMovie = mediaType === 'movie';
            const epTag = !isMovie ? ('S' + String(season || 1).padStart(2, '0') + 'E' + String(episode || 1).padStart(2, '0')) : '';
            const titlePrefix = !isMovie ? (meta.title + ' ' + epTag) : (meta.title + (meta.year ? ' (' + meta.year + ')' : ''));

            if (Array.isArray(data.sources)) {
                for (let s of data.sources) {
                    if (s && s.url) {
                        const qualityLabel = s.quality ? String(s.quality) : '1080p';
                        streams.push({
                            name: 'Bingr | Filmu - Singularity • ' + langInfo.name + ' [' + langInfo.tag + '] (' + qualityLabel + ')',
                            title: titlePrefix + ' [' + langInfo.tag + '] - Filmu Singularity [' + qualityLabel + ']',
                            url: s.url,
                            quality: qualityLabel,
                            size: isMovie ? '2.0 GB' : '750 MB',
                            type: 'm3u8',
                            format: 'hls',
                            provider: 'bingr',
                            language: langInfo.code,
                            headers
                        });
                    }
                }
            } else if (data.url) {
                const streamUrl = (data.multilingual && data.multilingual_url) ? data.multilingual_url : data.url;
                const isMulti = Boolean(data.multilingual);
                const streamLang = isMulti ? { name: 'Multi', tag: 'MULTI', code: 'multi' } : langInfo;
                const qualityLabel = data.quality ? String(data.quality) : '1080p';

                streams.push({
                    name: 'Bingr | Filmu - Singularity • ' + streamLang.name + ' [' + streamLang.tag + '] (' + qualityLabel + ')',
                    title: titlePrefix + ' [' + streamLang.tag + '] - Filmu Singularity [' + qualityLabel + ']',
                    url: streamUrl,
                    quality: qualityLabel,
                    size: isMovie ? '2.0 GB' : '750 MB',
                    type: 'm3u8',
                    format: 'hls',
                    provider: 'bingr',
                    language: streamLang.code,
                    headers
                });
            }
        }
    } catch (err) {
        if (err.name !== 'AbortError') {
            console.log('[Bingr] Filmu query error: ' + err.message);
        }
    }

    return { streams, subtitles };
}

/**
 * Main entry point for Nuvio Plugin Runtime.
 *
 * @param {string} tmdbId - TMDB ID
 * @param {string} mediaType - 'movie', 'tv', or 'anime'
 * @param {number} [season] - Season number for episodic content
 * @param {number} [episode] - Episode number for episodic content
 * @param {Object} [extraArgs] - Extra parameters (title, year, etc.)
 * @returns {Promise<Array<Object>>}
 */
async function getStreams(tmdbId, mediaType, season, episode, extraArgs) {
    var callArgs = (typeof globalThis !== 'undefined' && globalThis.__CALL_ARGS__) || {};
    extraArgs = Object.assign({}, callArgs, extraArgs || {});

    console.log('[Bingr] Fetching streams for ' + mediaType + ' ID: ' + tmdbId + ' (S:' + season + ' E:' + episode + ')');

    if (!tmdbId) {
        console.error('[Bingr] No tmdbId provided');
        return [];
    }

    try {
        const meta = await resolveMetadata(tmdbId, mediaType, extraArgs);
        console.log('[Bingr] Resolved metadata: "' + meta.title + '" (' + meta.year + '), Original Language: ' + meta.originalLanguage);

        // Query providers in parallel with safe individual timeouts
        const queryPromises = [
            queryVidbolt(tmdbId, mediaType, season, episode, meta, 6000),
            queryPunkflix(tmdbId, mediaType, season, episode, meta, 12000),
            queryFlikhub(tmdbId, mediaType, season, episode, meta, 6000),
            queryFilmu(tmdbId, mediaType, season, episode, meta, 6000)
        ];

        const queryResults = await Promise.allSettled(queryPromises);

        const allStreams = [];
        const masterSubsMap = new Map();

        for (let i = 0; i < queryResults.length; i++) {
            const res = queryResults[i];
            if (res.status === 'fulfilled' && res.value) {
                const { streams, subtitles } = res.value;

                if (Array.isArray(streams)) {
                    for (let s of streams) {
                        allStreams.push(s);
                    }
                }

                if (Array.isArray(subtitles)) {
                    for (let sub of subtitles) {
                        if (sub && sub.url && !masterSubsMap.has(sub.name + '_' + sub.url)) {
                            masterSubsMap.set(sub.name + '_' + sub.url, sub);
                        }
                    }
                }
            }
        }

        // Strict English-only filter for WatchParty: drop Hindi/Arabic/Tamil/Russian/etc. single-language streams
        // and drop broken hakunaymatata.com 403 links.
        const foreignTagRe = /\[(HIN|ARA|TAM|TEL|MAL|KAN|PUN|BEN|RUS|SPA|FRA|ITA|POR|TUR|KOR|CHI|JPN|IND|VIE|THA|POL|UKR)\]/i;
        const foreignWordRe = /\b(hindi|arabic|tamil|telugu|malayalam|kannada|punjabi|bengali|russian|spanish|french|italian|portuguese|turkish|korean|chinese|japanese|indonesian|vietnamese|thai|polish|ukrainian)\b/i;
        const englishRe = /\b(eng|english)\b/i;
        const seenFinalUrls = new Set();
        const filteredStreams = allStreams.filter(function (s) {
            if (!s || !s.url) return false;
            if (/^https?:\/\/bcdn4\.hakunaymatata\.com\//i.test(s.url)) return false;
            if (seenFinalUrls.has(s.url)) return false;
            var lang = String(s.language || '').toLowerCase();
            var label = String(s.name || '') + ' ' + String(s.title || '');
            if (lang === 'en') {
                seenFinalUrls.add(s.url);
                return true;
            }
            if (lang === 'multi') {
                if (englishRe.test(label) || (!foreignTagRe.test(label) && !foreignWordRe.test(label))) {
                    seenFinalUrls.add(s.url);
                    return true;
                }
                return false;
            }
            return false;
        });

        // Attach cross-server aggregated subtitles to all streams
        const aggregatedSubtitles = Array.from(masterSubsMap.values());
        if (aggregatedSubtitles.length > 0) {
            for (let stream of filteredStreams) {
                stream.subtitles = aggregatedSubtitles;
            }
        }

function getStreamRank(s) {
    var rank = 0;
    if (s.type === 'mp4' || s.format === 'mp4') rank += 50;
    var q = (s.quality || '').toLowerCase();
    if (q.indexOf('4k') >= 0 || q.indexOf('2160') >= 0) rank += 400;
    else if (q.indexOf('1080') >= 0) rank += 300;
    else if (q.indexOf('720') >= 0) rank += 200;
    else if (q.indexOf('480') >= 0) rank += 100;
    return rank;
}

        filteredStreams.sort(function (a, b) {
            return getStreamRank(b) - getStreamRank(a);
        });

        console.log('[Bingr] Total English streams discovered: ' + filteredStreams.length);
        return filteredStreams;
    } catch (globalErr) {
        console.error('[Bingr] Unexpected plugin error: ' + globalErr.message);
        return [];
    }
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { getStreams };
} else {
    globalThis.getStreams = getStreams;
}
/* WatchParty shared server stream cache (strictly :en:, movies + series) */
(function __wpAttachEnCache() {
    var __orig = (typeof module !== 'undefined' && module.exports && module.exports.getStreams) || (typeof getStreams === 'function' ? getStreams : null);
    if (typeof __orig !== 'function') return;
    var __SITE = "en_bingr", __TTL = 3600;
    var __ENDPOINT = 'https://sync.mudworld.space/v1/links/streams';
    var __UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
    function __fetchTimeout(url, opts, ms) {
        var ac = typeof AbortController === 'function' ? new AbortController() : null;
        var timer = null;
        var p = fetch(url, ac ? Object.assign({}, opts, { signal: ac.signal }) : opts);
        if (typeof setTimeout !== 'function') return p;
        return new Promise(function (resolve, reject) {
            timer = setTimeout(function () { if (ac) try { ac.abort(); } catch (_) {} reject(new Error('cache timeout')); }, ms);
            p.then(function (r) { clearTimeout(timer); resolve(r); }, function (e) { clearTimeout(timer); reject(e); });
        });
    }
    async function __wrapped(tmdbId, mediaType, season, episode) {
        var type = mediaType === 'movie' ? 'movie' : 'tv';
        var s = type === 'movie' ? 0 : (Number(season) || 0);
        var e = type === 'movie' ? 0 : (Number(episode) || 0);
        var key = __SITE + ':en:tmdb/' + type + '/' + tmdbId + '/' + s + '/' + e;
        try {
            var res = await __fetchTimeout(__ENDPOINT + '?k=' + encodeURIComponent(key), { headers: { 'User-Agent': __UA } }, 2500);
            if (res && res.ok) {
                var data = JSON.parse(await res.text());
                if (data && Array.isArray(data.streams) && data.streams.length) return data.streams;
            }
        } catch (_) {}
        var streams = (await __orig(tmdbId, mediaType, season, episode)) || [];
        if (Array.isArray(streams) && streams.length) {
            try {
                await __fetchTimeout(__ENDPOINT, {
                    method: 'POST',
                    headers: { 'User-Agent': __UA, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ k: key, ttl: __TTL, streams: streams.slice(0, 12) })
                }, 2500);
            } catch (_) {}
        }
        return streams;
    }
    if (typeof module !== 'undefined' && module.exports) module.exports.getStreams = __wrapped;
    if (typeof globalThis !== 'undefined' && globalThis.getStreams === __orig) globalThis.getStreams = __wrapped;
})();
