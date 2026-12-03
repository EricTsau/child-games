/*
 * 離線用的 Service Worker
 * - 網頁、程式、圖片：有存過就直接用（不用等網路），沒存過才下載。
 * - 更新只下載「內容真的有變」的檔案：
 *   GitHub Pages 每次上線，所有檔案的 ETag／修改時間都會變（就算內容沒改），不能拿來判斷新版。
 *   所以上線前用 tools/make-versions.py 產生 versions.json（每個檔案內容的指紋，約 15 KB），
 *   這裡下載這份小清單，跟手機裡存的檔案比對指紋，只重新下載不一樣的檔案。
 *   打開首頁或遊戲時在背景比對（最多每 10 分鐘一次），首頁的「檢查更新」會馬上比對一次。
 * - 有檔案更新時留下「有新版」記號，首頁會顯示更新提示。
 * 新增遊戲不用改這個檔案：首頁會把遊戲清單傳過來預先下載。
 */
const VERSION = 'v4';
const CORE = 'core-' + VERSION;
const RUNTIME = 'runtime-' + VERSION;
const PRECACHE = [
  './',
  'index.html',
  'manifest.webmanifest',
  'assets/common.css',
  'assets/common.js',
  'assets/icons/icon.svg',
  'assets/icons/icon-192.png',
  'assets/icons/icon-512.png'
];
const SCOPE = self.registration.scope;
const VERSIONS_URL = new URL('versions.json', SCOPE).href;
// 「有新版」記號和「已確認的指紋」都存在快取裡（Service Worker 隨時可能被關掉，變數會不見）
const MARK = new URL('__updated', SCOPE).href;
const HASHES = new URL('__hashes', SCOPE).href;
const SYNC_GAP = 10 * 60 * 1000;

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CORE).then(c => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(async keys => {
        // 舊版存過的遊戲搬到新版，不用重新下載（之後比對指紋只更新有變的）
        const rt = await caches.open(RUNTIME);
        for (const k of keys.filter(k => k.startsWith('runtime-') && k !== RUNTIME)) {
          const old = await caches.open(k);
          for (const r of await old.keys()) {
            if (r.url === MARK || r.url === HASHES) continue;
            const res = await old.match(r);
            if (res) await rt.put(r, res);
          }
        }
        return Promise.all(keys.filter(k => k !== CORE && k !== RUNTIME).map(k => caches.delete(k)));
      })
      .then(() => self.clients.claim())
  );
});

// 先找更新過的版本，再找安裝時存的版本
async function lookup(request, opts) {
  const rt = await caches.open(RUNTIME);
  return (await rt.match(request, opts)) || (await caches.match(request, opts));
}
// 網頁一律用路徑（不含 ?xxx）當鑰匙存，避免同一頁存成好幾份
function pageKey(request) { return new URL(request.url).pathname; }

async function markUpdated() {
  const cache = await caches.open(RUNTIME);
  await cache.put(MARK, new Response(String(Date.now())));
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  list.forEach(c => c.postMessage({ type: 'updated' }));
}

/* ---------- 指紋比對 ---------- */
async function fingerprint(res) {
  const buf = await res.clone().arrayBuffer();
  const d = new Uint8Array(await crypto.subtle.digest('SHA-1', buf));
  let s = '';
  for (let i = 0; i < 5; i++) s += (d[i] < 16 ? '0' : '') + d[i].toString(16);
  return s;
}
// 快取網址 → 網站裡的檔案路徑（games/xx/ → games/xx/index.html）
function pathOf(url) {
  let u = url.split('#')[0].split('?')[0];
  if (u.indexOf(SCOPE) !== 0) return null;
  u = u.slice(SCOPE.length);
  if (u === '' || u.endsWith('/')) u += 'index.html';
  return decodeURIComponent(u);
}
async function readHashes(rt) {
  try { const r = await rt.match(HASHES); if (r) return await r.json(); } catch (e) { /* 壞掉就重算 */ }
  return { t: 0, files: {} };
}

let syncing = null;
// 下載 versions.json，跟存起來的檔案比對，只重新下載內容不一樣的檔案。
// 回傳 { changed, failed, checked }；沒有 versions.json（沒網路或舊網站）回傳 null。
function syncVersions(force) {
  if (syncing) return syncing;
  syncing = (async () => {
    const rt = await caches.open(RUNTIME);
    const known = await readHashes(rt);
    if (!force && Date.now() - known.t < SYNC_GAP) return { changed: 0, failed: 0, checked: 0, skipped: true };
    let man;
    try {
      const r = await fetch(VERSIONS_URL, { cache: 'no-store' });
      if (!r.ok) return null;
      man = await r.json();
    } catch (e) { return null; }
    const files = man.files || {};
    const reqs = new Map();
    for (const name of [CORE, RUNTIME]) {
      const c = await caches.open(name);
      for (const r of await c.keys()) if (r.url !== MARK && r.url !== HASHES && !reqs.has(r.url)) reqs.set(r.url, r);
    }
    let changed = 0, failed = 0, checked = 0;
    const work = async req => {
      const want = files[pathOf(req.url)];
      if (!want) return;
      checked++;
      if (known.files[req.url] === want) return;            // 上次確認過，內容沒變
      const old = (await rt.match(req)) || (await caches.match(req));
      if (old && (await fingerprint(old)) === want) { known.files[req.url] = want; return; }
      try {
        const res = await fetch(req.url, { cache: 'no-store' });
        if (!res.ok) { failed++; return; }
        const got = await fingerprint(res);
        await rt.put(req, res);
        changed++;
        // 網站的快取（CDN）有時候還沒換新：指紋對不上就不記，下次再比
        if (got === want) known.files[req.url] = want; else delete known.files[req.url];
      } catch (e) { failed++; }
    };
    const list = Array.from(reqs.values());
    // 同時最多 6 個，避免手機一次開太多連線
    for (let i = 0; i < list.length; i += 6) await Promise.all(list.slice(i, i + 6).map(work));
    known.t = failed ? 0 : Date.now();
    await rt.put(HASHES, new Response(JSON.stringify(known), { headers: { 'Content-Type': 'application/json' } }));
    if (changed) await markUpdated();
    return { changed, failed, checked };
  })().finally(() => { syncing = null; });
  return syncing;
}

