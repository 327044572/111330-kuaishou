/**
 * 主页 / 搜索作品读取（浏览器版）
 *
 * 快手主页列表接口（/rest/v/profile/feed、/rest/v/search/feed、visionProfilePhotoList）
 * 都要求页面自己算的 __NS_hxfalcon 签名，服务端还会把签名和登录设备绑在一起，
 * 我们自己发的请求一律被当成未登录（result: 50）；主页作品的卡片又是
 * <div class="card-container">（点击走 Vue 弹播放层），整页没有 <a href="/short-video/...">。
 * 所以这里两头都不猜：打开快手自己的网页，自动往下滚，让页面自己去请求列表，
 * 我们在 document_start 把 fetch / XHR 旁路包一层（lib/net-hook.js），
 * 把页面自己那份带签名的响应取下来解析（photo.id / caption / coverUrl / photoUrl /
 * photoH265Url / manifest / atlas / pcursor / result）。
 *
 * 窗口就是插件自己的会话（persist:plugin_<id>），Cookie 和插件内登录共用：
 * 会话里没有票据时会把插件/账号的 Cookie 补进去；真的没登录才引导在这个窗口里扫码。
 * 窗口右下角有控制面板（开始滑动 / 停止滑动 / 完成读取），面板上的数字
 * 和最终交给插件的条数完全一致。
 */

'use strict';

const path = require('path');
const ks = require('./ks');
const { HOOK, READ_NET_JS } = require('./net-hook');

