/**
 * 快手下载：作品（视频、图集）、主播主页批量下载、关键词搜索；直播录制与开播自动录制。
 *
 * 下载走客户端下载中心，录制与合并用组件市场的 ffmpeg；登录态可以用保持器里的快手账号，
 * 也可以在插件里单独登录。快手要求安全验证或登录时只提示用户去验证 / 登录，不做任何绕过。
 */

'use strict';

const fs = require('fs');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const { UA } = require('./kit/main/http');
const ks = require('./lib/ks');
const browse = require('./lib/browse');
const { createDownloader, sanitizeItem, historyKey } = require('./lib/download');
const { createRecorder, createMonitor } = require('./lib/live');

const SETTINGS = {
  quality: 'best',
  codec: 'h264',
  nameTemplate: '{title}',
  saveCover: false,
  convertToJpg: true,
  atlasMusic: false,
  listSubdir: true,
  concurrency: 2,
  maxProfileItems: 300,
  skipDownloaded: true,
  watchClipboard: true,
  liveQuality: 'best',
  liveCodec: 'h264',
  liveSplitMinutes: 0,
  liveKeepParts: false,
  monitorEnabled: true,
  monitorInterval: 60,
  monitors: []
};

const COOKIE_URL = 'https://www.kuaishou.com/';
const MAX_TARGETS = 20;
const MAX_MONITORS = 50;
const MAX_DOWNLOAD_ITEMS = 1000;
const ITEM_CACHE_MAX = 5000;

/** 测试用：把快手的网页、直播、移动页接口都指到本机模拟服务（只接受本机 http 地址） */
function testApiBase() {
  const raw = String(process.env.ZCODE_KUAISHOU_API_BASE || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return u.origin;
  } catch (e) { /* ignore */ }
  return '';
}