/* ---------- 沒有 versions.json 時的舊方法：逐一下載比對內容 ---------- */
async function differs(oldRes, newRes) {
  const [x, y] = await Promise.all([oldRes.clone().arrayBuffer(), newRes.clone().arrayBuffer()]);
  if (x.byteLength !== y.byteLength) return true;
  const u = new Uint8Array(x), v = new Uint8Array(y);
  for (let i = 0; i < u.length; i++) if (u[i] !== v[i]) return true;
  return false;
}
async function revalidate(request, key) {
  try {
    const res = await fetch(request.url, { cache: 'no-cache' });
    if (!res || !res.ok) return;
    const old = await lookup(key);
    const changed = old ? await differs(old, res) : false;
    await (await caches.open(RUNTIME)).put(key, res);
    if (changed) await markUpdated();
  } catch (e) { /* 沒網路 */ }
}
// 背景更新：優先用指紋清單；拿不到清單才逐檔比對
function backgroundUpdate(request, key) {
  return syncVersions(false).then(r => { if (r === null) return revalidate(request, key); });
}

async function networkFirst(request, key) {
  const cache = await caches.open(RUNTIME);
  try {
    const res = await fetch(request);
    if (res && res.ok) cache.put(key, res.clone());
    return res;
  } catch (e) {
    const hit = (await lookup(request, { ignoreSearch: true })) || (await lookup('./'));
    if (hit) return hit;
    throw e;
  }
}

// 網頁：有存過就立刻用，背景比對指紋；網址帶 ?xxx 的也用同一份
async function navigate(event) {
  const req = event.request;
  const key = pageKey(req);
  const hit = await lookup(key);
  if (!hit) return networkFirst(req, key);
  event.waitUntil(backgroundUpdate(req, key));
  return hit;
}

// 程式和其他檔案：有存過就用，背景比對指紋；沒存過才等網路
async function cached(event) {
  const req = event.request;
  const hit = await lookup(req);
  if (hit) {
    event.waitUntil(backgroundUpdate(req, req));
    return hit;
  }
  try {
    const res = await fetch(req);
    if (res && res.ok) (await caches.open(RUNTIME)).put(req, res.clone());
    return res;
  } catch (e) { return Response.error(); }
}

// 很少改的大檔案（three.js、縮圖、圖示）：有存就直接用，有變的話由指紋比對更新
async function cacheFirst(request) {
  const hit = await lookup(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res && res.ok) (await caches.open(RUNTIME)).put(request, res.clone());
  return res;
}

const STATIC = /\/assets\/(vendor|thumbs|icons)\//;

self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.searchParams.has('__nocache') || url.href === MARK || url.href === HASHES || url.href === VERSIONS_URL) return;
  if (req.mode === 'navigate') event.respondWith(navigate(event));
  else if (STATIC.test(url.pathname)) event.respondWith(cacheFirst(req));
  else event.respondWith(cached(event));
});

// 拿不到 versions.json 時的「檢查更新」：把存起來的每個檔案重新下載比對
async function refreshAll() {
  const rt = await caches.open(RUNTIME);
  const keys = new Map();
  for (const name of [CORE, RUNTIME]) {
    const c = await caches.open(name);
    for (const r of await c.keys()) if (r.url !== MARK && r.url !== HASHES && !keys.has(r.url)) keys.set(r.url, r);
  }
  let changed = 0, failed = 0, checked = 0;
  const list = Array.from(keys.values());
  const work = async r => {
    try {
      const res = await fetch(r.url, { cache: 'no-cache' });
      if (!res.ok) { failed++; return; }
      const old = (await rt.match(r)) || (await caches.match(r));
      if (!old || await differs(old, res)) { changed++; await rt.put(r, res); }
      checked++;
    } catch (e) { failed++; }
  };
  for (let i = 0; i < list.length; i += 6) await Promise.all(list.slice(i, i + 6).map(work));
  return { changed, failed, checked };
}

self.addEventListener('message', event => {
  const data = event.data || {};
  // 首頁的「檢查更新」：馬上比對指紋，只下載有變的檔案
  if (data.type === 'refresh') {
    const port = event.ports && event.ports[0];
    event.waitUntil((async () => {
      let result;
      try { await self.registration.update(); } catch (e) { /* 沒網路 */ }
      try {
        result = await syncVersions(true);
        if (result === null) result = await refreshAll();
        await (await caches.open(RUNTIME)).delete(MARK);
      } catch (e) { result = { changed: 0, failed: 1, checked: 0 }; }
      if (port) port.postMessage(Object.assign({ type: 'refreshed' }, result));
    })());
    return;
  }
  // 首頁傳來要預先下載的檔案（所有遊戲），裝好後沒網路也能玩；只下載還沒存過的
  if (data.type !== 'warm' || !Array.isArray(data.urls)) return;
  event.waitUntil((async () => {
    const cache = await caches.open(RUNTIME);
    let done = 0;
    for (const url of data.urls) {
      try {
        if (!(await lookup(url))) {
          const res = await fetch(url);
          if (res.ok) await cache.put(url, res);
        }
      } catch (e) { /* 沒網路就之後再說 */ }
      done++;
    }
    if (event.source) event.source.postMessage({ type: 'warmed', count: done });
  })());
});
