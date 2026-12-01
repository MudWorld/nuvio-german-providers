// WatchParty link store (sync.mudworld.space/v1/links): Aniworld and s.to show a captcha once one IP opened a few
// hoster links. Every link a device found is kept there for the whole family, and when a device hits the captcha it
// asks the captcha helper on the home PC (real Chrome) to fetch the links. All calls are awaited: Nuvio closes a
// plugin's runtime as soon as getStreams settles, and a request still running then can crash the app.
import { getJson, postJson } from './http.js';

const STORE = 'https://sync.mudworld.space/v1/links';
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function storedLinks(key) {
    try {
        const d = await getJson(`${STORE}?k=${encodeURIComponent(key)}`);
        return Array.isArray(d.links) ? d.links : [];
    } catch (e) {
        return [];
    }
}

export async function saveLinks(key, links) {
    if (!links.length) return;
    try { await postJson(STORE, { k: key, links }); } catch (e) { /* the store is a bonus */ }
}

export async function dropLink(key, embed) {
    try { await postJson(`${STORE}/bad`, { k: key, embed }); } catch (e) { /* ignore */ }
}

// ask the helper and wait for its answer (it opens the page in Chrome, which takes a few seconds)
export async function askHelper(keys, pages, maxMs = 20000) {
    try {
        await Promise.all(keys.map((k, i) => postJson(`${STORE}/wanted`, { k, page: pages[i] })));
    } catch (e) {
        return {};
    }
    const found = {};
    const until = Date.now() + maxMs;
    while (Date.now() < until && Object.keys(found).length < keys.length) {
        await sleep(2000);
        for (const k of keys) {
            if (found[k]) continue;
            const links = await storedLinks(k);
            if (links.length) found[k] = links;
        }
    }
    return found;
}