function clamp(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

const state = {
  client: null,
  limiter: null,
  limiterSize: 0,
  downloader: null,
  recorder: null,
  monitor: null,
  items: new Map()
};

function client(app) {
  if (!state.client) {
    const base = testApiBase();
    state.client = new ks.KsClient({
      http: app.http,
      credentials: () => app.credentials(COOKIE_URL),
      webBase: base || undefined,
      liveBase: base || undefined,
      mobileBase: base || undefined,
      minGap: base ? 0 : undefined,
      pageGap: base ? 0 : undefined
    });
  }
  return state.client;
}

function prefs(app) {
  const s = app.settings.all();
  return Object.assign({}, s, {
    quality: ['best', '1080', '720', '540'].includes(String(s.quality)) ? String(s.quality) : 'best',
    codec: s.codec === 'hevc' ? 'hevc' : 'h264',
    liveQuality: ['best', 'high', 'standard'].includes(s.liveQuality) ? s.liveQuality : 'best',
    liveCodec: s.liveCodec === 'hevc' ? 'hevc' : 'h264',
    liveSplitMinutes: clamp(s.liveSplitMinutes, 0, 720, 0),
    maxProfileItems: clamp(s.maxProfileItems, 1, 5000, 300),
    convertToJpg: s.convertToJpg !== false
  });
}

function limit(app, fn) {
  const size = clamp(app.settings.get('concurrency'), 1, 5, 2);
  if (!state.limiter || state.limiterSize !== size) {
    state.limiter = util.createLimiter(size);
    state.limiterSize = size;
  }
  return state.limiter(fn);
}

/** 记住主进程解析出来的条目：下载时优先用这里的媒体地址，而不是页面传回来的 */
function remember(items) {
  for (const it of items || []) {
    if (!it || !it.id) continue;
    state.items.delete(it.id);
    state.items.set(it.id, it);
  }
  while (state.items.size > ITEM_CACHE_MAX) state.items.delete(state.items.keys().next().value);
  return items;
}

function downloadedMap(app) {
  const map = new Map();
  for (const h of app.history.list({ limit: 100000 })) {
    if (!h.key || !String(h.key).startsWith('ks:') || map.has(h.key)) continue;
    if (h.path && fs.existsSync(h.path)) map.set(h.key, h);
  }
  return map;
}

function markDownloaded(app, items) {
  const done = downloadedMap(app);
  for (const it of items) it.downloaded = done.has(historyKey(it));
  return items;
}

function userIdFrom(input) {
  const t = ks.parseUserInput(input);
  if (!t) throw util.userError('请输入快手主页链接、直播间链接或快手号');
  if (t.type === 'photo') throw util.userError('这是作品链接，请到「链接下载」页下载');
  return t;
}

async function resolveUserId(app, input, signal) {
  const t = userIdFrom(input);
  if (t.type === 'short') {
    let r = null;
    try {
      r = await client(app).resolveShort(t.url, { signal });
    } catch (err) {
      if (err && (err.code === 'ABORTED' || err.code === 'INVALID')) throw err;
      // 短链在接口层被挡住时，让浏览器打开它、看页面自己跳到哪儿
      r = await resolveShortInBrowser(app, t.url);
    }
    if (r.type === 'photo') throw util.userError('这是作品链接，请到「链接下载」页下载');
    return r.id;
  }
  return t.id;
}

/** 浏览器兜底：打开短链接，等它自己跳到作品 / 主页 / 直播间，再按网址分类 */
async function resolveShortInBrowser(app, url) {
  const finalUrl = await browse.resolveUrl(url, { partition: (app.ctx && app.ctx.partition) || '' });
  const t = ks.classifyUrl(finalUrl);
  if (!t) throw util.userError('短链接没有跳转到快手作品、主页或直播间，可能已经失效');
  return t;
}

/** 浏览器读取兜底：打开快手网页，页面自己的签名请求由插件旁路收下 */
async function browseRead(app, options, onProgress) {
  const o = options || {};
  const cred = await app.credentials(COOKIE_URL).catch(() => null);
  const res = await browse.collect({
    userId: o.userId,
    searchKey: o.searchKey,
    maxItems: o.maxItems,
    url: o.url,
    baseUrl: testApiBase(),
    cookie: cred && cred.cookie,
    partition: (app.ctx && app.ctx.partition) || '',
    onProgress: (x) => onProgress(Object.assign({ mode: 'browser' }, x || {}))
  });
  // 用户在读取窗口里扫码完成了新的快手登录：自动把账号来源切到「插件内登录」，
  // 防止下次读取时还沿用被快手拒掉的旧保持器账号并把这份新登录覆盖掉
  if (res && res.loggedInInWindow && app.settings.get('accountSource') !== 'plugin') {
    app.settings.patch({ accountSource: 'plugin' });
  }
  return res;
}

/** 浏览器兜底没读到作品时，把窗口里观察到的真实原因翻译给用户，不再把过时的接口代码 50 甩回去 */
function browseFailureError(res, err, actionLabel) {
  const action = actionLabel || '读取主页';
  if (res && res.sessionRefused) {
    return util.userError(`快手没接受这个读取窗口里的登录（扫码后也没被接受）：请在插件里点「清除旧登录并重新登录」，登录成功后再点一次「${action}」；如果一直这样，多半是快手对这个账号或网络做了临时限制，过一段时间再试`);
  }
  if (res && res.captchaNeeded) {
    return util.userError('快手这次要求先完成安全验证（滑块）：浏览器窗口已经打开了，按页面提示完成验证，之后会自动接着读取；也可以过几分钟再试');
  }
  // 旧登录被快手拒掉、已经在窗口里清掉了：不管用户是不是手动结束，都要说清下一步是重新扫码
  if (res && res.purgedLogin && !res.sessionRefused) {
    return util.userError(`快手的作品列表要登录才能看，而且这个窗口里原来的登录快手不认，已经清掉了：请在读取窗口里扫码登录，登录成功后再点一次「${action}」`);
  }
  if (res && res.riskNeeded) {
    const why = res.riskText ? `「${res.riskText}」` : '「服务器异常 / 操作太快」';
    return Object.assign(
      new Error(`快手这次返回了${why}：这是快手的临时限制，不是没登录。等 1–2 分钟再点一次「${action}」；如果一直这样，就在读取窗口里重新登录后再试`),
      { code: 'KS_RISK' }
    );
  }
  if (res && res.loginNeeded) {
    return util.userError(`快手的作品列表要登录才能看：浏览器窗口里的登录框已经弹出来了，扫码登录后再点一次「${action}」；如果窗口里看着已经是登录状态，点提示条里的「清除旧登录并重新登录」重登一次`);
  }
  if (res && res.emptyFeed) {
    return util.userError(`已登录快手，但快手没有返回作品列表（这个主页可能没有公开作品、已设为私密，或当前账号被快手限流），请在读取窗口里确认页面是否显示作品后再点一次「${action}」`);
  }
  return err;
}

// ---------------- 解析 ----------------

/**
 * 主页作品：先走接口；接口被签名/登录挡住（result:50 等）时，改成让快手网页自己打开主页、
 * 自动往下滚动，从页面里收集作品链接。
 */
async function readProfile(app, userId, options) {
  const o = options || {};
  const onProgress = typeof o.onProgress === 'function' ? o.onProgress : () => {};
  try {
    return await client(app).profileSource(userId, { maxItems: o.maxItems, onProgress });
  } catch (err) {
    if (err && (err.code === 'ABORTED' || err.code === 'INVALID')) throw err;
    let res = null;
    try {
      res = await browseRead(app, { userId, maxItems: o.maxItems }, onProgress);
    } catch (e) {
      if (e && e.code === 'ABORTED') throw e;
      console.error('[快手] 浏览器读取失败：', (e && (e.message || e)) || e);
      res = null;
    }
    if (!res || !res.items.length) {
      throw browseFailureError(res, err, '读取主页');
    }
    const name = res.user.name || userId;
    return {
      key: `profile:${userId}`,
      kind: 'profile',
      title: name,
      folder: name,
      cover: res.user.avatar || (res.items[0] && res.items[0].cover) || '',
      url: `https://www.kuaishou.com/profile/${userId}`,
      user: res.user,
      items: res.items,
      pcursor: '',
      done: !!(res.reachedEnd || res.userDone),
      truncated: false,
      mode: 'browser'
    };
  }
}

async function parse(app, payload) {
  const text = String((payload && payload.text) || '');
  const { targets, unknown } = ks.parseInput(text);
  const errors = unknown.slice(0, 10).map((input) => ({ input, message: '不是快手链接，已跳过' }));
  if (!targets.length) {
    if (!errors.length) throw util.userError('没有识别到快手链接，请粘贴作品、主页或直播间的链接（可以直接粘贴分享文案）');
    return { sources: [], errors };
  }
  if (targets.length > MAX_TARGETS) {
    errors.push({ input: '', message: `一次最多解析 ${MAX_TARGETS} 个链接，多出的 ${targets.length - MAX_TARGETS} 个已忽略` });
  }
  const p = prefs(app);
  const sources = [];
  for (const target of targets.slice(0, MAX_TARGETS)) {
    try {
      const onProgress = (x) => app.emit('parse-progress', Object.assign({ input: target.input }, x));
      // 短链接先在接口层展开；接口被挡（风控 / result 50）时让浏览器打开它，看最终落到哪
      let t = target;
      if (t.type === 'short') {
        try {
          t = Object.assign({ input: target.input }, await client(app).resolveShort(t.url));
        } catch (err) {
          if (err && (err.code === 'ABORTED' || err.code === 'INVALID')) throw err;
          t = Object.assign({ input: target.input }, await resolveShortInBrowser(app, target.url));
        }
      }
      const isProfile = t.type === 'profile' || t.type === 'user';
      const source = isProfile
        ? await readProfile(app, t.id, { maxItems: p.maxProfileItems, onProgress })
        : await client(app).resolve(t, { maxItems: p.maxProfileItems, onProgress });
      if (source.kind === 'live') {
        source.live = liveView(app, source.live);
      } else {
        remember(source.items);
        markDownloaded(app, source.items);
      }
      if (!sources.some((s) => s.key === source.key)) sources.push(source);
    } catch (err) {
      errors.push({ input: target.input, message: (err && err.message) || String(err), code: (err && err.code) || '' });
      if (err && (err.code === 'KS_CAPTCHA' || err.code === 'KS_RISK')) {
        const rest = targets.slice(targets.indexOf(target) + 1, MAX_TARGETS).length;
        if (rest) errors.push({ input: '', message: `快手暂时限制了访问，剩下的 ${rest} 个链接没有继续解析` });
        break;
      }
    }
  }
  return { sources, errors };
}

async function profile(app, payload) {
  const p = payload || {};
  const userId = p.userId && ks.validId(p.userId) ? String(p.userId) : await resolveUserId(app, p.input);
  const max = prefs(app).maxProfileItems;
  const onProgress = (x) => app.emit('parse-progress', Object.assign({ userId }, x));
  if (p.pcursor) {
    try {
      const more = await client(app).profileItems(userId, { pcursor: String(p.pcursor), maxItems: max, onProgress });
      remember(more.items);
      markDownloaded(app, more.items);
      return { userId, items: more.items, pcursor: more.pcursor, done: more.done, truncated: more.truncated };
    } catch (err) {
      if (err && (err.code === 'ABORTED' || err.code === 'INVALID')) throw err;
      // 接口层被签名/登录挡住：走浏览器读取兜底（会重新从主页开头收，界面按作品 id 去重）
      const source = await readProfile(app, userId, { maxItems: max, onProgress });
      remember(source.items);
      markDownloaded(app, source.items);
      return { userId, items: source.items, pcursor: '', done: true, truncated: false, mode: 'browser' };
    }
  }
  const source = await readProfile(app, userId, { maxItems: max, onProgress });
  remember(source.items);
  markDownloaded(app, source.items);
  return {
    userId,
    user: source.user,
    items: source.items,
    pcursor: source.pcursor,
    done: source.done,
    truncated: source.truncated
  };
}

async function search(app, payload) {
  const p = payload || {};
  const keyword = String(p.keyword || '');
  const onProgress = (x) => app.emit('parse-progress', Object.assign({ keyword }, x));
  let r = null;
  try {
    r = await client(app).search(keyword, { pcursor: p.pcursor, sessionId: p.sessionId });
  } catch (err) {
    if (err && (err.code === 'ABORTED' || err.code === 'INVALID')) throw err;
    // 搜索接口同样要页面签名：改用浏览器打开搜索页，收页面自己的请求
    let res = null;
    try {
      res = await browseRead(app, { searchKey: keyword, maxItems: 60 }, onProgress);
    } catch (e) {
      if (e && e.code === 'ABORTED') throw e;
      res = null;
    }
    if (!res || !res.items.length) {
      throw browseFailureError(res, err, '搜索');
    }
    r = { items: res.items, pcursor: '', sessionId: '', done: true, mode: 'browser' };
  }
  remember(r.items);
  markDownloaded(app, r.items);
  return r;
}

// ---------------- 下载 ----------------

function startDownloads(app, payload) {
  const p = payload || {};
  const raw = Array.isArray(p.items) ? p.items.slice(0, MAX_DOWNLOAD_ITEMS) : [];
  const list = raw.map((x) => {
    const id = x && ks.validId(x.id) ? String(x.id) : '';
    const item = (id && state.items.get(id)) || sanitizeItem(x);
    return item ? { item, folder: String((x && x.folder) || p.folder || '').trim() } : null;
  }).filter(Boolean);
  if (!list.length) throw util.userError('没有可以下载的作品');
  const options = prefs(app);
  const folderOf = (rawFolder) => (options.listSubdir && rawFolder ? util.sanitizeFilename(rawFolder, '快手', 80) : '');
  const done = options.skipDownloaded && !p.force ? downloadedMap(app) : new Map();
  const skipped = [];
  let started = 0;
  for (const { item, folder: rawFolder } of list) {
    const folder = folderOf(rawFolder);
    const prev = done.get(historyKey(item));
    if (prev) {
      skipped.push({ title: item.title, path: prev.path, item, folder: rawFolder });
      continue;
    }
    app.jobs.start({
      title: item.title,
      kind: item.kind === 'atlas' ? 'image' : 'video',
      source: item.url,
      cover: item.cover,
      meta: { key: historyKey(item), url: item.url, author: item.author.name },
      retry: { name: 'download', payload: { items: [Object.assign({}, item, { folder: rawFolder })], force: true } }
    }, (job) => limit(app, () => state.downloader.runItem(job, item, { prefs: options, folder })));
    started += 1;
  }
  return { started, skipped };
}

// ---------------- 直播 ----------------

function monitored(app, userId) {
  return (app.settings.get('monitors') || []).some((m) => m.userId === userId);
}

/** 给页面看的直播间信息（不含播放地址） */
function liveView(app, room) {
  const pick = ks.pickLiveStream(room, prefs(app));
  return {
    userId: room.userId,
    name: room.name,
    avatar: room.avatar,
    description: room.description,
    living: room.living,
    title: room.title,
    poster: room.poster,
    url: room.url,
    qualities: Array.from(new Set(room.streams.map((s) => s.label).filter(Boolean))),
    picked: room.living && pick ? pick.label : '',
    recording: state.recorder.isRecording(room.userId),
    monitored: monitored(app, room.userId)
  };
}

function saveMonitors(app, list) {
  app.settings.patch({ monitors: list.slice(0, MAX_MONITORS) });
  const snap = state.monitor.snapshot();
  app.emit('monitors', snap);
  return snap;
}

async function addMonitor(app, payload) {
  const userId = await resolveUserId(app, payload && payload.input);
  const list = (app.settings.get('monitors') || []).slice();
  if (list.some((m) => m.userId === userId)) throw util.userError('这个主播已经在监控列表里了');
  if (list.length >= MAX_MONITORS) throw util.userError(`最多监控 ${MAX_MONITORS} 个主播`);
  let name = String((payload && payload.name) || '').trim().slice(0, 80);
  let warning = '';
  // 页面从直播间卡片 / 主页里添加时已经有名字，不再多请求一次快手
  if (!name) {
    try {
      const room = await client(app).live(userId);
      name = room.name || name;
    } catch (err) {
      if (err && err.code === 'KS_NOT_FOUND') throw err;
      warning = `暂时没能读取直播间（${(err && err.message) || err}），已先加入列表，之后会自动重试`;
    }
  }
  list.push({ userId, name: name || userId, enabled: true, addedAt: Date.now() });
  return Object.assign(saveMonitors(app, list), { warning });
}

function updateMonitor(app, userId, patch) {
  const list = (app.settings.get('monitors') || []).map((m) => (m.userId === userId ? Object.assign({}, m, patch) : m));
  return saveMonitors(app, list);
}

// ---------------- 登录 ----------------

async function whoami(app) {
  const source = String(app.settings.get('accountSource') || 'none');
  try {
    const cred = await app.credentials(COOKIE_URL);
    const login = ks.loginFromCookie(cred && cred.cookie);
    if (!login.loggedIn) return { source, loggedIn: false, name: '' };
    let name = '';
    if (source !== 'none' && source !== 'plugin') {
      const st = await app.accountState();
      const acc = (st.accounts || []).find((a) => a.id === source);
      name = acc ? String(acc.name || acc.nickname || acc.username || '') : '';
    }
    return {
      source,
      loggedIn: true,
      name: name || `快手用户 ${login.userId}`,
      userId: login.userId,
      scope: login.scope,
      creatorOnly: !!login.creatorOnly,
      note: login.creatorOnly ? '仅检测到创作者端登录态（cp.kuaishou.com），搜索/主页作品列表需要消费端 www.kuaishou.com 登录态' : ''
    };
  } catch (err) {
    return { source, loggedIn: false, name: '', error: (err && err.message) || String(err) };
  }
}


module.exports = createApp({
  title: '快手下载',
  hosts: ['kuaishou.com'],
  tools: ['ffmpeg'],
  historyMax: 2000,
  settings: SETTINGS,
  login: {
    url: 'https://www.kuaishou.com/',
    cookieUrl: COOKIE_URL,
    width: 1100,
    height: 760,
    async check(app, cookie) {
      const st = ks.loginCheck(cookie);
      return { loggedIn: st.loggedIn, name: st.name };
    }
  },
  setup(app) {
    state.downloader = createDownloader({ app, util, client: () => client(app), ua: UA.desktop });
    state.recorder = createRecorder({
      app,
      util,
      client: () => client(app),
      prefs: () => prefs(app),
      emit: (type, data) => app.emit(type, data)
    });
    state.monitor = createMonitor({
      client: () => client(app),
      recorder: state.recorder,
      settings: () => app.settings.all(),
      rename: (userId, name) => updateMonitor(app, userId, { name: String(name).slice(0, 80) }),
      emit: (type, data) => app.emit(type, data)
    });

    app.handle('whoami', () => whoami(app));
    app.handle('parse', (p) => parse(app, p));
    app.handle('profile', (p) => profile(app, p));
    app.handle('search', (p) => search(app, p));
    app.handle('download', (p) => startDownloads(app, p));
    app.handle('downloaded', (p) => {
      const list = Array.isArray(p && p.items) ? p.items.slice(0, 5000) : [];
      const done = downloadedMap(app);
      return list
        .filter((x) => x && ks.validId(x.id))
        .filter((x) => done.has(historyKey({ id: String(x.id), kind: x.kind })))
        .map((x) => String(x.id));
    });
    app.handle('namingPreview', (p) => state.downloader.preview(p && p.nameTemplate));

    app.handle('live.check', async (p) => liveView(app, await client(app).live(await resolveUserId(app, p && p.input))));
    app.handle('live.start', async (p) => {
      const userId = p && ks.validId(p.userId) ? String(p.userId) : await resolveUserId(app, p && p.input);
      if (state.recorder.isRecording(userId)) return state.recorder.list().find((r) => r.userId === userId);
      return state.recorder.start(await client(app).live(userId));
    });
    app.handle('live.stop', (p) => ({ stopped: state.recorder.stop(p && p.userId) }));
    app.handle('live.list', () => ({ recordings: state.recorder.list(), leftovers: state.recorder.leftovers() }));
    app.handle('live.recover', (p) => state.recorder.recover(p && p.dir, p && p.stem));

    app.handle('monitors.get', () => state.monitor.snapshot());
    app.handle('monitors.add', (p) => addMonitor(app, p));
    app.handle('monitors.remove', (p) => {
      const userId = String((p && p.userId) || '');
      state.monitor.forget(userId);
      return saveMonitors(app, (app.settings.get('monitors') || []).filter((m) => m.userId !== userId));
    });
    app.handle('monitors.toggle', (p) => updateMonitor(app, String((p && p.userId) || ''), { enabled: !!(p && p.enabled) }));
    app.handle('monitors.check', () => state.monitor.round(true));

    state.monitor.start();
  },
  teardown() {
    try { browse.close(); } catch (e) { /* 忽略 */ }
    if (state.monitor) state.monitor.dispose();
    if (state.recorder) state.recorder.dispose();
    state.client = null;
    state.limiter = null;
    state.limiterSize = 0;
    state.downloader = null;
    state.recorder = null;
    state.monitor = null;
    state.items.clear();
  }
});