const HOME = 'https://www.kuaishou.com/';
const LIVE_HOME = 'https://live.kuaishou.com';
// 与宿主 Electron 实际 Chromium 主版本对齐，避免 User-Agent 与 Sec-CH-UA 主版本错配触发快手风控
const CHROME_VER = (process.versions && process.versions.chrome) ? String(process.versions.chrome) : '138.0.0.0';
const UA_DESKTOP = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VER} Safari/537.36`;
const SCROLL_WAIT = 1500;
const MAX_STAGNANT = 5;
const LOAD_TIMEOUT = 25000;
const MAX_RUN_MS = 10 * 60 * 1000;
// 一个都没读到时多等一会儿：用户可能正在窗口里登录，登录完点「开始滑动」就能接着读
const ZERO_WAIT_MS = 5 * 60 * 1000;
// 滚到底又连续几轮没新增时，不停下自动滑动、把面板交给用户点（点「开始滑动」还能再试）
const WAIT_USER_MS = 15 * 1000;
// 已清掉旧的登录、用户也在窗口里重新扫了码，快手还是不认：别让人对着窗口干等，到点就带着原因收工
const SESSION_REFUSED_WAIT_MS = 60 * 1000;
// 快手把「这个会话没登录 / 要先验证」记在 result 上（50、109、400002、2001），不靠页面文案猜；
// 判定统一放在 ks.feedGate，这里只按它的结果分「登录」和「验证」两种情况

let win = null;
let winPartition = '';
let winFresh = false; // 刚建出来的窗口还没加载过页面：这时候别去问 location.href，会一直等到第一次导航
let closing = false;
let queue = Promise.resolve();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 窗口代理方法返回的都是 Promise，调用失败也只能吞掉，不然会变成「未处理的 Promise 拒绝」 */
async function call(fn) {
  try { await fn(); } catch (e) { /* 窗口已关闭 / 页面跳转中都忽略 */ }
}

function quiet(value) {
  try { if (value && typeof value.catch === 'function') value.catch(() => {}); } catch (e) { /* 忽略 */ }
  return value;
}

/** 同一时间只跑一个读取任务，避免两个窗口抢同一份会话 */
function enqueue(fn) {
  const result = queue.then(fn, fn);
  queue = result.catch(() => {});
  return result;
}

/**
 * 页面快照：只拿作者名、头像、可见性、滚动位置，
 * 外加一层 DOM 链接兜底（快手现网没有 <a>，别的仿站/旧版页面上还有）。
 */
const SNAPSHOT_JS = `(function () {
  var out = [];
  var seen = {};
  var nodes = document.querySelectorAll('a[href*="/short-video/"]');
  for (var i = 0; i < nodes.length; i++) {
    var a = nodes[i];
    var m = String(a.getAttribute('href') || '').match(/\\/short-video\\/([0-9A-Za-z_-]+)/);
    if (!m || seen[m[1]]) continue;
    seen[m[1]] = 1;
    var img = a.querySelector('img');
    var text = String(a.innerText || a.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!text) {
      var card = a.closest('li');
      text = card ? String(card.innerText || '').replace(/\\s+/g, ' ').trim() : '';
    }
    var cover = '';
    if (img) {
      cover = String(img.currentSrc || img.getAttribute('data-src') || img.getAttribute('src') || '');
      if (/^data:/i.test(cover)) cover = String(img.getAttribute('data-src') || '');
    }
    out.push({ id: m[1], cover: cover, text: text.slice(0, 120) });
  }
  var nameEl = document.querySelector('[class*="user-name"], [class*="userName"], [class*="nickname"], [class*="profile-name"]');
  var avEl = document.querySelector('[class*="avatar"] img, header img');
  var body = document.body || document.documentElement;
  var pageTitle = String(document.title || '').replace(/\\s*[-–—|]\\s*快手.*$/, '').replace(/\\s+/g, ' ').trim();
  if (/^(快手|快手网页版|Kuaishou)?$/i.test(pageTitle)) pageTitle = '';
  var avatar = '';
  if (avEl) {
    avatar = String(avEl.currentSrc || avEl.getAttribute('src') || '');
    if (/logo|\\.svg(\\?|$)/i.test(avatar) || /^data:/i.test(avatar)) avatar = '';
  }
  // 快手现网主页不是整页滚动：document 高度等于窗口高度，作品列表在一个内层 div 里滚，
  // 所以滚动位置/底部判断都要看那个容器，不能只看 window.scrollY（一直是 0）
  var best = null;
  var bestGap = 0;
  try {
    var panel = document.getElementById('__ks_read_panel');
    var rootSet = [document.scrollingElement, document.documentElement, document.body];
    var pickBest = function (strict) {
      var chosen = null, maxGap = 0;
      var cands = rootSet.slice();
      var all = document.querySelectorAll('div,main,section,ul,article');
      for (var k = 0; k < all.length; k++) cands.push(all[k]);
      for (var n = 0; n < cands.length; n++) {
        var el = cands[n];
        if (!el) continue;
        if (panel && (el === panel || panel.contains(el))) continue;
        var gap = (el.scrollHeight || 0) - (el.clientHeight || 0);
        if (gap <= 0) continue;
        var isRoot = rootSet.indexOf(el) >= 0;
        if (strict) {
          var oy = '';
          try { oy = (window.getComputedStyle(el).overflowY || '').toLowerCase(); } catch (e2) {}
          if (isRoot) {
            if (oy === 'hidden') continue;
          } else {
            if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
            if ((el.clientHeight || 0) < 150 || (el.clientWidth || 0) < 150) continue;
          }
        }
        if (gap > maxGap) { maxGap = gap; chosen = el; }
      }
      return { el: chosen, gap: maxGap };
    };
    var picked = pickBest(true);
    if (!picked.el) picked = pickBest(false);
    best = picked.el;
    bestGap = picked.gap;
  } catch (e) { /* 忽略 */ }
  return {
    items: out,
    name: (nameEl ? String(nameEl.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80) : '') || pageTitle.slice(0, 80),
    avatar: avatar,
    visible: document.visibilityState === 'visible',
    scrollY: best ? (best.scrollTop || 0) : (window.scrollY || 0),
    viewHeight: best ? (best.clientHeight || 0) : (window.innerHeight || 0),
    height: best ? (best.scrollHeight || 0) : Math.max(body ? body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0),
    // 页面自己写的拦截提示（未登录 / 要滑块 / 服务器异常）：拿前 600 字判断，避免整页文案太长
    text: String((document.body && document.body.innerText) || '').replace(/\\s+/g, ' ').slice(0, 600),
    url: String(location.href || '')
  };
})()`;

/**
 * 往下滚一屏。快手主页是内层容器滚动（整页滚不动），
 * 所以先找「滚动空间最大」的元素滚它，再顺手滚一下 window，最后用最后一张卡片兜底。
 */
const SCROLL_JS = `(function () {
  function bestEl() {
    var best = null, bestGap = 0;
    try {
      var panel = document.getElementById('__ks_read_panel');
      var rootSet = [document.scrollingElement, document.documentElement, document.body];
      var pickBest = function (strict) {
        var chosen = null, maxGap = 0;
        var cands = rootSet.slice();
        var all = document.querySelectorAll('div,main,section,ul,article');
        for (var k = 0; k < all.length; k++) cands.push(all[k]);
        for (var n = 0; n < cands.length; n++) {
          var el = cands[n];
          if (!el) continue;
          if (panel && (el === panel || panel.contains(el))) continue;
          var gap = (el.scrollHeight || 0) - (el.clientHeight || 0);
          if (gap <= 0) continue;
          var isRoot = rootSet.indexOf(el) >= 0;
          if (strict) {
            var oy = '';
            try { oy = (window.getComputedStyle(el).overflowY || '').toLowerCase(); } catch (e2) {}
            if (isRoot) {
              if (oy === 'hidden') continue;
            } else {
              if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') continue;
              if ((el.clientHeight || 0) < 150 || (el.clientWidth || 0) < 150) continue;
            }
          }
          if (gap > maxGap) { maxGap = gap; chosen = el; }
        }
        return { el: chosen, gap: maxGap };
      };
      var picked = pickBest(true);
      if (!picked.el) picked = pickBest(false);
      best = picked.el;
      bestGap = picked.gap;
    } catch (e) { /* 忽略 */ }
    return { el: best, gap: bestGap };
  }
  var step = Math.round((window.innerHeight || 800) * 0.9);
  var b = bestEl();
  var moved = 0;
  if (b.el && b.gap > 40) {
    var before = b.el.scrollTop || 0;
    b.el.scrollTop = Math.min(b.el.scrollHeight || 0, before + step);
    moved = (b.el.scrollTop || 0) - before;
  }
  try { window.scrollBy(0, step); } catch (e) { /* 忽略 */ }
  // 有些列表是 IntersectionObserver 看着最后一张卡片：滚不动就把它滚进视野
  if (moved <= 0) {
    try {
      var panel2 = document.getElementById('__ks_read_panel');
      var cards = document.querySelectorAll('[class*="card"], li, article');
      for (var ci = cards.length - 1; ci >= 0; ci--) {
        var c = cards[ci];
        if (!c || (panel2 && (c === panel2 || panel2.contains(c)))) continue;
        if (c.scrollIntoView) { c.scrollIntoView({ block: 'end' }); break; }
      }
    } catch (e) { /* 忽略 */ }
  }
  return { moved: moved, top: b.el ? Math.round(b.el.scrollTop || 0) : 0, gap: b.gap };
})()`;

/** 右下角的控制面板：数字 + 开始滑动 / 停止滑动 / 完成读取 */
function panelJs(info) {
  const i = info || {};
  const count = Math.max(0, Number(i.count) || 0);
  const auto = i.auto !== false;
  const ended = !!i.ended;
  const hint = String(i.hint || '');
  const title = String(i.title || '快手主页 · 读取工具');
  // 没结束的按钮一律全亮（之前「开始滑动」在自动滑动时是 0.45 透明，看着像禁用，用户点了以为没反应）
  const opacity = ended ? "'0.4'" : "'1'";
  const cursor = ended ? "'default'" : "'pointer'";
  // 自动滑动中把「开始滑动」标成进行中，点它也会立刻再滚一屏，保证有可见反馈
  const startBg = auto ? "'#3f3f46'" : "'#16a34a'";
  const startText = auto ? '正在滑动…' : '开始滑动';
  const stopBg = auto ? "'#dc2626'" : "'#52525b'";
  return `(function () {
  var id = '__ks_read_panel';
  var el = document.getElementById(id);
  if (!el) {
    el = document.createElement('div');
    el.id = id;
    el.style.cssText = 'position:fixed;z-index:2147483647;right:16px;bottom:16px;width:212px;'
      + 'padding:12px 12px 10px;border-radius:12px;background:rgba(24,24,27,.93);color:#fff;'
      + 'font:13px/1.45 "Microsoft YaHei",sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.45)';
    el.innerHTML = '<div id="__ks_read_title" style="font-weight:600;margin-bottom:4px">快手主页 · 读取工具</div>'
      + '<div id="__ks_read_count" style="font-size:24px;font-weight:700;color:#ffd166;line-height:1.2">0</div>'
      + '<div id="__ks_read_hint" style="font-size:12px;opacity:.78;margin:4px 0 10px;min-height:34px"> </div>'
      + '<div style="display:flex;gap:8px;margin-bottom:8px">'
      + '<button id="__ks_btn_start" style="flex:1;padding:7px 0;border:0;border-radius:8px;background:#16a34a;color:#fff;font-size:13px;cursor:pointer">开始滑动</button>'
      + '<button id="__ks_btn_stop" style="flex:1;padding:7px 0;border:0;border-radius:8px;background:#52525b;color:#fff;font-size:13px;cursor:pointer">停止滑动</button>'
      + '</div>'
      + '<button id="__ks_btn_done" style="width:100%;padding:7px 0;border:0;border-radius:8px;background:#2563eb;color:#fff;font-size:13px;cursor:pointer">完成读取</button>';
    (document.body || document.documentElement).appendChild(el);
    document.getElementById('__ks_btn_start').onclick = function () { window.__ksPanelAction = 'start'; };
    document.getElementById('__ks_btn_stop').onclick = function () { window.__ksPanelAction = 'stop'; };
    document.getElementById('__ks_btn_done').onclick = function () { window.__ksPanelAction = 'done'; };
  }
  var ti = document.getElementById('__ks_read_title');
  var c = document.getElementById('__ks_read_count');
  var t = document.getElementById('__ks_read_hint');
  if (ti) ti.textContent = ${JSON.stringify(title)};
  if (c) c.textContent = ${JSON.stringify(String(count))};
  if (t) t.textContent = ${JSON.stringify(hint)};
  var bs = document.getElementById('__ks_btn_start');
  var bt = document.getElementById('__ks_btn_stop');
  var bd = document.getElementById('__ks_btn_done');
  // 读取已经结束（面板只是留在那儿看数量）就别再让按钮看着能点
  if (bs) {
    bs.disabled = ${ended ? 'true' : 'false'};
    bs.style.opacity = ${opacity};
    bs.style.cursor = ${cursor};
    bs.style.background = ${startBg};
    bs.textContent = ${JSON.stringify(startText)};
  }
  if (bt) {
    bt.disabled = ${ended ? 'true' : 'false'};
    bt.style.opacity = ${opacity};
    bt.style.cursor = ${cursor};
    bt.style.background = ${stopBg};
  }
  if (bd) { bd.disabled = ${ended ? 'true' : 'false'}; bd.style.opacity = ${opacity}; bd.style.cursor = ${cursor}; }
  return true;
})()`;
}

/** 读一次面板上按了哪个按钮，读到就清空，避免重复执行 */
const PANEL_ACTION_JS = `(function () {
  var a = window.__ksPanelAction || '';
  window.__ksPanelAction = '';
  return a;
})()`;

/**
 * 读一次页面 SSR 内嵌的 window.INIT_STATE（每加载一个新文档只读一次）：
 * 快手主页首屏作品或首屏拦截（result: 2 / 50 / 109 / 400002）可能直接嵌在 SSR 里、不走 fetch/XHR。
 */
const READ_INIT_STATE_JS = `(function () {
  if (window.__ksInitStateRead || !window.INIT_STATE || typeof window.INIT_STATE !== 'object') return null;
  window.__ksInitStateRead = true;
  var out = {};
  var keys = Object.keys(window.INIT_STATE);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    var v = window.INIT_STATE[k];
    if (!v || typeof v !== 'object') continue;
    var dec = '';
    for (var j = 0; j < k.length; j++) dec += String.fromCharCode(k.charCodeAt(j) - 1);
    var probe = /\\/rest\\/|\\/graphql/.test(k) ? k : dec;
    if (/\\/rest\\/(?:v\\/profile\\/(?:feed|get|user|otherUser)|n\\/feed\\/profile|v\\/search\\/feed)|\\/graphql/.test(probe)) {
      out[probe] = v;
    }
  }
  return Object.keys(out).length ? out : null;
})()`;

/**
 * 把快手页面自己的登录框点开（扫码登录）。
 * 实测未登录主页上点右上角「登录」会在同一页弹出二维码，登录完页面自己换登录态。
 * 已经有二维码/登录框开着就别再点（浏览器里点是真动作，不能重复乱点）。
 */
const OPEN_LOGIN_JS = `(function () {
  function textOf(el) { return String(el.innerText || el.textContent || '').replace(/\\s+/g, ''); }
  var open = document.querySelector('img[src*="qr"], img[src*="QR"], canvas, [class*="qrcode"], [class*="qr-code"], [class*="login-modal"], [class*="loginModal"], [class*="login-dialog"]');
  if (open) {
    var r0 = open.getBoundingClientRect();
    if (r0.width > 40 && r0.height > 40) return 'already';
  }
  var list = document.querySelectorAll('button, a, div, span');
  for (var i = 0; i < list.length; i++) {
    var t = textOf(list[i]);
    if (t !== '登录' && t !== '立即登录' && t !== '登录/注册') continue;
    var r = list[i].getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (getComputedStyle(list[i]).visibility === 'hidden') continue;
    list[i].click();
    return 'clicked';
  }
  return 'not-found';
})()`;

function pointOf(res, fallback) {
  const x = ks.imageUrl(res && res.cover);
  return x || fallback || '';
}

/** DOM 兜底收集的原始卡片 → 插件统一条目（媒体地址留空，下载时再取详情） */
function toItem(raw, userId, userName, avatar) {
  const id = String((raw && raw.id) || '').trim();
  if (!ks.validId(id)) return null;
  const rawText = ks.cleanText((raw && raw.text) || '', 120);
  const text = ks.isBlankText(rawText) ? '' : rawText;
  return {
    id,
    kind: 'video',
    url: `https://www.kuaishou.com/short-video/${id}`,
    title: text || String(id),
    caption: text,
    author: { id: String(userId), name: userName || '', avatar: ks.imageUrl(avatar || '') },
    cover: pointOf(raw),
    duration: 0,
    timestamp: 0,
    likes: 0,
    views: 0,
    media: { photoUrl: '', h265Url: '', reps: [], images: [], music: '' }
  };
}

