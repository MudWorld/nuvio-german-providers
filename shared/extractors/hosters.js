// Ports of the CloudStream core extractors GermanProviders relies on. Each: (url, referer) -> [{url, quality, headers}]
import { getJson, getText, postForm, postJson, UA, send, fileNames } from '../http.js';
import { fetchPage, jwplayer, origin, quality, scripts, unpack } from './util.js';

const CryptoJS = require('crypto-js');

function voeDecode(encoded) {
    let s = encoded.replace(/[a-zA-Z]/g, c => {
        const base = c <= 'Z' ? 65 : 97;
        return String.fromCharCode((c.charCodeAt(0) - base + 13) % 26 + base);
    });
    for (const p of ['@$', '^^', '~@', '%?', '*~', '!!', '#&']) s = s.split(p).join('_');
    s = atob(s.replace(/_/g, ''));
    s = s.split('').map(c => String.fromCharCode(c.charCodeAt(0) - 3)).reverse().join('');
    return JSON.parse(atob(s));
}

// VOE hides the player config in several ways; ported from AniWorld-Downloader (MIT, phoenixthrush et al.)
function voeData(html) {
    const blocks = html.match(/<script\b[^>]*\btype\s*=\s*["']application\/json["'][^>]*>[\s\S]*?<\/script>/gi) || [];
    for (const block of blocks) {
        let payload;
        try { payload = JSON.parse(block.replace(/^<script[^>]*>|<\/script>$/gi, '').trim()); } catch (e) { continue; }
        for (const encoded of Array.isArray(payload) ? payload : [payload]) {
            if (typeof encoded !== 'string') continue;
            try {
                const data = voeDecode(encoded);
                if (data && (data.source || data.direct_access_url)) return data;
            } catch (e) { /* not this one */ }
        }
    }
    const a168c = (html.match(/var a168c='([^']+)'/) || [])[1];
    if (a168c) {
        try {
            const data = voeDecode(a168c);
            if (data && data.source) return data;
        } catch (e) { /* next variant */ }
    }
    const hls = (html.match(/'hls': '([^']+)'/) || [])[1];
    return hls ? { source: hls } : null;
}

export async function voe(url, referer) {
    let html = await fetchPage(url, { Referer: referer || url });
    let data = voeData(html);
    if (!data) {
        // VOE rotates its embed domain: follow an /e/ link on any host or a plain location redirect
        const redirect = html.match(/['"](\s*https?:\/\/[^'"<>\s]+\/e\/[^'"<>\s]+)['"]/)
            || html.match(/(?:location\.href|window\.location(?:\.href)?)\s*=\s*['"](https?:\/\/[^'"<>\s]+)['"]/);
        if (redirect && redirect[1].trim() !== url) {
            url = redirect[1].trim();
            html = await fetchPage(url, { Referer: referer || url });
            data = voeData(html);
        }
    }
    if (!data) {
        const m3u8 = (html.match(/https?:\/\/[^\s'"<>]+?\.m3u8[^\s'"<>]*/) || [])[0];
        if (m3u8) data = { source: m3u8 };
    }
    if (!data) return [];
    const headers = { Referer: origin(url) + '/', Origin: origin(url) };
    const out = [];
    if (data.source) out.push({ url: data.source, quality: 'auto', headers });
    if (data.direct_access_url) out.push({ url: data.direct_access_url, quality: 'auto', headers: { Referer: url } });
    // "<title>Watch KonoSuba E01 GerSub AC3 720p BluRay x264-Fuuko - VOE | …" is the only place that tells dub from sub
    const file = (html.match(/<title>Watch ([^<|]*)/) || [])[1];
    if (file) for (const s of out) fileNames[s.url] = file;
    return out;
}

export async function dood(url) {
    const embed = url.replace('/d/', '/e/');
    const res = await send(embed, { headers: { 'User-Agent': UA } });
    const html = await res.text();
    const host = origin(res.url || embed);
    const pass = (html.match(/\/pass_md5\/[^']*/) || [])[0];
    if (!pass) return [];
    const prefix = await getText(host + pass, { headers: { Referer: res.url || embed } });
    let token = '';
    const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 10; i++) token += abc[Math.floor(Math.random() * abc.length)];
    const title = (html.match(/<title>([\s\S]*?)<\/title>/) || [])[1];
    return [{ url: `${prefix}${token}?token=${pass.split('/').pop()}&expiry=${Date.now()}`, quality: quality(title), headers: { Referer: host + '/' } }];
}

function aesDecrypt(cipherBytes, key, opts) {
    return CryptoJS.AES.decrypt(CryptoJS.lib.CipherParams.create({ ciphertext: cipherBytes }), key, opts);
}

export async function vidstack(url) {
    const hash = url.split('#').pop().split('/').pop();
    const enc = (await getText(`${origin(url)}/api/v1/video?id=${hash}`, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:134.0) Gecko/20100101 Firefox/134.0' },
    })).trim();
    const key = CryptoJS.enc.Utf8.parse('kiemtienmua911ca');
    for (const iv of ['1234567890oiuytr', '0123456789abcdef']) {
        try {
            const text = aesDecrypt(CryptoJS.enc.Hex.parse(enc), key, { iv: CryptoJS.enc.Utf8.parse(iv), mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7 })
                .toString(CryptoJS.enc.Latin1);
            const src = (text.match(/"source":"(.*?)"/) || [])[1];
            if (src) return [{ url: src.replace(/\\\//g, '/'), quality: 'auto', headers: { Referer: url, Origin: origin(url) } }];
        } catch (e) { /* wrong IV, try the next */ }
    }
    return [];
}

export async function supervideo(url) {
    const html = await fetchPage(url);
    return jwplayer(unpack(html) || '', url).map(s => Object.assign(s, { headers: { Referer: origin(url) + '/' } }));
}

async function isValidHlsPlaylist(url, headers) {
    try {
        const res = await send(url, { headers: Object.assign({ 'User-Agent': UA }, headers) });
        if (!res.ok) return false;
        const text = await res.text();
        return text.trimStart().startsWith('#EXTM3U');
    } catch (e) {
        return false;
    }
}

export async function vidhidepro(url, referer) {
    const embed = url.replace(/\/(d|download|file|f)\//, '/v/');
    const html = await fetchPage(embed, { Referer: referer || embed });
    const script = unpack(html) || scripts(html).find(s => s.includes('sources:')) || '';
    const headers = { Referer: origin(embed) + '/', Origin: origin(embed) };
    const links = (script.match(/var\s+links\s*=\s*(\{[^}]+\})/) || [])[1];
    if (links) {
        try {
            const map = JSON.parse(links);
            const urls = ['hls4', 'hls3', 'hls2'].map(k => map[k]).filter(u => typeof u === 'string' && u)
                .map(u => (u.startsWith('/') ? origin(embed) + u : u));
            for (const u of urls) {
                if (await isValidHlsPlaylist(u, headers)) {
                    return [{ url: u, quality: 'auto', headers }];
                }
            }
        } catch (e) { /* fall back to the JWPlayer sources */ }
    }
    return jwplayer(script, embed).map(s => Object.assign(s, { headers }));
}

export async function streamwish(url, referer) {
    const embed = url.replace(/\/[fe]\//, '/');
    const html = await fetchPage(embed, { Referer: referer || embed });
    const script = unpack(html)
        || scripts(html).find(s => s.includes('jwplayer("vplayer").setup('))
        || scripts(html).find(s => s.includes('sources:')) || '';
    // CloudStream falls back to a WebView here; a JS plugin can't, so such pages yield nothing.
    return jwplayer(script, embed).map(s => Object.assign(s, { headers: { Referer: origin(embed) + '/', Origin: origin(embed) } }));
}

export async function mixdrop(url) {
    const html = await fetchPage(url.replace('/f/', '/e/'));
    const link = ((unpack(html) || html).match(/wurl.*?=.*?"(.*?)";/) || [])[1];
    // the CDN token is bound to the User-Agent that loaded the embed
    return link ? [{ url: link.startsWith('//') ? 'https:' + link : link, quality: 'auto', headers: { Referer: url, 'User-Agent': UA } }] : [];
}

const b64url = s => CryptoJS.enc.Base64.parse(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));

// Pure-JS AES-256-CTR for GCM payloads (avoids iOS CommonCrypto CCCryptorCreateWithMode(kCCModeGCM) SIGSEGV).
const AES_SBOX = new Uint8Array(256);
const AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36];
(function initAesSbox() {
    const exp = new Uint8Array(256);
    const log = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 256; i++) {
        exp[i] = x;
        log[x] = i;
        x = (x ^ ((x << 1) & 0xff) ^ (x & 0x80 ? 0x1b : 0)) & 0xff;
    }
    AES_SBOX[0] = 0x63;
    for (let i = 1; i < 256; i++) {
        let s = exp[(255 - log[i]) % 255];
        let y = s;
        for (let r = 0; r < 4; r++) {
            s = ((s << 1) | (s >>> 7)) & 0xff;
            y ^= s;
        }
        AES_SBOX[i] = (y ^ 0x63) & 0xff;
    }
})();

function aesXtime(a) { return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff; }

function aesExpandKey(key) {
    const nk = key.length >>> 2;
    const nr = nk + 6;
    const w = new Uint8Array(16 * (nr + 1));
    w.set(key);
    for (let i = nk; i < 4 * (nr + 1); i++) {
        let t0 = w[(i - 1) * 4], t1 = w[(i - 1) * 4 + 1], t2 = w[(i - 1) * 4 + 2], t3 = w[(i - 1) * 4 + 3];
        if (i % nk === 0) {
            const tmp = t0;
            t0 = AES_SBOX[t1] ^ AES_RCON[(i / nk) - 1];
            t1 = AES_SBOX[t2];
            t2 = AES_SBOX[t3];
            t3 = AES_SBOX[tmp];
        } else if (nk > 6 && i % nk === 4) {
            t0 = AES_SBOX[t0]; t1 = AES_SBOX[t1]; t2 = AES_SBOX[t2]; t3 = AES_SBOX[t3];
        }
        const p = (i - nk) * 4;
        w[i * 4] = w[p] ^ t0;
        w[i * 4 + 1] = w[p + 1] ^ t1;
        w[i * 4 + 2] = w[p + 2] ^ t2;
        w[i * 4 + 3] = w[p + 3] ^ t3;
    }
    return { w, nr };
}

function aesEncryptBlock(block, ks) {
    const s = new Uint8Array(block);
    const w = ks.w;
    const nr = ks.nr;
    for (let i = 0; i < 16; i++) s[i] ^= w[i];
    for (let round = 1; round <= nr; round++) {
        for (let i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]];
        let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
        t = s[2]; s[2] = s[10]; s[10] = t;
        t = s[6]; s[6] = s[14]; s[14] = t;
        t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
        if (round !== nr) {
            for (let c = 0; c < 4; c++) {
                const i = c * 4;
                const a0 = s[i], a1 = s[i + 1], a2 = s[i + 2], a3 = s[i + 3];
                const u = a0 ^ a1 ^ a2 ^ a3;
                s[i] = a0 ^ u ^ aesXtime(a0 ^ a1);
                s[i + 1] = a1 ^ u ^ aesXtime(a1 ^ a2);
                s[i + 2] = a2 ^ u ^ aesXtime(a2 ^ a3);
                s[i + 3] = a3 ^ u ^ aesXtime(a3 ^ a0);
            }
        }
        const off = round * 16;
        for (let i = 0; i < 16; i++) s[i] ^= w[off + i];
    }
    return s;
}

function wordArrayToBytes(wa) {
    const out = new Uint8Array(wa.sigBytes);
    for (let i = 0; i < wa.sigBytes; i++) {
        out[i] = (wa.words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
    }
    return out;
}

function bytesToUtf8(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length;) {
        const b0 = bytes[i++];
        if (b0 < 0x80) {
            out += String.fromCharCode(b0);
        } else if ((b0 & 0xe0) === 0xc0) {
            out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f));
        } else if ((b0 & 0xf0) === 0xe0) {
            out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f));
        } else if ((b0 & 0xf8) === 0xf0) {
            let cp = ((b0 & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
            cp -= 0x10000;
            out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
        }
    }
    return out;
}

export function gcmDecrypt(key, ivText, payloadText) {
    const iv = b64url(ivText);
    const data = b64url(payloadText);
    if (iv.sigBytes !== 12 || data.sigBytes <= 16) return null;
    const keyBytes = wordArrayToBytes(key);
    const ivBytes = wordArrayToBytes(iv);
    const cipherLen = data.sigBytes - 16;
    const cipherBytes = wordArrayToBytes(data);
    const ks = aesExpandKey(keyBytes);
    const counter = new Uint8Array(16);
    counter.set(ivBytes, 0);
    const plain = new Uint8Array(cipherLen);
    let ctr = 2;
    for (let off = 0; off < cipherLen; off += 16) {
        counter[12] = (ctr >>> 24) & 0xff;
        counter[13] = (ctr >>> 16) & 0xff;
        counter[14] = (ctr >>> 8) & 0xff;
        counter[15] = ctr & 0xff;
        const stream = aesEncryptBlock(counter, ks);
        const n = Math.min(16, cipherLen - off);
        for (let j = 0; j < n; j++) plain[off + j] = cipherBytes[off + j] ^ stream[j];
        ctr++;
    }
    return JSON.parse(bytesToUtf8(plain));
}

// Filemoon/Byse player API: GET /api/videos/<code> -> encrypted playback; ported from AniWorld-Downloader (MIT)
export async function byse(url) {
    const code = (url.match(/\/[de]\/([a-zA-Z0-9]+)/) || [])[1];
    if (!code) return [];
    let playback;
    try {
        playback = (await getJson(`${origin(url)}/api/videos/${code}`, { headers: { 'User-Agent': UA, Referer: url } })).playback;
    } catch (e) {
        return [];
    }
    if (!playback || !Array.isArray(playback.key_parts)) return [];
    const parts = playback.key_parts.filter(Boolean).map(b64url);
    const join = (a, b) => CryptoJS.lib.WordArray.create().concat(a).concat(b);
    const keys = [];
    const version = parseInt(playback.version, 10);
    if (version > 0 && version <= parts.length) keys.push(join(parts[version - 1], parts[parts.length - version]));
    const halves = parts.filter(p => p.sigBytes === 16);
    if (halves.length === 2) keys.push(join(halves[0], halves[1]), join(halves[1], halves[0]));
    for (const key of keys.filter(k => k.sigBytes === 32)) {
        for (const [ivProp, payloadProp] of [['iv', 'payload'], ['iv2', 'payload2']]) {
            if (!playback[ivProp] || !playback[payloadProp]) continue;
            let data;
            try { data = gcmDecrypt(key, playback[ivProp], playback[payloadProp]); } catch (e) { continue; }
            if (!data) continue;
            const headers = { Referer: origin(url) + '/', Origin: origin(url) };
            const sources = Array.isArray(data.sources) ? data.sources.filter(s => s && s.url) : [];
            if (sources.length) {
                return sources.sort((a, b) => (b.height || 0) - (a.height || 0))
                    .map(s => ({ url: s.url, quality: s.height ? `${s.height}p` : quality(s.label), headers }));
            }
            const single = data.source || data.file;
            if (single) return [{ url: single, quality: 'auto', headers }];
        }
    }
    return [];
}

export async function filemoon(url, referer) {
    const api = await byse(url);
    if (api.length) return api;
    const headers = { Referer: url, 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'cross-site' };
    let html = await fetchPage(url, headers);
    const iframe = (html.match(/<iframe[^>]+src="([^"]+)"/) || [])[1];
    if (iframe) html = await fetchPage(iframe, Object.assign({}, headers, { 'Accept-Language': 'en-US,en;q=0.5' }));
    return jwplayer(unpack(html) || '', iframe || url).map(s => Object.assign(s, { headers: { Referer: origin(iframe || url) + '/' } }));
}

export async function vidoza(url) {
    const html = await fetchPage(url);
    const line = (html.match(/sourcesCode:\s*(\[[^\n]*\])/) || [])[1];
    if (!line) return [];
    try {
        return JSON.parse(line.replace(/"?(src|type|label|res)"?\s*:/g, '"$1":'))
            .map(s => ({ url: s.src, quality: quality(s.res || s.label), headers: { Referer: url } }));
    } catch (e) {
        const src = (html.match(/src:\s*"([^"]+)"/) || [])[1];
        return src ? [{ url: src, quality: 'auto', headers: { Referer: url } }] : [];
    }
}

export async function gupload(url) {
    const html = await fetchPage(url);
    const parts = (html.match(/var\s+_p\s*=\s*\[((?:\s*'[^']+'\s*,?)+)\]/) || [])[1];
    const config = (html.match(/var\s+_cfg\s*=\s*_dp\('([^']+)'\)/) || [])[1];
    if (!parts || !config || config.indexOf('~') < 0) return [];
    const key = (parts.match(/'([^']+)'/g) || []).map(p => p.slice(1, -1)).join('');
    if (!key) return [];
    const cipher = atob(config.slice(config.indexOf('~') + 1));
    let plain = '';
    for (let i = 0; i < cipher.length; i++) plain += String.fromCharCode(cipher.charCodeAt(i) ^ key.charCodeAt(i % key.length));
    const videoUrl = JSON.parse(plain).videoUrl;
    return typeof videoUrl === 'string' && videoUrl.startsWith('https')
        ? [{ url: videoUrl, quality: 'auto', headers: { Referer: origin(url) + '/' } }] : [];
}

// Vidmoly: the m3u8 sits in a plain "file:" next to an unrelated packed script; the CDN wants vidmoly.biz as Referer
export async function vidmoly(url) {
    const html = await fetchPage(url, { Referer: 'https://vidmoly.biz' });
    const file = (scripts(html).join('\n').match(/file\s*:\s*['"]([^'"]+?\.m3u8[^'"]*)['"]/) || [])[1];
    if (file) return [{ url: file, quality: 'auto', headers: { Referer: 'https://vidmoly.biz/', Origin: 'https://vidmoly.biz' } }];
    return jwplayer(scripts(html).find(s => s.includes('sources:')) || '', url)
        .map(s => Object.assign(s, { headers: { Referer: 'https://vidmoly.biz/', Origin: 'https://vidmoly.biz' } }));
}

export async function streamtape(url) {
    const html = await fetchPage(url);
    const line = (html.match(/botlink'\)\.innerHTML\s*=\s*([^\n;]+)/) || [])[1];
    if (!line) return [];
    // expression like: '//streamtape.com/get_video?id=' + ('xcdtoken=abc').substring(1).substring(2)
    const value = line.split('+').map(part => {
        let s = (part.match(/'([^']*)'/) || [])[1] || '';
        const re = /\.substring\((\d+)\)/g;
        let m;
        while ((m = re.exec(part))) s = s.substring(Number(m[1]));
        return s;
    }).join('');
    return value ? [{ url: `https:${value}&stream=1`, quality: 'auto', headers: { Referer: url } }] : [];
}

export async function lulustream(url, referer) {
    const html = await postForm(`${origin(url)}/dl`, { op: 'embed', file_code: url.split('/').pop(), auto: '1', referer: referer || '' });
    const script = scripts(html).find(s => s.includes('vplayer')) || '';
    return jwplayer(script, url).map(s => Object.assign(s, { headers: { Referer: origin(url) + '/' } }));
}

// Unknown host (these services rotate mirror domains constantly): recognise the player by its page
export async function sniff(url, referer) {
    const html = await fetchPage(url, { Referer: referer || url });
    if (html.includes('/pass_md5/')) return dood(url);
    if (/byse|filemoon|\/api\/videos\//i.test(html)) {
        const api = await byse(url);
        if (api.length) return api;
    }
    if (html.includes('var _cfg') && html.includes('_dp(')) return gupload(url);
    // Vidara (vidara.so, odysseusa.cc...): stream URL comes from POST /api/stream
    if (html.includes('"/api/stream"') && html.includes('filecode')) {
        const d = await getJson(origin(url) + '/api/stream', { method: 'POST', body: JSON.stringify({ filecode: url.split('/').filter(Boolean).pop(), device: 'web' }), headers: { 'Content-Type': 'application/json', Referer: url } });
        return d.streaming_url ? [{ url: d.streaming_url, quality: 'auto', headers: { Referer: origin(url) + '/' } }] : [];
    }
    // FireStream: signed URL from POST /api/videos/<slug>/resolve with the page's token blob
    const blob = (html.match(/id="token-blob"[^>]*>([^<]*)</) || [])[1];
    if (blob) {
        const d = await postJson(`${origin(url)}/api/videos/${url.split('?')[0].split('/').pop()}/resolve`, { blob: blob.trim() }, { headers: { Referer: url } });
        return d.signedVideoUrl ? [{ url: d.signedVideoUrl, quality: 'auto', headers: { Referer: origin(url) + '/', Origin: origin(url) } }] : [];
    }
    // Vidsonic: URL is hex-encoded (|-separated) and reversed
    const hex = (html.match(/_0x1 = '([0-9a-f|]+)'/) || [])[1];
    if (hex) {
        const s = hex.split('|').join('').replace(/../g, b => String.fromCharCode(parseInt(b, 16)));
        return [{ url: s.split('').reverse().join(''), quality: 'auto', headers: { Referer: origin(url) + '/' } }];
    }
    if (html.includes('application/json') && /window\.location\.href|voe/i.test(html)) return voe(url, referer);
    // VOE mirror stub that only redirects to the current VOE domain
    if (/window\.location\.href = 'https?:\/\/[^']+\/e\/\w+'/.test(html)) return voe(url, referer);
    if (html.includes('sourcesCode:')) return vidoza(url);
    if (html.includes("botlink').innerHTML")) return streamtape(url);
    // vidmoly ships an unrelated packed script next to its plain sources: setup
    let found = jwplayer(unpack(html) || '', url);
    if (!found.length) found = jwplayer(scripts(html).find(s => s.includes('sources:')) || '', url);
    // some CDNs (lulust.com's cdn-tnmr.org) bind the token to the page's User-Agent
    return found.map(s => Object.assign(s, { headers: { Referer: origin(url) + '/', Origin: origin(url), 'User-Agent': UA } }));
}