function windowAlive() {
  return win && !win.isDestroyed();
}

async function ensureWindow(partition) {
  const want = String(partition || '');
  if (windowAlive() && winPartition === want) return win;
  if (windowAlive()) close();
  const { BrowserWindow } = require('electron');
  const options = {
    width: 1180,
    height: 860,
    title: '快手主页 · 自动读取中',
    autoHideMenuBar: true,
    // 页面被别的窗口挡住时也要继续跑页面自己的滚动加载和定时器
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      // 在 document_start 把网络旁路挂进页面主世界（见 lib/browse-preload.js）
      preload: path.join(__dirname, 'browse-preload.js')
    }
  };
  if (want) options.webPreferences.partition = want;
  win = new BrowserWindow(options);
  winPartition = want;
  winFresh = true;
  win.on('did-start-loading', () => { winFresh = false; });
  await call(() => win.webContents.setUserAgent(UA_DESKTOP));
  // 同一个会话分区在窗口被销毁后再建窗口会加载失败（实测 ERR_FAILED），所以点关闭按钮只隐藏，
  // 下次读取继续复用这个窗口；真的退出（close()）时才销毁。
  win.on('close', (e) => {
    if (closing) return;
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    quiet(win.hide());
  });
  win.on('closed', () => { win = null; winPartition = ''; });
  return win;
}

const LOGIN_PAGE_RE = /passport|login|signin|id\.kuaishou\.com/i;

/**
 * 会话里有没有快手网页端真正生效的登录票据（非空的 *_st）。
 * 不能只看 id.kuaishou.com 的 passToken：扫码登录时 passport 先种 passToken，
 * 再由回调把 kuaishou.server.web_st 种回 www.kuaishou.com；提前当成「已登录」去刷新主页
 * 会把登录回调打断，导致弹窗里看着登上了、实际网页端还是未登录、看不到作品。
 */
async function sessionHasTicket(partition, pageUrl) {
  if (!partition) return false;
  try {
    const { session } = require('electron');
    const ses = session.fromPartition(partition);
    const urls = [HOME, 'https://live.kuaishou.com/'];
    const here = String(pageUrl || '');
    if (/^https?:\/\//i.test(here) && !LOGIN_PAGE_RE.test(here)) urls.push(here);
    for (const url of urls) {
      const list = await ses.cookies.get({ url });
      if ((Array.isArray(list) ? list : []).some((c) => c && ks.isWebTicketName(c.name) && String(c.value || '').trim())) {
        return true;
      }
    }
  } catch (e) { /* 拿不到会话就按没登录 */ }
  return false;
}

/** 当前会话里快手的 userId（判断用户是不是在插件里换了账号） */
async function sessionUserId(ses) {
  try {
    const list = await ses.cookies.get({ url: HOME });
    const hit = (Array.isArray(list) ? list : []).find((c) => c && c.name === 'userId');
    return hit ? String(hit.value || '') : '';
  } catch (e) { return ''; }
}

/** 换账号时把旧账号的 Cookie 全清掉，否则旧票据会盖住新账号的登录 */
async function clearKsCookies(ses) {
  try {
    const list = await ses.cookies.get({});
    for (const c of Array.isArray(list) ? list : []) {
      const domain = String((c && c.domain) || '');
      if (domain !== 'kuaishou.com' && !/\.kuaishou\.com$/i.test(domain)) continue;
      const host = domain.replace(/^\./, '');
      const url = `https://${host}${c.path || '/'}`;
      try { await ses.cookies.remove(url, c.name); } catch (e) { /* 单条失败不影响其它 */ }
    }
  } catch (e) { /* 忽略 */ }
}

/**
 * 会话里没有快手登录票据时，把插件/账号的 Cookie 补进去。
 * 不能只看 userId：快手给访客也会发 userId，光有它会挡住真正的登录 Cookie 注入。
 * 也要写 domain，不然只在 www 上生效，页面自己还要读 did / kwfv1 这些；
 * 不能强制 httpOnly，页面 JS 要读它们来算签名。
 */
async function ensureCookies(partition, cookie) {
  if (!partition || !cookie) return;
  const cred = ks.loginFromCookie(cookie);
  if (!cred.ticket) return;
  const { session } = require('electron');
  const ses = session.fromPartition(partition);
  const map = ks.parseCookieHeader(cookie);
  const incomingUser = map.get('userId') || cred.userId || '';
  try {
    const has = await sessionHasTicket(partition);
    const hereUser = await sessionUserId(ses);
    if (has && (!incomingUser || !hereUser || hereUser === incomingUser)) return;
    if (has && hereUser && incomingUser && hereUser !== incomingUser) await clearKsCookies(ses);
    for (const [name, value] of map) {
      if (!name || !value) continue;
      try {
        await ses.cookies.set({
          url: HOME,
          name,
          value,
          domain: '.kuaishou.com',
          path: '/',
          secure: true,
          expirationDate: Math.floor(Date.now() / 1000) + 86400 * 7
        });
      } catch (e) { /* 单条失败不影响其它 */ }
    }
  } catch (e) { /* 拿不到会话就按匿名读 */ }
}

/**
 * 清掉窗口会话里快手的那份登录。
 * 快手把页面当未登录（列表接口 result 50/109、页面写着「快去登录」）而会话里又存着票据时，
 * 这份票据多半是从保持器账号或别处带过来的旧登录：留着它页面会「看着已登录」，登录框点开了也
 * 会被下一次按票据的重载关掉（用户看到的就是二维码闪一下就没了）。清掉后页面才是真正未登录，
 * 扫码登录出来的会话是干净的，列表才有可能读出来。
 */
async function purgeStaleLogin(partition) {
  if (!partition) return false;
  try {
    const { session } = require('electron');
    const ses = session.fromPartition(partition);
    await clearKsCookies(ses);
    // 同时清掉网页本地存储里的旧登录缓存，避免 SPA 仍按旧登录态渲染
    if (typeof ses.clearStorageData === 'function') {
      try { await ses.clearStorageData({ origin: 'https://www.kuaishou.com', storages: ['localstorage'] }); } catch (e) { /* 忽略 */ }
      try { await ses.clearStorageData({ origin: 'https://live.kuaishou.com', storages: ['localstorage'] }); } catch (e) { /* 忽略 */ }
    }
    return true;
  } catch (e) { return false; }
}

/**
 * 把窗口抬到最前面。窗口被隐藏过或被别的程序挡住时，Chromium 会把页面当成「不可见」，
 * 页面自己的滚动加载就不会跑（实测只移动了 scrollY，却不触发 scroll 事件），必须真的露出来。
 */
async function bringToFront(w) {
  if (!w || !windowAlive()) return;
  await call(() => w.setAlwaysOnTop(true));
  await call(() => w.show());
  await call(() => w.focus());
  await sleep(150);
  await call(() => w.setAlwaysOnTop(false));
}

/** 真实的页面网址：shim 的 getURL() 会把事件对象转成 "[object Object]"，只能用页面自己报 */
async function currentUrl(w) {
  if (!w || !windowAlive() || winFresh) return '';
  try {
    const here = await Promise.race([
      w.webContents.executeJavaScript('location.href', true),
      sleep(4000).then(() => '')
    ]);
    return String(here || '');
  } catch (e) { return ''; }
}

async function exec(w, code) {
  if (!w || !windowAlive()) return null;
  try {
    return await Promise.race([
      w.webContents.executeJavaScript(code, true),
      sleep(8000).then(() => null)
    ]);
  } catch (e) { return null; }
}

/** 打开（或重新打开）页面；页面自己取消加载不算错误 */
async function openPage(w, url) {
  let loaded = false;
  try {
    await Promise.race([w.loadURL(url).then(() => { loaded = true; }), sleep(LOAD_TIMEOUT)]);
  } catch (e) {
    if (e && /ERR_ABORTED/.test(String(e.message))) return false;
    throw new Error(`打不开快手页面：${(e && e.message) || e}`);
  }
  if (!loaded) throw new Error('快手页面加载超时，请检查网络后再试');
  return windowAlive();
}

/**
 * 打开页面、自动往下滚，从页面自己发出来的接口响应里收作品。
 * @param {object} options
 *   { userId, searchKey, maxItems, cookie, partition, onProgress, auto, maxRunMs, zeroWaitMs, roundWait, url }
 * @returns {Promise<{ userId, user, items, reachedEnd, userDone, loginNeeded, pcursor }>}
 */
function collect(options) {
  return enqueue(() => run(options));
}

function profileUrl(userId, base) {
  return `${String(base || HOME).replace(/\/$/, '')}/profile/${encodeURIComponent(userId)}`;
}

function liveProfileUrl(userId) {
  return `${LIVE_HOME}/profile/${encodeURIComponent(userId)}`;
}

/** 标准快手网页主页 eid 为 3x 开头的 15 位字母数字；自定义快手号（如 JY02181123）在 www.kuaishou.com/profile 易报服务器异常 */
function isStandardEid(id) {
  return /^3x[0-9a-z]{11,20}$/i.test(String(id || '').trim());
}

function searchUrl(key, base) {
  return `${String(base || HOME).replace(/\/$/, '')}/search/video?searchKey=${encodeURIComponent(key)}`;
}

async function run(options) {
  const o = options || {};
  const userId = String(o.userId || '').trim();
  const searchKey = String(o.searchKey || '').trim();
  const searchMode = !!searchKey || !!o.search;
  if (searchMode) {
    if (!searchKey) throw ks.invalid('搜索关键词不能为空');
  } else if (!ks.validId(userId)) {
    throw ks.invalid('快手号无效');
  }
  const max = Math.max(1, Number(o.maxItems) || 300);
  const onProgress = typeof o.onProgress === 'function' ? o.onProgress : () => {};
  const roundWait = Math.max(100, Number(o.roundWait) || SCROLL_WAIT);
  const maxRunMs = Math.max(3000, Number(o.maxRunMs) || MAX_RUN_MS);
  const zeroWaitMs = Math.max(0, Number.isFinite(Number(o.zeroWaitMs)) ? Number(o.zeroWaitMs) : ZERO_WAIT_MS);
  // 测试时把网页地址指到本机模拟服务（只接受本机 http 地址，见 main.js 的 testApiBase）
  const base = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(String(o.baseUrl || '')) ? String(o.baseUrl).replace(/\/$/, '') : HOME;
  let activePageUrl = String(o.url || (searchMode ? searchUrl(searchKey, base) : profileUrl(userId, base)));
  const pageUrl = activePageUrl;
  let switchedToLive = false;
  const panelTitle = searchMode ? '快手搜索 · 读取工具' : '快手主页 · 读取工具';
  const winTitle = searchMode ? '快手搜索 · 已读到' : '快手主页 · 已读到';

  const w = await ensureWindow(o.partition);
  await ensureCookies(o.partition, o.cookie);

  const items = [];
  const seen = new Set();
  let name = '';
  let avatar = '';
  let userInfo = null;
  let pcursor = '';
  let netReady = false;
  let reinjected = false;

  // 先看会话里有没有票据：有票据就别再触发「等 5 秒 → 重载」那套（那会把正在扫码的页面打断）
  let sessionLogin = await sessionHasTicket(o.partition, pageUrl);
  // 开始时就有票据：快手后面说「未登录」时，要判断这份票据已经不被接受（见 purgeStaleLogin）
  const ticketAtStart = sessionLogin;
  let purgedLogin = false; // 已经清掉过那份不被接受的登录
  let ticketAfterPurge = false; // 清掉后又出现了新票据 = 用户重新扫码登录过
  let loggedInInWindow = false; // 本次读取期间在窗口里完成了新的网页登录
  let lastFeedResult = null;
  let loginWallHits = 0; // 连续几轮看到「登录墙」文字
  let loginDenied = false;
  let captchaNeeded = false;
  let riskNeeded = false;
  let riskText = '';
  let sawFeedRecord = false;
  let loginTries = 0;
  let lastLoginTryAt = 0;
  let reloadedAfterLogin = false;
  let ticketCheckAt = Date.now();
  let reloadTries = 0;
  let lastReloadAt = 0;
  // 被明确挡下（滑块 / 服务器异常）时不用干等 5 分钟：给用户留出处理时间，然后就带着原因收工
  const captchaWaitMs = Math.min(zeroWaitMs, base === HOME ? 90 * 1000 : 8 * 1000);
  const riskWaitMs = Math.min(zeroWaitMs, base === HOME ? 45 * 1000 : 8 * 1000);

  // 先把窗口抬出来再加载：页面在隐藏窗口里出生时会被当成「不可见」，快手自己的滚动加载就不会跑
  await bringToFront(w);
  const here = await currentUrl(w);
  // 正在登录（passport / 扫码页）就别打断；其余情况重新加载一遍，拿一份干净的列表
  const onLoginPage = LOGIN_PAGE_RE.test(here);
  if (!onLoginPage) {
    const ok = await openPage(w, pageUrl);
    if (!ok) {
      return {
        userId,
        user: { id: userId, name: '', avatar: '' },
        items: [],
        reachedEnd: false,
        userDone: false,
        loginNeeded: !sessionLogin,
        captchaNeeded: false,
        pcursor: ''
      };
    }
  }
  await bringToFront(w);

  let stagnant = 0;
  let reachedEnd = false;
  let auto = o.auto !== false;
  let zeroSince = 0;
  let waitingSince = 0; // 滚到底没新增、停自动滑动等用户点按钮的时刻
  let titleCount = -1;
  let userDone = false;
  let lastRaiseAt = Date.now();
  const startedAt = Date.now();

  while (true) {
    if (!windowAlive()) break;
    if (Date.now() - startedAt > maxRunMs) break;

    // 1) 面板上的按钮
    let action = String(await exec(w, PANEL_ACTION_JS) || '');
    if (action === 'start') {
      auto = true;
      stagnant = 0;
      waitingSince = 0;
      // 点了就立刻滚一屏：不然要等下一轮才动，用户会觉得「点了没反应」
      await exec(w, SCROLL_JS);
    } else if (action === 'stop') {
      auto = false;
      waitingSince = 0;
    } else if (action === 'done') { userDone = true; break; }

    // 2) 取页面这一轮收到的接口响应
    let net = await exec(w, READ_NET_JS);
    if (!net || net.ready === false) {
      // preload 没挂上（极少数情况）：自己再注入一次；还没读到东西就重开一次页面，让请求落在钩子后面
      netReady = false;
      await exec(w, HOOK);
      if (!reinjected && !items.length) {
        reinjected = true;
        await call(() => openPage(w, pageUrl));
        continue;
      }
    } else {
      netReady = true;
    }

    let added = 0;
    const pushItem = (item) => {
      if (!item || items.length >= max) return false;
      const id = String(item.id || '');
      if (!id || seen.has(id)) return false;
      seen.add(id);
      items.push(item);
      return true;
    };

    const initRaw = await exec(w, READ_INIT_STATE_JS);
    const initDecoded = initRaw ? ks.decodeInitState(initRaw) : { feeds: [], users: [] };
    const initUsersTagged = initDecoded.users.map((r) => Object.assign({ fromInitState: true }, r));
    const feedRecords = (net && net.ready !== false && Array.isArray(net.feeds) ? net.feeds : []).concat(initDecoded.feeds);
    const userRecords = (net && net.ready !== false && Array.isArray(net.users) ? net.users : []).concat(initUsersTagged);

    if (feedRecords.length || userRecords.length) {
      let reloadedForPurge = false;
      for (const rec of feedRecords) {
        sawFeedRecord = true;
        const parsed = ks.feedFromPayload(rec && rec.body);
        if (parsed.result !== null) lastFeedResult = parsed.result;
        const gate = ks.feedGate(parsed.result);
        if (gate === 'login') {
          // 50 / 109 = 页面自己的签名请求被当成没登录：登录墙优先级高于 SSR 的 result:2 临时风控
          loginDenied = true;
          captchaNeeded = false;
          riskNeeded = false;
          if (!purgedLogin && ticketAtStart) {
            // 快手不认这份登录：先清掉它再让页面按未登录渲染，二维码才会稳定地留在窗口里
            purgedLogin = true;
            if (await purgeStaleLogin(o.partition)) {
              sessionLogin = false;
              reloadedAfterLogin = false;
              loginTries = 0;
              stagnant = 0;
              await call(() => openPage(w, activePageUrl));
              await bringToFront(w);
              reloadedForPurge = true;
              break;
            }
          }
          sessionLogin = false;
          reloadedAfterLogin = false;
        } else if (gate === 'verify') {
          captchaNeeded = true;
        } else if (gate === 'risk') {
          // 风控 / 操作太快：不是没登录，说「没登录」会把人带错方向
          if (!loginDenied) {
            riskNeeded = true;
            if (!riskText) riskText = String(rec && rec.body && (rec.body.error_msg || '') || '').slice(0, 40);
          }
        } else if (parsed.items.length) {
          loginDenied = false;
          captchaNeeded = false;
          riskNeeded = false;
          sessionLogin = true;
        }
        if (parsed.pcursor) pcursor = parsed.pcursor;
        if (parsed.pcursor === ks.NO_MORE) reachedEnd = true;
        for (const item of parsed.items) {
          if (pushItem(item)) added += 1;
        }
      }
      if (reloadedForPurge) continue;
      for (const rec of userRecords) {
        if (!items.length && rec && rec.body && rec.body.result !== undefined && rec.body.result !== null) {
          const uGate = ks.feedGate(rec.body.result);
          if (uGate === 'verify') captchaNeeded = true;
          else if (uGate === 'risk') {
            // SSR 内嵌的 /rest/v/profile/user 在未登录时常直接带 result:2，不应压过登录墙或误判成永久服务器异常
            if (!rec.fromInitState && !loginDenied) {
              riskNeeded = true;
              if (!riskText) riskText = String(rec.body.error_msg || '').slice(0, 40);
            }
          } else if (uGate === 'login') {
            loginDenied = true;
            riskNeeded = false;
            if (!purgedLogin && ticketAtStart) {
              purgedLogin = true;
              if (await purgeStaleLogin(o.partition)) {
                sessionLogin = false;
                reloadedAfterLogin = false;
                loginTries = 0;
                stagnant = 0;
                await call(() => openPage(w, activePageUrl));
                await bringToFront(w);
                reloadedForPurge = true;
                break;
              }
            }
            sessionLogin = false;
            reloadedAfterLogin = false;
          }
        }
        const u = ks.userFromPayload(rec && rec.body, userId);
        if (!u) continue;
        // /rest/v/profile/get 返回的是「当前登录的自己」，不是目标主页的作者：uid 对不上就别用
        if (u.uid && String(u.uid) !== String(userId)) continue;
        userInfo = u;
        if (u.name) name = u.name;
        if (u.avatar) avatar = u.avatar;
      }
      if (reloadedForPurge) continue;
    }

    // 3) 页面上的作者名/头像 + DOM 链接兜底
    const snap = await exec(w, SNAPSHOT_JS);
    if (snap) {
      if (!name && snap.name) name = snap.name;
      if (!avatar && snap.avatar) avatar = ks.imageUrl(snap.avatar);
      if (!searchMode) {
        for (const raw of Array.isArray(snap.items) ? snap.items : []) {
          if (items.length >= max) break;
          if (!raw || !raw.id || seen.has(raw.id)) continue;
          const item = toItem(raw, userId, name, avatar);
          if (pushItem(item)) added += 1;
        }
      }
    }

    // 3.5) 页面自己说了什么：整页被跳到滑块验证页、页面写着「快去登录吧」、或者只剩一句「服务器异常」
    //      只看接口的 result 不够 —— 快手经常整页跳走，页面文字才是用户真正看到的提示
    if (!items.length && snap) {
      const st = ks.pageState(snap.text, snap.url || '');
      // 登录墙要连续看到两轮才算数（页面水合前可能只是静态壳）
      loginWallHits = st.login ? loginWallHits + 1 : 0;
      if (st.captcha) {
        captchaNeeded = true;
        loginDenied = false;
        waitingSince = 0;
      } else if (st.risk) {
        riskNeeded = true;
        if (!riskText) riskText = st.riskText;
        waitingSince = 0;
      } else if (st.login) {
        // 页面明确说「登录后才能看」：会话里的票据可能是过期的，不能当成已登录
        loginDenied = true;
        sessionLogin = false;
        reloadedAfterLogin = false;
        loginTries = 0;
        waitingSince = 0;
        if (!purgedLogin && ticketAtStart && loginWallHits >= 2 && Date.now() - startedAt > 12000) {
          // 页面明摆着是登录墙、会话里却有票据：这份登录快手不认，清掉后让用户在这个窗口里扫码。
          // 页面文字可能只是尚未水合的静态壳，所以要多看两轮（并且过了 12 秒）才动手，免得清掉好登录
          purgedLogin = true;
          if (await purgeStaleLogin(o.partition)) {
            stagnant = 0;
            await call(() => openPage(w, pageUrl));
            await bringToFront(w);
            continue;
          }
        }
      }
    }

    // 3.6) 自定义快手号（非 3x... 的 eid，如 JY02181123）在 www.kuaishou.com/profile 常直接弹「服务器异常」黑屏；
    //      改走官方桌面分享实际跳转的 live.kuaishou.com/profile/<userId> 再读一次，可正常加载主页与作品接口。
    if (!items.length && !searchMode && base === HOME && !switchedToLive && riskNeeded && !captchaNeeded && !isStandardEid(userId)) {
      switchedToLive = true;
      riskNeeded = false;
      riskText = '';
      stagnant = 0;
      activePageUrl = liveProfileUrl(userId);
      await call(() => openPage(w, activePageUrl));
      await bringToFront(w);
      continue;
    }

    if (items.length >= max) { reachedEnd = false; break; }

    // 该给用户的提示已经确定了，别让人对着「正在读取」干等：等够时间就带着原因收工
    if (captchaNeeded && Date.now() - startedAt > captchaWaitMs) break;
    if (riskNeeded && !captchaNeeded && Date.now() - startedAt > riskWaitMs) break;
    // 在窗口里新扫过码（含清掉旧登录后重扫），快手还是不认这份新登录：别再干等，带着「登录没被接受」收工
    if (!items.length && (ticketAfterPurge || (loggedInInWindow && (loginDenied || !sessionLogin))) && Date.now() - startedAt > SESSION_REFUSED_WAIT_MS) break;
    // 页面自己说没有下一页了（pcursor: no_more），这一轮也没再收到新作品，就可以收工
    if (reachedEnd && !added && items.length) break;

    onProgress({ loaded: items.length, scrolling: auto, needLogin: loginDenied || !sessionLogin, mode: 'browser' });

    // 4) 窗口里登录后快手会把页面跳走（登录页 / 推荐页）：回到目标页才能读到列表
    //    注意：自定义快手号（如 JY02181123）可能被快手自动规范化到 /profile/3x...，只要在 /profile/ 下就不强行重载
    if (!items.length) {
      const hereNow = await currentUrl(w);
      const onTarget = hereNow && (searchMode
        ? hereNow.indexOf('/search/') >= 0
        : hereNow.indexOf('/profile/') >= 0);
      if (hereNow && !onTarget && !captchaNeeded && !LOGIN_PAGE_RE.test(hereNow) && reloadTries < 2 && Date.now() - lastReloadAt > 8000) {
        reloadTries += 1;
        lastReloadAt = Date.now();
        await call(() => openPage(w, pageUrl));
        continue;
      }
    }

    // 5) 会话里出现了网页端登录票据（*_st），且当前已经不在 passport/登录回调页：
    //    注意：如果一开始就带着旧票据（ticketAtStart）且还没清掉（!purgedLogin），
    //    不能把这份刚刚被拒的旧票据误认成「用户刚扫完的新登录」。
    if (!items.length && !sessionLogin && (!ticketAtStart || purgedLogin) && Date.now() - ticketCheckAt > 5000) {
      ticketCheckAt = Date.now();
      const hereNow = await currentUrl(w);
      if (!LOGIN_PAGE_RE.test(hereNow) && await sessionHasTicket(o.partition, hereNow)) {
        sessionLogin = true;
        loginDenied = false;
        loggedInInWindow = true;
        if (purgedLogin) ticketAfterPurge = true;
        loginTries = 0;
        stagnant = 0;
        if (!reloadedAfterLogin) {
          reloadedAfterLogin = true;
          await call(() => openPage(w, activePageUrl));
          await bringToFront(w);
        }
        continue;
      }
    }

    // 6) 真的没登录又没作品：把页面自己的登录框点开，用户扫码就行
    //    （页面正在要滑块验证时别点登录，那会把验证页盖掉）
    if (!items.length && !sessionLogin && !captchaNeeded && loginTries < 2 && Date.now() - lastLoginTryAt > 15000) {
      lastLoginTryAt = Date.now();
      const loginPush = String(await exec(w, OPEN_LOGIN_JS) || '');
      if (loginPush === 'clicked') loginTries += 1;
      else if (loginPush === 'already') loginTries = 2;
    }

    // 7) 自动滑动；点了「停止滑动」就把滚动交给用户
    if (auto) {
      if (!added) stagnant += 1; else stagnant = 0;
      // 窗口被别的程序挡住时页面是「不可见」，快手不会加载新作品：卡住就把窗口抬到前面
      if (snap && !snap.visible && stagnant >= 2 && Date.now() - lastRaiseAt > 15000) {
        lastRaiseAt = Date.now();
        await bringToFront(w);
      }
      const atBottom = snap ? (snap.scrollY + snap.viewHeight >= snap.height - 8) : false;
      // 一个都没读到时不算「到底」：大概率是没登录，等用户在窗口里登录，交给下面的等待时间处理
      if (items.length && stagnant >= MAX_STAGNANT && atBottom) {
        // 没检测到更多作品：别马上收工，先停下自动滚动，把面板上的按钮交给用户（还能点「开始滑动」再试）
        auto = false;
        waitingSince = Date.now();
      }
      if (auto) await exec(w, SCROLL_JS);
    }
    // 停在底部等用户操作：等到等不下去就按「完成读取」处理（滚到底了，就当读完了）
    if (waitingSince && Date.now() - waitingSince >= WAIT_USER_MS) {
      reachedEnd = true;
      break;
    }

    // 8) 一个都没读到：页面还在要登录就一直等（扫码、找手机都要时间，等到整个任务的上限）；
    //    登录已经生效、或者页面根本没提登录，才按 zeroWait 收工
    if (!items.length) {
      if (!zeroSince) zeroSince = Date.now();
      else if (sessionLogin && Date.now() - zeroSince >= zeroWaitMs) break;
    } else {
      zeroSince = 0;
    }

    // 9) 面板与窗口标题
    let hint;
    if (!items.length) {
      if (captchaNeeded) hint = '快手要求先完成安全验证（滑块）：在这个窗口里按页面提示验证，验证完会自动接着读取。';
      else if (riskNeeded) hint = '快手这次返回了「服务器异常 / 操作太快」：这是快手的临时限制，不是没登录，等 1–2 分钟再点一次。';
      else if (sessionLogin) hint = '已登录快手，正在等页面把作品列表加载出来…';
      else {
        hint = purgedLogin
          ? '这个窗口里原来的登录快手不认，已经清掉了：请点页面右上角「登录」扫码，登录后会自动接着读取。'
          : (loginTries > 0
            ? '这个窗口还没登录快手：登录框已经帮你点开，扫码后会自动重新读取。'
            : '这个窗口还没登录快手：点页面右上角「登录」扫码，登录完成后会自动重新读取。');
      }
      if (!netReady) hint = '没挂上网络监听，正在重试…';
    } else if (waitingSince) {
      hint = '滚动到底了，暂时没读到更多：可以点「开始滑动」再试，或点「完成读取」结束。';
    } else if (!auto) {
      hint = '已暂停自动滑动，可以自己往下滚；读够了点「完成读取」。';
    } else if (snap && !snap.visible) {
      hint = '窗口被别的程序挡住了，快手不会加载新作品：把窗口切到前面会自动继续。';
    } else {
      hint = `已自动往下读取（最多 ${max} 个），读完会自动结束。`;
    }
    await exec(w, panelJs({ count: items.length, auto, hint, title: panelTitle }));
    if (items.length !== titleCount) {
      titleCount = items.length;
      await call(() => w.setTitle(`${winTitle} ${items.length} 个`));
    }

    await sleep(roundWait);
  }

  const list = items.slice(0, max);
  // 作者信息最后统一补一次（作者名可能比作品晚到）
  for (const item of list) {
    if (!item.author) item.author = { id: String(userId), name: '', avatar: '' };
    if (!item.author.id) item.author.id = String(userId);
    if (!item.author.name) item.author.name = name || '';
    if (!item.author.avatar) item.author.avatar = ks.imageUrl(avatar || '');
  }
  const user = Object.assign(
    { id: userId, name: '', avatar: '', description: '', fans: 0, works: 0 },
    userInfo || {}
  );
  user.id = userId || user.id;
  user.name = user.name || name || (list[0] && list[0].author && list[0].author.name) || String(userId || '');
  // 主页头部接口不一定有（现网只给「自己」的 /rest/v/profile/get），头像从作品作者里补
  user.avatar = user.avatar || ks.imageUrl(avatar || '') || (list[0] && list[0].author && list[0].author.avatar) || '';

  // 收尾时把面板上的数字固定成最终交给插件的数量（中途 break 时面板会少算最后一屏）
  // 一个都没读到、而且页面连列表请求都没发（或被 50 挡下）时，不能当成「这个号没作品」：
  // 要让插件提示用户去登录，而不是把「代码 50」原样甩给用户
  const loginNeeded = !list.length && !riskNeeded && (!sessionLogin || !sawFeedRecord || captchaNeeded);
  // 在读取窗口里重新扫过码（含清掉旧登录后重扫），快手仍然不认这份新登录：要单独说出来，别让人以为「还没登录」
  const sessionRefused = !list.length && (ticketAfterPurge || (loggedInInWindow && (loginDenied || !sessionLogin))) && !captchaNeeded && !riskNeeded;
  // 已登录且快手正常返回 result: 1 但列表为空（例如主页无公开作品 / 私密主页）
  const emptyFeed = !list.length && sessionLogin && sawFeedRecord && lastFeedResult === 1 && !loginDenied && !captchaNeeded && !riskNeeded;
  let finalHint;
  if (list.length) {
    finalHint = `${userDone ? '已手动结束' : '读取完成'}：一共读到 ${list.length} 个作品，回到插件里勾选下载。`;
  } else if (captchaNeeded) {
    finalHint = '没有读到作品：快手要求先完成安全验证（滑块）。在这个窗口里按页面提示验证完，再回插件点一次「读取主页」。';
  } else if (riskNeeded) {
    finalHint = '没有读到作品：快手这次返回「服务器异常 / 操作太快」，这是快手的临时限制，不是没登录。等 1–2 分钟再点一次「读取主页」；如果一直这样，就在这个窗口里重新登录后再试。';
  } else if (sessionRefused) {
    finalHint = '没有读到作品：这个窗口里原来的登录快手不认，已经清掉让你重新扫了，快手还是没接受这份新登录。可以在这个窗口里再扫一次；一直这样就在插件里点「清除旧登录并重新登录」后再试。';
  } else if (sessionLogin && sawFeedRecord) {
    finalHint = '没有读到作品：登录状态是好的，但页面没给出作品列表。可以在这个窗口里手动往下滚看看，或回到插件再点一次。';
  } else if (purgedLogin) {
    finalHint = '没有读到作品：这个窗口里原来的登录快手不认，已经清掉了。点页面右上角「登录」扫码，登录后回到插件再点一次「读取主页」。';
  } else if (loginTries > 0) {
    finalHint = '没有读到作品：还没登录快手，登录框已经给你开着了。扫码登录后再回插件点一次。';
  } else {
    finalHint = '没有读到作品：这个窗口还没登录快手。点页面右上角登录，登录后回到插件再点一次。';
  }
  await exec(w, panelJs({ count: list.length, auto: false, ended: true, hint: finalHint, title: panelTitle }));
  await call(() => w.setTitle(`${winTitle} ${list.length} 个`));

  // 一个都没读到：窗口留着，让用户在里面登录或手动点「开始滑动」，然后再点一次读取
  if (!list.length) {
    await bringToFront(w);
  } else {
    // 读完先藏起来（不销毁，见 ensureWindow 的说明），下次读取复用同一个窗口
    if (windowAlive()) await call(() => w.hide());
  }

  return {
    userId,
    user,
    items: list,
    reachedEnd,
    userDone,
    loginNeeded,
    sessionRefused,
    purgedLogin,
    loggedInInWindow,
    emptyFeed,
    captchaNeeded: !!captchaNeeded && !list.length,
    riskNeeded: !!riskNeeded && !list.length,
    riskText,
    pcursor
  };
}

function close() {
  closing = true;
  if (windowAlive()) {
    try { win.destroy(); } catch (e) { /* 忽略 */ }
  }
  win = null;
  winPartition = '';
  closing = false;
}

/** 给测试用：拿到当前读取窗口，模拟点面板按钮 */
function currentWindow() {
  return windowAlive() ? win : null;
}

/** 只在窗口里打开一个链接，返回最终网址（短链接跳转兜底用） */
function resolveUrl(url, options) {
  return enqueue(async () => {
    const o = options || {};
    const target = String(url || '');
    if (!/^https?:\/\//i.test(target)) throw ks.invalid('链接无效');
    const w = await ensureWindow(o.partition);
    await bringToFront(w);
    await openPage(w, target);
    let here = '';
    for (let i = 0; i < 12; i++) {
      here = await currentUrl(w);
      if (here && here !== target && !/^about:/i.test(here)) break;
      await sleep(600);
    }
    return here || target;
  });
}

module.exports = { collect, close, toItem, currentWindow, resolveUrl };
