/**
 * 快手网页端数据：链接识别、作品详情、主页作品、搜索、直播间。
 *
 * 只用网页端公开的 GraphQL 接口和页面里下发的数据；登录态来自保持器账号或插件自己的登录窗口。
 * 快手要求验证码、登录或风控拦截时，只翻译成中文提示、引导用户去验证或登录，不做任何绕过。
 * http、credentials、sleep 都从外面传进来，测试里可以换成假的。
 */

'use strict';

const WEB_BASE = 'https://www.kuaishou.com';
const LIVE_BASE = 'https://live.kuaishou.com';
const MOBILE_BASE = 'https://v.m.chenzhongtech.com';

const DEVICE_COOKIE_TTL = 6 * 3600 * 1000;
const DEVICE_RETRY_MS = 30 * 1000;
const NO_MORE = 'no_more';
const MAX_SHORT_HOPS = 5;

const KS_HOSTS = ['kuaishou.com', 'chenzhongtech.com', 'gifshow.com', 'kuaishouapp.com'];
const SHORT_HOSTS = ['v.kuaishou.com', 'v.kuaishouapp.com'];
const ID_RE = /^[0-9A-Za-z_.-]{2,64}$/;
const URL_RE = /https?:\/\/[^\s"'<>，。！？、；：“”‘’（）【】《》]+/gi;

const MESSAGES = {
  KS_CAPTCHA: '快手要求先完成安全验证（滑块）。请在「账号」里登录快手，或点「打开快手完成验证」在弹出的页面里完成验证，然后再试',
  KS_LOGIN: '快手要求登录后才能查看。请在「账号」里选择已登录的快手账号，或在插件里登录快手',
  KS_RISK: '快手暂时拒绝了这次请求（风控）。未登录时很常见：请在「账号」里登录快手后再试，或者过几分钟再试',
  KS_SESSION: '这次请求被快手当成未登录（代码 50）：当前登录可能已经过期，或者快手没接受这个账号。请重新登录后再试',
  KS_CREATOR_ONLY: '当前快手账号只有创作者端（cp.kuaishou.com）登录态，缺少消费端 www.kuaishou.com 登录态（如 kuaishou.server.web_st / web_ph），无法读取搜索或主页作品列表。请在插件内登录 www.kuaishou.com 或切换到含消费端登录态的快手账号后再试',
  KS_BUSY: '快手这次返回了「服务器异常 / 操作太快」：这是快手的临时限制，不是没登录。等 1–2 分钟再点一次；如果一直这样，可以在读取窗口里重新登录后再试'
};
const SEARCH_LOGIN = '快手现在要登录后才能搜索。请在「账号」里选择已登录的快手账号，或在插件里登录快手';

// ---------------- GraphQL 查询 ----------------

// 列表（主页 / 搜索）里的作品是 PhotoEntity：manifest / videoResource 以 JSON 对象下发
const FEED_PHOTO = 'id duration caption likeCount viewCount realLikeCount coverUrl photoUrl photoH265Url timestamp manifest videoResource';
const FEED = `feeds { type author { id name headerUrl } photo { ... on PhotoEntity { ${FEED_PHOTO} } } }`;

const Q_DETAIL = 'query visionVideoDetail($photoId: String, $type: String, $page: String, $webPageArea: String) {'
  + ' visionVideoDetail(photoId: $photoId, type: $type, page: $page, webPageArea: $webPageArea) {'
  + ' status type author { id name headerUrl }'
  + ' photo { id duration caption likeCount viewCount realLikeCount coverUrl photoUrl photoH265Url timestamp'
  + ' manifest { adaptationSet { representation { id url backupUrl codecs height width avgBitrate qualityType qualityLabel } } } } } }';

const Q_PROFILE = 'query visionProfile($userId: String) { visionProfile(userId: $userId) {'
  + ' result userProfile { ownerCount { fan photo_public } profile { user_name user_id headurl user_text gender } } } }';

const Q_PROFILE_FEED = 'query visionProfilePhotoList($pcursor: String, $userId: String, $page: String, $webPageArea: String) {'
  + ` visionProfilePhotoList(pcursor: $pcursor, userId: $userId, page: $page, webPageArea: $webPageArea) { result pcursor ${FEED} } }`;

const Q_SEARCH = 'query visionSearchPhoto($keyword: String, $pcursor: String, $searchSessionId: String, $page: String, $webPageArea: String) {'
  + ' visionSearchPhoto(keyword: $keyword, pcursor: $pcursor, searchSessionId: $searchSessionId, page: $page, webPageArea: $webPageArea) {'
  + ` result pcursor searchSessionId ${FEED} } }`;

// ---------------- 小工具 ----------------

function ksError(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra || {});
}

function invalid(message) {
  return ksError('INVALID', message);
}

function resultError(code, extra) {
  const n = Number(code);
  if (n === 400002) return ksError('KS_CAPTCHA', MESSAGES.KS_CAPTCHA, Object.assign({ result: n }, extra));
  if (n === 109) return ksError('KS_LOGIN', MESSAGES.KS_LOGIN, { result: n });
  if (n === 2) return ksError('KS_RISK', MESSAGES.KS_RISK, { result: n });
  return ksError('KS_ERROR', `快手返回错误（代码 ${code}）`, { result: n });
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(ksError('ABORTED', '已取消'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(ksError('ABORTED', '已取消'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function hostIs(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

/** 快手的桌面网页站（没有 H5 的 /u/ 主页页）：www.kuaishou.com、kuaishou.com、gifshow.com 系 */
function isDesktopWeb(host) {
  return host === 'kuaishou.com' || host === 'www.kuaishou.com' || hostIs(host, 'gifshow.com');
}

function validId(value) {
  const s = String(value || '');
  return ID_RE.test(s) && s !== 'undefined' && s !== 'null';
}

function decodeSegment(s) {
  try {
    return decodeURIComponent(s);
  } catch (e) {
    return s;
  }
}

const ZERO_WIDTH_RE = /[\u200b\u200c\u2060\ufeff]+/g;

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 500);
}

function isBlankText(value) {
  return !String(value == null ? '' : value).replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff\s]+/g, '');
}

function captionOf(photo, extra) {
  const p = photo && typeof photo === 'object' ? photo : {};
  const e = extra && typeof extra === 'object' ? extra : {};
  const cands = [
    p.caption, p.originCaption, p.title, p.workDesc, p.desc, p.shareTitle,
    e.caption, e.originCaption, e.title, e.workDesc, e.desc, e.shareTitle
  ];
  for (const c of cands) {
    if (typeof c !== 'string' && typeof c !== 'number') continue;
    const s = cleanText(String(c).replace(ZERO_WIDTH_RE, ''), 2000);
    if (!isBlankText(s)) return s;
  }
  return '';
}

function titleOf(caption, id) {
  const cap = cleanText(String(caption == null ? '' : caption).replace(ZERO_WIDTH_RE, ''), 2000);
  const stripped = cleanText(cap.replace(/#\S+/g, ' '), 200);
  if (!isBlankText(stripped)) return stripped;
  if (!isBlankText(cap)) return cap.slice(0, 200);
  return String(id);
}

/** 只接受 http(s)；协议相对地址补 https */
function webUrl(value) {
  let s = String(value || '').trim();
  if (!s) return '';
  if (s.startsWith('//')) s = `https:${s}`;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '';
  } catch (e) {
    return '';
  }
}

/** 图片地址（头像 / 封面 / 海报 / 图集）：将非本机 http:// 升级为 https://，避免触发 CSP img-src 拦截 */
function imageUrl(value) {
  const s = webUrl(value);
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/i.test(u.hostname)) {
      u.protocol = 'https:';
      return u.href;
    }
  } catch (e) { /* ignore */ }
  return s;
}

/** 「5.7万」「1.2亿」「3,456」→ 数字 */
function parseCount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  const s = String(value || '').replace(/[,\s]/g, '');
  const m = s.match(/^(\d+(?:\.\d+)?)([万wW亿]?)/);
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = m[2] === '亿' ? 1e8 : m[2] ? 1e4 : 1;
  return Math.round(n * unit);
}

function asObject(value) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      return JSON.parse(value);
    } catch (e) {
      return null;
    }
  }
  return null;
}

function parseCookieHeader(header) {
  const map = new Map();
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    if (name) map.set(name, part.slice(i + 1).trim());
  }
  return map;
}

/** 合并 Cookie：primary 里已有的名字优先 */
function mergeCookies(primary, secondary) {
  const out = parseCookieHeader(secondary);
  for (const [k, v] of parseCookieHeader(primary)) out.set(k, v);
  return Array.from(out).filter(([, v]) => v !== '').map(([k, v]) => `${k}=${v}`).join('; ');
}

function setCookieList(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const raw = typeof headers.get === 'function' ? headers.get('set-cookie') : headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : String(raw).split(/,(?=\s*[^;=,\s]+=)/);
}

/**
 * 登录态：快手网页登录后会有 userId，并下发登录票据（web_st / cp.api_st / webday7_st / passToken）。
 * 注意：快手给没登录的访客也会发 userId（只是访客标识），实测只带 userId 的会话在服务端
 * 仍然是游客（主页 HTML 里是「登录即可享受」、作品列表返回 50），所以必须 userId + 票据都齐。
 */
const CONSUMER_WEB_TICKETS = ['kuaishou.server.web_st', 'kuaishou.server.webday7_st', 'kuaishou.server.web_ph'];
const CREATOR_TICKETS = ['kuaishou.web.cp.api_st'];
const LOGIN_TICKETS = ['kuaishou.server.web_st', 'kuaishou.web.cp.api_st', 'kuaishou.server.webday7_st', 'kuaishou.server.web_ph', 'passToken'];

/**
 * 是不是创作者端（cp.kuaishou.com）登录票据：仅对创作者平台/直播/详情等有效，不能替代消费端 www.kuaishou.com 票据。
 */
function isCreatorTicketName(name) {
  const n = String(name || '');
  if (!n) return false;
  return CREATOR_TICKETS.indexOf(n) >= 0 || /\.web\.cp\./i.test(n);
}

/**
 * 是不是登录票据：消费端票据、创作者端票据、passToken，外加任何 *_st（快手改过票据名，别因为改名叫用户重登）；
 * 访客只会拿到 did / didv / userId / kwfv1 / kwscode / kwssectoken 这些，不会误判。
 */
function isTicketName(name) {
  const n = String(name || '');
  if (!n) return false;
  if (LOGIN_TICKETS.indexOf(n) >= 0) return true;
  return /^passToken$/.test(n) || /_st$/.test(n);
}

/**
 * www.kuaishou.com 消费端网页本身真正生效的登录票据（kuaishou.server.web_st / webday7_st / web_ph 及非 cp 的 *_st）。
 * 排除 id.kuaishou.com 的 passToken 和创作者端 cp.kuaishou.com 的 kuaishou.web.cp.api_st。
 */
function isWebTicketName(name) {
  const n = String(name || '');
  if (!n || n === 'passToken' || isCreatorTicketName(n)) return false;
  return CONSUMER_WEB_TICKETS.indexOf(n) >= 0 || /_st$/.test(n);
}

function loginFromCookie(cookie) {
  const map = parseCookieHeader(cookie);
  const userId = map.get('userId') || '';
  let consumerTicket = false;
  let creatorTicket = false;
  let passToken = false;
  // 不能遇到第一个票据名就 break：同一个会话里可能有多个 *_st，排在前面的那个恰好是空值
  for (const key of map.keys()) {
    if (!isTicketName(key) || !map.get(key)) continue;
    if (isWebTicketName(key)) consumerTicket = true;
    else if (isCreatorTicketName(key)) creatorTicket = true;
    else if (key === 'passToken') passToken = true;
  }
  const ticket = consumerTicket || creatorTicket || passToken;
  const creatorOnly = !!(creatorTicket && !consumerTicket);
  const scope = consumerTicket ? 'consumer' : (creatorTicket ? 'creator' : (passToken ? 'passToken' : 'none'));
  return {
    loggedIn: !!(userId && ticket),
    userId,
    ticket,
    consumerTicket,
    creatorTicket,
    passToken,
    creatorOnly,
    scope,
    incomplete: false
  };
}

/** 登录窗口里点「保存登录」时的判定；不再有「半截登录」这种拦截 */
function loginCheck(cookie) {
  const login = loginFromCookie(cookie);
  return { loggedIn: login.loggedIn, name: login.loggedIn ? `快手用户 ${login.userId}` : '' };
}

// ---------------- 链接识别 ----------------

function extractUrls(text) {
  const seen = new Set();
  const out = [];
  for (const m of String(text || '').matchAll(URL_RE)) {
    const u = m[0].replace(/[),.;!?]+$/, '');
    if (!seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}

/**
 * 识别一个快手链接。
 * @returns {null | {type: 'photo'|'profile'|'live'|'short', id?, url}}
 */
function classifyUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || '').trim());
  } catch (e) {
    return null;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.toLowerCase();
  if (!KS_HOSTS.some((d) => hostIs(host, d))) return null;
  const seg = u.pathname.split('/').filter(Boolean).map(decodeSegment);
  const at = (i) => (validId(seg[i]) ? seg[i] : '');
  const url = u.href;

  if (host === 'live.kuaishou.com') {
    if (seg[0] === 'u' && at(1)) return at(2) ? { type: 'photo', id: seg[2], url } : { type: 'live', id: seg[1], url };
    if (seg[0] === 'profile' && at(1)) return { type: 'profile', id: seg[1], url };
    return null;
  }
  if (seg[0] === 'short-video' && at(1)) return { type: 'photo', id: seg[1], url };
  if (seg[0] === 'fw' && (seg[1] === 'photo' || seg[1] === 'long-video' || seg[1] === 'concept-photo') && at(2)) {
    return { type: 'photo', id: seg[2], url };
  }
  if (seg[0] === 'fw' && seg[1] === 'user' && at(2)) return { type: 'profile', id: seg[2], url };
  if (seg[0] === 'fw' && seg[1] === 'live' && at(2)) return { type: 'live', id: seg[2], url };
  if (seg[0] === 'profile' && at(1)) return { type: 'profile', id: seg[1], url };
  // 快手新的主页分享链接是 v.kuaishou.com/u/<快手号>（m. / c. 等 H5 域名同形；user 会 301 到 fw/user）：
  // 这个页面直接返回、不跳转，所以必须在「短链接」之前按路径认出来，否则会当成短链去追跳转，追不到就报错。
  // 网页端（www.kuaishou.com / kuaishou.com）和 gifshow.com 没有 /u/ 主页页（实测 404），排除掉。
  if ((seg[0] === 'u' || seg[0] === 'user') && at(1) && !isDesktopWeb(host)) {
    return { type: 'profile', id: seg[1], url };
  }
  if (seg[0] === 'photo' && at(1) && at(2)) return { type: 'photo', id: seg[2], url };

  // 剩下的才算短链接：只有短链域名和 kuaishou.com/f/ 才可能是短码
  if (SHORT_HOSTS.includes(host)) return seg.length ? { type: 'short', url } : null;
  if (hostIs(host, 'kuaishou.com') && seg[0] === 'f' && at(1)) return { type: 'short', url };
  const photoId = u.searchParams.get('photoId');
  if (validId(photoId)) return { type: 'photo', id: photoId, url };
  return null;
}

function targetKey(t) {
  return t.type === 'short' ? `short:${t.url}` : `${t.type}:${t.id}`;
}

/** 从一段文字里识别所有快手链接（去重、保持顺序） */
function parseInput(text) {
  const targets = [];
  const unknown = [];
  const seen = new Set();
  for (const raw of extractUrls(text)) {
    const t = classifyUrl(raw);
    if (!t) {
      unknown.push(raw);
      continue;
    }
    const key = targetKey(t);
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push(Object.assign({ input: raw }, t));
  }
  return { targets, unknown };
}

/**
 * 主页 / 直播页输入框：链接、分享文案或直接输入的快手号。
 * @returns {null | {type, id?, url?}}
 */
function parseUserInput(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  for (const raw of extractUrls(s)) {
    const t = classifyUrl(raw);
    if (t) return Object.assign({ input: raw }, t);
  }
  const bare = s.replace(/^@/, '');
  if (validId(bare) && !/^https?:/i.test(bare)) return { type: 'user', id: bare, input: s };
  return null;
}

// ---------------- 数据整理 ----------------

function pOf(rep) {
  const m = String(rep.qualityType || rep.qualityLabel || '').match(/(\d{3,4})\s*[pP]/);
  if (m) return Number(m[1]);
  const w = Number(rep.width) || 0;
  const h = Number(rep.height) || 0;
  return w && h ? Math.min(w, h) : (h || w || 0);
}

function codecOf(rep, fallback) {
  const s = `${rep.codecs || ''} ${rep.videoCodec || ''}`.toLowerCase();
  if (/hev|hvc|h265|265/.test(s)) return 'hevc';
  if (/avc|h264|264/.test(s)) return 'h264';
  return fallback || 'h264';
}

function representations(manifest, codec) {
  const m = asObject(manifest);
  if (!m) return [];
  const sets = Array.isArray(m.adaptationSet) ? m.adaptationSet : (m.adaptationSet ? [m.adaptationSet] : []);
  const out = [];
  for (const set of sets) {
    for (const rep of (set && Array.isArray(set.representation) ? set.representation : [])) {
      const url = webUrl(rep && rep.url);
      if (!url) continue;
      const backups = (Array.isArray(rep.backupUrl) ? rep.backupUrl : [rep.backupUrl]).map(webUrl).filter((x) => x && x !== url);
      out.push({
        url,
        backups,
        p: pOf(rep),
        width: Number(rep.width) || 0,
        height: Number(rep.height) || 0,
        codec: codecOf(rep, codec),
        bitrate: Number(rep.avgBitrate || rep.maxBitrate) || 0,
        label: cleanText(rep.qualityLabel || rep.qualityType || '', 40)
      });
    }
  }
  return out;
}

function mediaReps(photo) {
  const reps = representations(photo.manifest, 'h264');
  const vr = asObject(photo.videoResource);
  if (vr) {
    for (const codec of ['h264', 'hevc']) {
      for (const rep of representations(vr[codec], codec)) {
        if (!reps.some((r) => r.url === rep.url)) reps.push(rep);
      }
    }
  }
  return reps;
}

function hasMedia(item) {
  const m = item && item.media;
  return !!(m && (m.photoUrl || m.h265Url || (m.reps && m.reps.length) || (m.images && m.images.length)));
}

function pageUrl(id, kind) {
  return kind === 'atlas' ? `https://www.kuaishou.com/fw/photo/${id}` : `https://www.kuaishou.com/short-video/${id}`;
}

/** GraphQL 的作品对象 → 统一条目 */
function photoItem(photo, author, extra) {
  if (!photo || !validId(photo.id)) return null;
  const a = author || {};
  const caption = captionOf(photo, extra);
  const id = String(photo.id);
  const item = {
    id,
    kind: 'video',
    title: titleOf(caption, id),
    caption,
    author: { id: validId(a.id) ? String(a.id) : '', name: cleanText(a.name, 80), avatar: imageUrl(a.headerUrl || a.avatar) },
    cover: imageUrl(photo.coverUrl),
    duration: Math.round((Number(photo.duration) || 0) / 1000),
    timestamp: Number(photo.timestamp) || 0,
    likes: parseCount(photo.realLikeCount != null ? photo.realLikeCount : photo.likeCount),
    views: parseCount(photo.viewCount),
    media: {
      photoUrl: webUrl(photo.photoUrl),
      h265Url: webUrl(photo.photoH265Url),
      reps: mediaReps(photo),
      images: [],
      music: ''
    }
  };
  item.url = pageUrl(item.id, item.kind);
  return item;
}

/** 图片 CDN 列表 → 纯域名数组：现网是 cdnList: [{cdn}]，旧数据是 cdn: ['p2.a.yximgs.com'] */
function cdnHosts(value) {
  const out = [];
  for (const item of (Array.isArray(value) ? value : (value == null ? [] : [value]))) {
    const raw = item && typeof item === 'object' ? (item.cdn || item.host || item.url) : item;
    const host = String(raw || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (host && !out.includes(host)) out.push(host);
  }
  return out;
}

/** 图片路径拼成完整地址：现网 list 里是 /ufile/... 这种相对路径，整串地址原样保留 */
function imageJoiner(host, toUrl) {
  const norm = typeof toUrl === 'function' ? toUrl : imageUrl;
  return (p) => {
    const s = String(p || '').trim();
    if (!s) return '';
    if (/^(https?:)?\/\//i.test(s)) return norm(s);
    return host ? norm(`https://${host}${s.startsWith('/') ? '' : '/'}${s}`) : '';
  };
}

function imageList(value, join) {
  return (Array.isArray(value) ? value : [])
    .map((x) => join(x && typeof x === 'object' ? (x.url || x.path) : x))
    .filter(Boolean);
}

/** 封面字段（字符串 / {url} / 数组）→ 第一个 https/http 地址（非本机升级 https） */
function firstImage(value) {
  const list = Array.isArray(value) ? value : (value == null ? [] : [value]);
  for (const x of list) {
    const raw = x && typeof x === 'object'
      ? (x.url || x.src || (x.cdn ? `https://${String(x.cdn).replace(/^https?:\/\//i, '').replace(/\/+$/, '')}${x.path || ''}` : ''))
      : x;
    const u = imageUrl(raw);
    if (u) return u;
  }
  return '';
}

function atlasMedia(atlas) {
  const a = asObject(atlas);
  if (!a) return { images: [], music: '' };
  const host = cdnHosts(a.cdnList).concat(cdnHosts(a.cdn))[0] || '';
  return { images: imageList(a.list, imageJoiner(host, imageUrl)), music: imageJoiner(host, webUrl)(a.music) };
}

/** 单图作品（singlePicture）：分享页只给封面和 single / karaoke 里的 CDN，没有多图列表 */
function singleMedia(photo, cover) {
  const s = asObject(photo.single) || asObject(photo.karaoke);
  const fallback = cover ? [cover] : [];
  if (!s) return { images: fallback, music: '' };
  const host = cdnHosts(s.cdnList).concat(cdnHosts(s.cdn))[0] || '';
  const images = imageList(s.list, imageJoiner(host, imageUrl));
  return { images: images.length ? images : fallback, music: imageJoiner(host, webUrl)(s.music) };
}

/** 移动分享页 INIT_STATE 里的作品 → 统一条目（图集只在这里有完整图片列表） */
function mobileItem(state) {
  let photo = null;
  for (const value of Object.values(state || {})) {
    if (value && typeof value === 'object' && value.photo && validId(value.photo.photoId)) {
      photo = value.photo;
      break;
    }
  }
  if (!photo) return null;
  const ext = asObject(photo.ext_params) || asObject(photo.extParams) || {};
  const atlas = atlasMedia(ext.atlas || photo.atlas);
  const type = String(photo.photoType || '').toUpperCase();
  const videoUrls = (Array.isArray(photo.mainMvUrls) ? photo.mainMvUrls : []).map((x) => webUrl(x && x.url)).filter(Boolean);
  // 页面实际显示的是 overrideCoverUrls（单图作品那张图也在这里），没有才用 coverUrls
  const override = asObject(photo.overrideCoverUrls) || {};
  const cover = firstImage(override.jpgCdnNodeView) || firstImage(override.webpCdnNodeView) || firstImage(photo.coverUrls);
  // 图集看 ext_params.atlas；单图（SINGLE_PICTURE）没有图集列表，封面就是那张图
  const isAtlas = atlas.images.length > 0 && (type.includes('ATLAS') || type.includes('PICTURE') || !videoUrls.length);
  const single = !isAtlas && (photo.singlePicture === true || type === 'SINGLE_PICTURE');
  const singleMediaInfo = single ? singleMedia(photo, cover) : null;
  const isImage = isAtlas || !!(singleMediaInfo && singleMediaInfo.images.length);
  const caption = captionOf(photo);
  const id = String(photo.photoId);
  const item = {
    id,
    kind: isImage ? 'atlas' : 'video',
    title: titleOf(caption, id),
    caption,
    author: {
      id: validId(photo.userEid) ? String(photo.userEid) : (photo.userId ? String(photo.userId) : ''),
      name: cleanText(photo.userName, 80),
      avatar: imageUrl(photo.headUrl)
    },
    cover,
    duration: Math.round((Number(photo.duration) || 0) / 1000),
    timestamp: Number(photo.timestamp) || 0,
    likes: parseCount(photo.likeCount),
    views: parseCount(photo.viewCount),
    media: {
      photoUrl: isImage ? '' : (videoUrls[0] || ''),
      h265Url: '',
      reps: isImage ? [] : representations(photo.manifest, 'h264'),
      images: isAtlas ? atlas.images : (singleMediaInfo ? singleMediaInfo.images : []),
      music: isAtlas ? atlas.music : (singleMediaInfo ? singleMediaInfo.music : '')
    }
  };
  item.url = pageUrl(id, item.kind);
  return item;
}

function feedItems(feeds) {
  const out = [];
  const seen = new Set();
  for (const feed of Array.isArray(feeds) ? feeds : []) {
    let photo = feed && feed.photo;
    if (!photo && feed && typeof feed === 'object' && (feed.workId || feed.photoId || (feed.id && (feed.playUrl || feed.srcNoMark || feed.poster || feed.coverUrl || feed.photoUrl || feed.caption != null || feed.title != null)))) {
      photo = {
        id: feed.workId || feed.photoId || feed.id,
        caption: captionOf(feed),
        coverUrl: feed.coverUrl || feed.poster || feed.imgUrl || '',
        photoUrl: feed.playUrl || feed.srcNoMark || feed.photoUrl || '',
        photoH265Url: feed.photoH265Url || '',
        duration: feed.duration || 0,
        timestamp: feed.timestamp || feed.createTime || 0,
        likeCount: feed.likeCount,
        viewCount: feed.viewCount,
        manifest: feed.manifest,
        atlas: feed.atlas,
        ext_params: feed.ext_params,
        extParams: feed.extParams
      };
    }
    const item = photoItem(photo, feed && feed.author, feed);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    // 图集：feed 里就带完整图片列表时直接用，省得下载时再取一次详情
    const ext = (photo && (asObject(photo.ext_params) || asObject(photo.extParams))) || {};
    const atlas = atlasMedia(ext.atlas || (photo && photo.atlas));
    let images = atlas.images;
    let music = atlas.music;
    // 单图作品只有一张图，封面就是它
    const photoType = String((photo && photo.photoType) || '').toUpperCase();
    if (!images.length && photo && (photo.singlePicture === true || photoType === 'SINGLE_PICTURE')) {
      const override = asObject(photo.overrideCoverUrls) || {};
      const cover = item.cover || firstImage(override.jpgCdnNodeView) || firstImage(override.webpCdnNodeView);
      const one = singleMedia(photo, cover);
      images = one.images;
      music = music || one.music;
    }
    if (images.length) {
      item.kind = 'atlas';
      item.media.images = images;
      item.media.photoUrl = '';
      item.media.h265Url = '';
      item.media.reps = [];
      if (music) item.media.music = music;
      item.url = pageUrl(item.id, item.kind);
    }
    out.push(item);
  }
  return out;
}

/**
 * 页面自己请求回来的列表响应 → 统一结果。
 * 兼容 REST（{result, feeds, pcursor}）和 GraphQL（{data:{visionProfilePhotoList:{...}}}）两种形状。
 * @returns {{items: object[], pcursor: string, result: number|null, done: boolean}}
 */
function feedFromPayload(payload) {
  const top = asObject(payload) || {};
  const data = asObject(top.data) || {};
  const wrappers = [top, data];
  for (const key of ['visionProfilePhotoList', 'visionSearchPhoto', 'visionProfile']) {
    const a = asObject(top[key]);
    const b = asObject(data[key]);
    if (a) wrappers.push(a);
    if (b) wrappers.push(b);
  }
  let feeds = null;
  for (const w of wrappers) {
    if (Array.isArray(w.feeds)) { feeds = w.feeds; break; }
    if (Array.isArray(w.photos)) { feeds = w.photos; break; }
    if (Array.isArray(w.list)) { feeds = w.list; break; }
  }
  let pcursor = '';
  for (const w of wrappers) {
    if (w.pcursor !== undefined && w.pcursor !== null) { pcursor = String(w.pcursor); break; }
    if (w.hasMore === false) { pcursor = NO_MORE; break; }
  }
  let result = null;
  for (const w of wrappers) {
    if (w.result !== undefined && w.result !== null) { result = Number(w.result); break; }
  }
  const items = feeds ? feedItems(feeds) : [];
  return { items, pcursor, result, done: !items.length || !pcursor || pcursor === NO_MORE };
}

// 列表接口的 result 说明这次请求被快手挡下了（页面自己发的签名请求也一样）
// 50 = 被当成没登录（会话过期或这个账号没被接受），109 = 要求登录，400002 / 2001 = 要先完成安全验证，
// 2 = 风控 / 操作太快（接口被网关挡下时连 GraphQL 形状都没有，只有 {result:2,error_msg}）
const FEED_LOGIN_RESULTS = new Set([50, 109]);
const FEED_VERIFY_RESULTS = new Set([400002, 2001]);
const FEED_RISK_RESULTS = new Set([2]);

/**
 * @returns {'login'|'verify'|'risk'|''} 列表请求被挡下的原因；正常返回空串
 */
function feedGate(result) {
  const n = Number(result);
  if (FEED_LOGIN_RESULTS.has(n)) return 'login';
  if (FEED_VERIFY_RESULTS.has(n)) return 'verify';
  if (FEED_RISK_RESULTS.has(n)) return 'risk';
  return '';
}

// 页面层面被挡下的样子：快手不总是给 result 码，有时整页跳到滑块验证页，
// 有时在主页上直接写「想看更多视频，快去登录吧」，有时干脆只留一句「服务器异常」。
// 这些都不能靠 result 判断，只能看页面自己的文字和当前网址。
const PAGE_CAPTCHA_RE = /拖动[下底]?方?滑块|滑块验证|滑动验证|安全验证|请先验证|完成验证|captcha|验证码/i;
const PAGE_LOGIN_RE = /快去登录|登录即可享受|立即登录|登录后才能|登录后.{0,8}(查看|观看|享受)|扫码登录|手机号登录|登录\/注册/i;
const PAGE_RISK_RE = /服务器异常|操作太快|操作频繁|请求过于频繁|访问过于频繁|系统繁忙|网络繁忙|服务繁忙|稍后再试|请稍后再试|need\s*captcha/i;

/**
 * 页面文字 / 网址 → 读不到作品的具体原因。
 * @returns {{captcha: boolean, login: boolean, risk: boolean, riskText: string}}
 */
function pageState(text, url) {
  const t = String(text || '').replace(/\s+/g, ' ');
  const u = String(url || '');
  const captcha = PAGE_CAPTCHA_RE.test(u) || PAGE_CAPTCHA_RE.test(t);
  const login = !captcha && PAGE_LOGIN_RE.test(t);
  const riskHit = !captcha && !login && PAGE_RISK_RE.exec(t);
  return { captcha, login, risk: !!riskHit, riskText: riskHit ? String(riskHit[0]).slice(0, 20) : '' };
}

/**
 * 页面自己请求回来的主页信息 → { id, name, avatar, description, fans, works }。
 * 不假设固定层级：在响应里找一个带 user_name 的 profile 对象。
 */
function userFromPayload(payload, userId) {
  const seen = new Set();
  let profile = null;
  const walk = (value, depth) => {
    if (profile || !value || typeof value !== 'object' || depth > 6 || seen.has(value)) return;
    seen.add(value);
    if (typeof value.user_name === 'string' || typeof value.userName === 'string' || typeof value.userName === 'number'
      || (typeof value.name === 'string' && (value.principalId || value.eid || value.avatar))) {
      profile = value;
      return;
    }
    for (const key of Object.keys(value)) walk(value[key], depth + 1);
  };
  walk(payload, 0);
  if (!profile) return null;
  // ownerCount 不一定在 profile 上（REST 是 userProfile.ownerCount），单独再找一次
  let owner = null;
  const ownerSeen = new Set();
  const findOwner = (value, depth) => {
    if (owner || !value || typeof value !== 'object' || depth > 6 || ownerSeen.has(value)) return;
    ownerSeen.add(value);
    if (value.ownerCount && typeof value.ownerCount === 'object') { owner = value.ownerCount; return; }
    for (const key of Object.keys(value)) findOwner(value[key], depth + 1);
  };
  findOwner(payload, 0);
  const fans = (owner && owner.fan != null) ? owner.fan : (profile.fan != null ? profile.fan : (profile.counts && profile.counts.fan));
  const works = (owner && owner.photo_public != null) ? owner.photo_public : (profile.photoCount != null ? profile.photoCount : (profile.photo_public != null ? profile.photo_public : (profile.counts && profile.counts.photo)));
  const name = cleanText(profile.user_name != null ? profile.user_name : (profile.userName != null ? profile.userName : profile.name), 80);
  // /rest/v/profile/get 用的是扁平字段：userId / userDefineId / userHead / fans / follows / userTex
  const uid = profile.user_id || profile.userId || profile.eid || profile.principalId || profile.userDefineId || '';
  return {
    id: String(userId || uid || ''),
    uid: uid ? String(uid) : '',
    name: name || String(userId || ''),
    avatar: imageUrl(profile.headurl || profile.headUrl || profile.avatar || profile.userHead),
    description: cleanText(profile.user_text || profile.userText || profile.userTex || profile.description, 300),
    fans: parseCount(fans),
    works: parseCount(works),
    url: `https://www.kuaishou.com/profile/${encodeURIComponent(String(userId || uid || ''))}`
  };
}

function profileOf(payload, userId) {
  const up = (payload && payload.userProfile) || {};
  const pr = up.profile || {};
  const oc = up.ownerCount || {};
  return {
    id: String(userId),
    uid: pr.user_id ? String(pr.user_id) : '',
    name: cleanText(pr.user_name, 80) || String(userId),
    avatar: imageUrl(pr.headurl),
    description: cleanText(pr.user_text, 300),
    fans: parseCount(oc.fan),
    works: parseCount(oc.photo_public),
    url: `https://www.kuaishou.com/profile/${userId}`
  };
}

/**
 * 快手对部分作品（长视频、分段转码的视频）只给 HLS 播放列表（.m3u8）。
 * 这种地址直接下载只会得到一个几 KB 到几十 KB 的清单文本，必须交给 ffmpeg 合片。
 */
function isHlsUrl(url) {
  return /\.m3u8(?:$|[?#])/i.test(String(url || ''));
}

/** 在给定档位里按画质上限和编码偏好挑一个 */
function chooseRep(reps, want, limit) {
  const fit = reps.filter((r) => r.p && r.p <= limit);
  const pool = fit.length ? fit : reps.slice().sort((a, b) => (a.p || 0) - (b.p || 0)).slice(0, 1);
  const best = Math.max(...pool.map((r) => r.p || 0));
  const top = pool.filter((r) => (r.p || 0) === best);
  const chosen = top.find((r) => r.codec === want)
    || top.slice().sort((a, b) => (a.codec === 'h264' ? -1 : 1) - (b.codec === 'h264' ? -1 : 1))[0];
  return { chosen, top };
}

function repLabel(rep) {
  return rep.p ? `${rep.p}P${rep.codec === 'hevc' ? ' HEVC' : ''}` : (rep.label || '默认画质');
}

/**
 * 按设置挑视频地址。prefs: { quality: 'best'|'1080'|'720'|'540', codec: 'h264'|'hevc' }
 *
 * 能直接下载的 mp4 优先；只有 HLS 档位时先用直链（photoUrl / photoH265Url），
 * HLS 放在备用地址里 —— 下载失败时再交给 ffmpeg 合片。
 * @returns {null | {url, backups[], label, codec, p, hls}}
 */
function pickVideo(item, prefs) {
  const m = (item && item.media) || {};
  const want = prefs && prefs.codec === 'hevc' ? 'hevc' : 'h264';
  const limit = prefs && /^\d+$/.test(String(prefs.quality)) ? Number(prefs.quality) : Infinity;
  const reps = (m.reps || []).filter((r) => r && r.url);
  const fallbacks = [m.photoUrl, m.h265Url].filter(Boolean);
  const hlsUrls = reps.filter((r) => isHlsUrl(r.url)).map((r) => r.url);
  const direct = reps.filter((r) => !isHlsUrl(r.url));
  const dedupe = (list, first) => list.filter((u, i, arr) => u && u !== first && arr.indexOf(u) === i);

  if (direct.length) {
    const { chosen, top } = chooseRep(direct, want, limit);
    const backups = dedupe(chosen.backups.concat(top.filter((r) => r !== chosen).map((r) => r.url), hlsUrls, fallbacks), chosen.url);
    return { url: chosen.url, backups, codec: chosen.codec, p: chosen.p, hls: false, label: repLabel(chosen) };
  }

  const first = want === 'hevc' && m.h265Url ? m.h265Url : (m.photoUrl || m.h265Url);
  if (first) {
    // 只有 HLS 档位：直链通常同画质、能直接下，先试直链；失败再退回 HLS 合片
    return {
      url: first,
      backups: dedupe(hlsUrls.concat(fallbacks), first),
      codec: first === m.h265Url ? 'hevc' : 'h264',
      p: 0,
      hls: isHlsUrl(first),
      label: first === m.h265Url ? '默认画质 HEVC' : '默认画质'
    };
  }
  if (reps.length) {
    const { chosen, top } = chooseRep(reps, want, limit);
    const backups = dedupe(chosen.backups.concat(top.filter((r) => r !== chosen).map((r) => r.url)), chosen.url);
    return { url: chosen.url, backups, codec: chosen.codec, p: chosen.p, hls: true, label: repLabel(chosen) };
  }
  return null;
}

// ---------------- 页面状态 ----------------

function parseScriptJson(html, re) {
  const m = String(html || '').match(re);
  if (!m) return null;
  try {
    return JSON.parse(m[1].replace(/:\s*undefined\b/g, ':null'));
  } catch (e) {
    return null;
  }
}

function parseInitialState(html) {
  return parseScriptJson(html, /window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;\s*\(function/);
}

function parseMobileState(html) {
  return parseScriptJson(html, /window\.INIT_STATE\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
}

/**
 * 桌面端主页 / 搜索 SSR 下发的 window.INIT_STATE：
 * 快手把缓存键的每个字符码 +1（如 /rest/v/profile/feed -> 0sftu0w0qspgjmf0ggfe），
 * 首屏作品或首屏拦截（result: 2 / 50 / 109 / 400002）可能直接内嵌在 SSR 里、不会再发 fetch/XHR。
 * 这里统一解码并拆成 { feeds, users }，和网络旁路保持同样格式。
 */
function decodeInitState(state) {
  const feeds = [];
  const users = [];
  if (!state || typeof state !== 'object') return { feeds, users };
  const shiftBack = (k) => {
    let out = '';
    for (let i = 0; i < k.length; i++) out += String.fromCharCode(k.charCodeAt(i) - 1);
    return out;
  };
  for (const key of Object.keys(state)) {
    const val = state[key];
    if (!val || typeof val !== 'object') continue;
    const raw = String(key);
    const dec = /\/rest\/|\/graphql/.test(raw) ? raw : shiftBack(raw);
    if (/\/rest\/(?:v\/profile\/feed|n\/feed\/profile|v\/search\/feed)|\/graphql/.test(dec)) {
      feeds.push({ kind: /search/.test(dec) ? 'search' : 'feed', body: val });
    } else if (/\/rest\/v\/profile\/(?:get|user|otherUser)/.test(dec)) {
      users.push({ kind: 'user', body: val });
    }
  }
  return { feeds, users };
}

function streamCodec(url, fallback) {
  if (/hevc|h265/i.test(url)) return 'hevc';
  if (/avc|h264/i.test(url)) return 'h264';
  return fallback || 'h264';
}

function liveStreams(playUrls) {
  const out = [];
  const add = (node, codec) => {
    const n = asObject(node);
    if (!n) return;
    const set = n.adaptationSet;
    const sets = Array.isArray(set) ? set : (set ? [set] : []);
    for (const s of sets) {
      for (const rep of (s && Array.isArray(s.representation) ? s.representation : [])) {
        const url = webUrl(rep && rep.url);
        if (!url || out.some((x) => x.url === url)) continue;
        out.push({
          url,
          codec: streamCodec(url, codec),
          quality: cleanText(rep.qualityType, 30),
          label: cleanText(rep.name || rep.shortName || rep.qualityType, 30),
          bitrate: Number(rep.bitrate) || 0,
          level: Number(rep.level) || 0
        });
      }
    }
  };
  if (Array.isArray(playUrls)) {
    for (const node of playUrls) add(node, '');
  } else if (playUrls && typeof playUrls === 'object') {
    add(playUrls.h264, 'h264');
    add(playUrls.hevc, 'hevc');
  }
  return out;
}

/** 直播间页面 __INITIAL_STATE__ → 直播间信息 */
function liveRoom(state, userId) {
  const room = state && state.liveroom;
  const list = room && Array.isArray(room.playList) ? room.playList : [];
  const pl = list[0];
  if (!pl) throw ksError('KS_NOT_FOUND', '没有找到这个主播的直播间，请检查链接或快手号');
  const err = pl.errorType && typeof pl.errorType === 'object' ? pl.errorType : null;
  if (err && (err.title || err.type)) {
    throw ksError('KS_NOT_FOUND', cleanText(err.title, 100) || '这个直播间暂时不可用');
  }
  const author = pl.author || {};
  const ls = pl.liveStream || {};
  const id = validId(author.id) ? String(author.id) : String(userId);
  return {
    userId: id,
    name: cleanText(author.name, 80) || id,
    avatar: imageUrl(author.avatar || author.headerUrl),
    description: cleanText(author.description, 300),
    living: pl.isLiving === true || author.living === true,
    title: cleanText(ls.caption || pl.caption, 200),
    poster: imageUrl(ls.poster),
    streams: liveStreams(ls.playUrls),
    hls: webUrl(ls.hlsPlayUrl),
    url: `https://live.kuaishou.com/u/${id}`
  };
}

/**
 * 按设置挑直播流。prefs: { liveQuality: 'best'|'high'|'standard', liveCodec: 'h264'|'hevc' }
 * @returns {null | {url, codec, label, alternatives[]}}
 */
function pickLiveStream(room, prefs) {
  const streams = (room && room.streams) || [];
  const want = prefs && prefs.liveCodec === 'hevc' ? 'hevc' : 'h264';
  const rank = (s) => s.level || s.bitrate || 0;
  let pool = streams.filter((s) => s.codec === want);
  if (!pool.length) pool = streams.slice();
  pool.sort((a, b) => rank(a) - rank(b));
  if (!pool.length) {
    return room && room.hls ? { url: room.hls, codec: 'h264', label: 'HLS', alternatives: [] } : null;
  }
  const q = prefs && prefs.liveQuality;
  let chosen = pool[pool.length - 1];
  if (q === 'standard') chosen = pool[0];
  else if (q === 'high') chosen = pool.find((s) => /HIGH/i.test(s.quality)) || pool[Math.floor((pool.length - 1) / 2)];
  const alternatives = pool.filter((s) => s !== chosen).sort((a, b) => Math.abs(rank(a) - rank(chosen)) - Math.abs(rank(b) - rank(chosen)))
    .concat(streams.filter((s) => !pool.includes(s)))
    .map((s) => s.url);
  if (room.hls && !alternatives.includes(room.hls)) alternatives.push(room.hls);
  return { url: chosen.url, codec: chosen.codec, label: chosen.label || chosen.quality || '默认', alternatives };
}

// ---------------- 客户端 ----------------

class KsClient {
  /**
   * @param {object} opts
   *   http: 底座 http（request）
   *   credentials: async () => ({ cookie, ua })
   *   webBase / liveBase / mobileBase: 测试时指到本机模拟服务
   *   minGap: 两次接口请求之间的最小间隔（毫秒）；pageGap: 列表翻页间隔
   */
  constructor(opts) {
    const o = opts || {};
    this.http = o.http;
    this.credentials = o.credentials || (async () => ({ cookie: '', ua: '' }));
    this.webBase = String(o.webBase || WEB_BASE).replace(/\/+$/, '');
    this.liveBase = String(o.liveBase || LIVE_BASE).replace(/\/+$/, '');
    this.mobileBase = String(o.mobileBase || MOBILE_BASE).replace(/\/+$/, '');
    this.minGap = o.minGap === undefined ? 800 : Math.max(0, Number(o.minGap) || 0);
    this.pageGap = o.pageGap === undefined ? 1500 : Math.max(0, Number(o.pageGap) || 0);
    this.sleep = o.sleep || sleep;
    this.now = o.now || Date.now;
    this.device = { cookie: '', at: 0, failedAt: 0 };
    this.lastAt = 0;
    this.queue = Promise.resolve();
  }

  /** 所有请求排队、保持最小间隔，避免短时间内密集请求 */
  throttle(signal) {
    const run = this.queue.then(async () => {
      const wait = this.lastAt + this.minGap - this.now();
      if (wait > 0) await this.sleep(wait, signal);
      this.lastAt = this.now();
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** 快手网页的设备 Cookie（did 等）：打开首页时由服务器下发，缓存复用；forceRefresh 用于风控/限流后刷新 */
  async deviceCookie(signal, forceRefresh = false) {
    const now = this.now();
    if (!forceRefresh && this.device.cookie && now - this.device.at < DEVICE_COOKIE_TTL) return this.device.cookie;
    if (!forceRefresh && !this.device.cookie && this.device.failedAt && now - this.device.failedAt < DEVICE_RETRY_MS) return '';
    const jar = new Map();
    let url = `${this.webBase}/`;
    const origin = new URL(url).origin;
    try {
      for (let i = 0; i < 3; i++) {
        const res = await this.http.request(url, { redirect: 'manual', responseType: 'none', signal, timeout: 15000 });
        for (const line of setCookieList(res.headers)) {
          const kv = String(line).split(';')[0];
          const eq = kv.indexOf('=');
          if (eq > 0 && kv.slice(eq + 1).trim()) jar.set(kv.slice(0, eq).trim(), kv.slice(eq + 1).trim());
        }
        const location = res.status >= 300 && res.status < 400 && res.headers && res.headers.get ? res.headers.get('location') : '';
        if (!location) break;
        const next = new URL(location, url);
        if (next.origin !== origin) break;
        url = next.href;
      }
    } catch (e) {
      if (e && e.code === 'ABORTED') throw e;
    }
    const cookie = Array.from(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    if (cookie) this.device = { cookie, at: now, failedAt: 0 };
    else if (forceRefresh && this.device.cookie) this.device = { cookie: this.device.cookie, at: this.device.at, failedAt: now };
    else this.device = { cookie: '', at: 0, failedAt: now };
    return cookie || (forceRefresh ? '' : this.device.cookie);
  }

  async requestOptions(signal) {
    const cred = (await this.credentials()) || {};
    const cookie = mergeCookies(cred.cookie || '', await this.deviceCookie(signal));
    return { cookie, ua: cred.ua || 'desktop' };
  }

  /** GraphQL 请求：返回 data[operationName]，验证码 / 登录 / 风控都翻译成中文错误；瞬时故障自动退避重试一次 */
  async gql(operationName, variables, query, options) {
    const o = options || {};
    let transientRetried = false;
    let cookieRetried = false;
    while (true) {
      await this.throttle(o.signal);
      const prevDevice = this.device.cookie || '';
      const base = await this.requestOptions(o.signal);
      let res;
      try {
        res = await this.http.request(`${this.webBase}/graphql`, {
          method: 'POST',
          json: { operationName, variables, query },
          cookie: base.cookie,
          ua: base.ua,
          referer: o.referer || `${this.webBase}/`,
          headers: { origin: this.webBase, accept: '*/*' },
          responseType: 'text',
          signal: o.signal,
          timeout: 20000
        });
      } catch (err) {
        if (err && err.code === 'ABORTED') throw err;
        if (!transientRetried && err && (err.code === 'TIMEOUT' || err.code === 'NETWORK')) {
          transientRetried = true;
          await this.sleep(350, o.signal);
          continue;
        }
        throw err;
      }
      if (res.status === 403 || res.status === 429) {
        if (!cookieRetried) {
          cookieRetried = true;
          const nextDevice = await this.deviceCookie(o.signal, true);
          if (nextDevice && nextDevice !== prevDevice) {
            await this.sleep(300, o.signal);
            continue;
          }
        }
        throw ksError('KS_RISK', MESSAGES.KS_RISK, { status: res.status });
      }
      if (!res.ok) {
        if (!transientRetried && (res.status === 408 || res.status >= 500)) {
          transientRetried = true;
          await this.sleep(350, o.signal);
          continue;
        }
        throw ksError('HTTP_ERROR', `快手接口返回 ${res.status}`, { status: res.status });
      }
      let body;
      try {
        body = JSON.parse(res.data);
      } catch (e) {
        if (!transientRetried) {
          transientRetried = true;
          await this.sleep(350, o.signal);
          continue;
        }
        throw ksError('BAD_JSON', '快手接口返回的不是 JSON');
      }
      const data = (body && body.data) || {};
      const top = (body && typeof body === 'object') ? body : {};
      // 网关挡下时快手不套 GraphQL 形状，直接给 {result:2, error_msg:'操作太快了，请稍微休息一下'}；
      // 这种以前会被当成「快手接口没有返回数据」，看着像服务器异常、又没有登录/验证提示
      if (top.result !== undefined && top.result !== null && Number(top.result) !== 1 && !data[operationName]) {
        const msg = cleanText(top.error_msg || top.errorMsg, 200);
        if (Number(top.result) === 2 || PAGE_RISK_RE.test(msg)) {
          if (Number(top.result) === 2 && !cookieRetried) {
            cookieRetried = true;
            const nextDevice = await this.deviceCookie(o.signal, true);
            if (nextDevice && nextDevice !== prevDevice) {
              await this.sleep(350, o.signal);
              continue;
            }
          }
          throw ksError('KS_RISK', msg ? `快手这次返回「${msg}」：${MESSAGES.KS_BUSY}` : MESSAGES.KS_BUSY, { result: Number(top.result) });
        }
        throw await this.explain(resultError(top.result, { verifyUrl: webUrl(top.url) }), o);
      }
      if (top.errors && Array.isArray(top.errors) && top.errors.length && !data[operationName]) {
        const msg = cleanText(top.errors[0] && top.errors[0].message, 200);
        if (PAGE_RISK_RE.test(msg)) throw ksError('KS_RISK', `快手接口报错「${msg}」：${MESSAGES.KS_BUSY}`);
        throw ksError('KS_QUERY', `快手接口报错：${msg}`);
      }
      if (data.result !== undefined && data.result !== 1 && !data[operationName]) {
        throw await this.explain(resultError(data.result, { verifyUrl: webUrl(data.url) }), o);
      }
      const payload = data[operationName];
      if (!payload || typeof payload !== 'object') throw ksError('KS_EMPTY', '快手接口没有返回数据');
      if (payload.result !== undefined && payload.result !== null && Number(payload.result) !== 1) throw await this.explain(resultError(payload.result), o);
      return payload;
    }
  }

  /**
   * 没有说明的结果码：未登录时多半是要求登录（实测作品列表、搜索返回 50），按需要登录提示。
   * 50 在「有登录信息」时说明快手没认这份登录（过期或服务端判成匿名）。
   */
  async explain(err, options) {
    if (!err || err.code !== 'KS_ERROR') return err;
    const cred = (await this.credentials()) || {};
    const login = loginFromCookie(cred.cookie);
    const is50 = Number(err.result) === 50;
    if (login.loggedIn) {
      if (is50) {
        if (login.creatorOnly) {
          return ksError('KS_SESSION', MESSAGES.KS_CREATOR_ONLY, { result: 50, scope: 'creator_only' });
        }
        return ksError('KS_SESSION', MESSAGES.KS_SESSION, { result: 50 });
      }
      return err;
    }
    return ksError('KS_LOGIN', (options && options.loginMessage) || MESSAGES.KS_LOGIN, { result: err.result });
  }

  /** 作品详情；网页接口被签名/登录挡住时读移动分享页（不需要登录） */
  async photo(photoId, options) {
    const o = options || {};
    const id = String(photoId || '').trim();
    if (!validId(id)) throw invalid('作品 ID 无效');
    let item = null;
    let blocked = null;
    try {
      const detail = await this.gql('visionVideoDetail', { photoId: id, page: 'detail' }, Q_DETAIL, {
        referer: `${this.webBase}/short-video/${id}`,
        signal: o.signal
      });
      item = photoItem(detail.photo, detail.author);
      if (item && hasMedia(item)) return item;
    } catch (e) {
      if (e && e.code === 'ABORTED') throw e;
      blocked = e;
    }
    const mobile = await this.mobilePhoto(id, o).catch((e) => {
      if (e && e.code === 'ABORTED') throw e;
      return null;
    });
    if (mobile && hasMedia(mobile)) {
      if (item) {
        mobile.author = item.author.name ? item.author : mobile.author;
        if (!mobile.caption && item.caption) {
          mobile.caption = item.caption;
          mobile.title = item.title;
        }
      }
      return mobile;
    }
    if (!item) throw blocked || ksError('KS_NOT_FOUND', '作品不存在、已删除或仅作者可见');
    return item;
  }

  async mobilePhoto(photoId, options) {
    const o = options || {};
    const id = String(photoId || '').trim();
    // 分享页分几种路径：普通作品 photo，概念图 concept-photo，长视频 long-video
    let fallback = null;
    let hadCookie = false;
    for (const kind of ['photo', 'concept-photo', 'long-video']) {
      await this.throttle(o.signal);
      const base = await this.requestOptions(o.signal);
      if (base.cookie) hadCookie = true;
      const res = await this.http.request(`${this.mobileBase}/fw/${kind}/${encodeURIComponent(photoId)}`, {
        cookie: base.cookie,
        ua: 'mobile',
        responseType: 'text',
        signal: o.signal,
        timeout: 20000
      });
      if (!res.ok) continue;
      const item = mobileItem(parseMobileState(res.data));
      if (!item) continue;
      // 分享页里的 photoId 是数字内部编号，条目一律用请求时的编号，历史和「已下载」标记才对得上
      if (validId(id) && item.id !== id) {
        item.id = id;
        item.url = pageUrl(id, item.kind);
      }
      if (!fallback) fallback = item;
      if (hasMedia(item)) return item;
    }
    // 已登录 Cookie 被风控/异常时，匿名再试一次公开移动分享页
    if (hadCookie) {
      await this.throttle(o.signal);
      const res = await this.http.request(`${this.mobileBase}/fw/photo/${encodeURIComponent(photoId)}`, {
        cookie: '',
        ua: 'mobile',
        responseType: 'text',
        signal: o.signal,
        timeout: 20000
      });
      if (res && res.ok) {
        const item = mobileItem(parseMobileState(res.data));
        if (item) {
          if (validId(id) && item.id !== id) {
            item.id = id;
            item.url = pageUrl(id, item.kind);
          }
          if (hasMedia(item)) return item;
          if (!fallback) fallback = item;
        }
      }
    }
    return fallback;
  }

  async profile(userId, options) {
    const o = options || {};
    const id = String(userId || '').trim();
    if (!validId(id)) throw invalid('快手号无效');
    const payload = await this.gql('visionProfile', { userId: id }, Q_PROFILE, {
      referer: `${this.webBase}/profile/${id}`,
      signal: o.signal
    });
    return profileOf(payload, id);
  }

  /** 主页作品一页：{ items, pcursor, done } */
  async profilePage(userId, pcursor, options) {
    const o = options || {};
    const id = String(userId || '').trim();
    if (!validId(id)) throw invalid('快手号无效');
    const payload = await this.gql('visionProfilePhotoList', { userId: id, pcursor: String(pcursor || ''), page: 'profile' }, Q_PROFILE_FEED, {
      referer: `${this.webBase}/profile/${id}`,
      signal: o.signal
    });
    const next = String(payload.pcursor || '');
    const items = feedItems(payload.feeds);
    return { items, pcursor: next, done: !items.length || !next || next === NO_MORE };
  }

  /** 连续翻页读取主页作品，最多 maxItems 条 */
  async profileItems(userId, options) {
    const o = options || {};
    const max = Math.max(1, Number(o.maxItems) || 300);
    const items = [];
    const seen = new Set();
    let pcursor = String(o.pcursor || '');
    let done = false;
    const maxPages = Math.ceil(max / 5) + 5;
    for (let page = 0; page < maxPages && items.length < max; page++) {
      if (page > 0) await this.sleep(this.pageGap, o.signal);
      const r = await this.profilePage(userId, pcursor, o);
      for (const it of r.items) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        items.push(it);
      }
      if (typeof o.onProgress === 'function') o.onProgress({ loaded: items.length });
      const stuck = r.pcursor === pcursor;
      pcursor = r.pcursor;
      if (r.done || stuck) {
        done = true;
        break;
      }
    }
    return { items: items.slice(0, max), pcursor, done, truncated: !done || items.length > max };
  }

  /** 搜索一页：{ items, pcursor, sessionId, done } */
  async search(keyword, options) {
    const o = options || {};
    const word = cleanText(keyword, 100);
    if (!word) throw invalid('请输入搜索关键词');
    const payload = await this.gql('visionSearchPhoto', {
      keyword: word,
      pcursor: String(o.pcursor || ''),
      searchSessionId: String(o.sessionId || ''),
      page: 'search'
    }, Q_SEARCH, {
      referer: `${this.webBase}/search/video?searchKey=${encodeURIComponent(word)}`,
      loginMessage: SEARCH_LOGIN,
      signal: o.signal
    });
    const next = String(payload.pcursor || '');
    const items = feedItems(payload.feeds);
    return {
      items,
      pcursor: next,
      sessionId: String(payload.searchSessionId || o.sessionId || ''),
      done: !items.length || !next || next === NO_MORE
    };
  }

  /** 直播间状态与播放地址（直播间页面里下发的数据） */
  async live(userId, options) {
    const o = options || {};
    const id = String(userId || '').trim();
    if (!validId(id)) throw invalid('主播的快手号无效');
    await this.throttle(o.signal);
    const base = await this.requestOptions(o.signal);
    const res = await this.http.request(`${this.liveBase}/u/${encodeURIComponent(id)}`, {
      cookie: base.cookie,
      ua: base.ua,
      referer: `${this.liveBase}/`,
      headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
      responseType: 'text',
      signal: o.signal,
      timeout: 20000
    });
    if (res.status === 403 || res.status === 429) throw ksError('KS_RISK', MESSAGES.KS_RISK, { status: res.status });
    if (!res.ok) throw ksError('HTTP_ERROR', `直播间页面返回 ${res.status}`, { status: res.status });
    const state = parseInitialState(res.data);
    if (!state) {
      if (/captcha/i.test(String(res.data || ''))) throw ksError('KS_CAPTCHA', MESSAGES.KS_CAPTCHA);
      throw ksError('KS_PAGE', '没有读到直播间数据（可能被风控拦截，或快手改了页面结构），请稍后再试');
    }
    return liveRoom(state, id);
  }

  /**
   * 测试用：webBase 被指到本机模拟服务时，短链域名和快手域名互相映射，
   * 这样 resolveShort 的跳转链路也能在本机跑通（生产上 webBase 就是快手本身，这里原样返回）。
   */
  testMap(url, back) {
    const base = String(this.webBase || '').replace(/\/$/, '');
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(base)) return String(url || '');
    const src = String(url || '');
    if (back) return src.replace(new RegExp('^' + base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'https://www.kuaishou.com');
    return src.replace(/^https?:\/\/(v\.kuaishou\.com|www\.kuaishou\.com|v\.m\.chenzhongtech\.com)/i, base);
  }

  /** 短链接：只看跳转地址，跳到能识别的作品 / 主页 / 直播间就停 */
  async resolveShort(url, options) {
    const o = options || {};
    let current = this.testMap(url, false);
    for (let i = 0; i < MAX_SHORT_HOPS; i++) {
      await this.throttle(o.signal);
      const res = await this.http.request(current, { redirect: 'manual', responseType: 'none', ua: 'mobile', signal: o.signal, timeout: 15000 });
      const location = res.status >= 300 && res.status < 400 && res.headers && res.headers.get ? res.headers.get('location') : '';
      if (!location) break;
      current = new URL(location, current).href;
      const t = classifyUrl(current) || classifyUrl(this.testMap(current, true));
      if (t && t.type !== 'short') return t;
    }
    throw invalid('短链接没有跳转到快手作品、主页或直播间，可能已经失效');
  }

  /** 把识别出的链接展开成一个来源：作品 / 主页作品 / 直播间 */
  async resolve(target, options) {
    const o = options || {};
    let t = target;
    if (t.type === 'short') t = Object.assign({ input: target.input }, await this.resolveShort(t.url, o));
    if (t.type === 'photo') {
      const item = await this.photo(t.id, o);
      return {
        key: `photo:${item.id}`,
        kind: 'photo',
        title: item.title,
        cover: item.cover,
        url: item.url,
        author: item.author,
        items: [item]
      };
    }
    if (t.type === 'profile' || t.type === 'user') return this.profileSource(t.id, o);
    if (t.type === 'live') {
      const room = await this.live(t.id, o);
      return { key: `live:${room.userId}`, kind: 'live', title: room.name, cover: room.avatar, url: room.url, live: room, items: [] };
    }
    throw invalid('不支持的链接');
  }

  async profileSource(userId, options) {
    const o = options || {};
    let user = null;
    try {
      user = await this.profile(userId, o);
    } catch (e) {
      if (e && (e.code === 'ABORTED' || e.code === 'INVALID')) throw e;
      user = null;
    }
    const list = await this.profileItems(userId, o);
    const name = (user && user.name) || (list.items[0] && list.items[0].author.name) || String(userId);
    return {
      key: `profile:${userId}`,
      kind: 'profile',
      title: name,
      folder: name,
      cover: (user && user.avatar) || (list.items[0] && list.items[0].author.avatar) || '',
      url: `https://www.kuaishou.com/profile/${userId}`,
      user: user || { id: String(userId), name, avatar: '', description: '', fans: 0, works: 0 },
      items: list.items,
      pcursor: list.pcursor,
      done: list.done,
      truncated: list.truncated
    };
  }
}

module.exports = {
  WEB_BASE,
  LIVE_BASE,
  MOBILE_BASE,
  NO_MORE,
  MESSAGES,
  CONSUMER_WEB_TICKETS,
  CREATOR_TICKETS,
  LOGIN_TICKETS,
  isCreatorTicketName,
  isTicketName,
  isWebTicketName,
  Q_DETAIL,
  Q_PROFILE,
  Q_PROFILE_FEED,
  Q_SEARCH,
  KsClient,
  ksError,
  invalid,
  resultError,
  validId,
  cleanText,
  isBlankText,
  captionOf,
  titleOf,
  webUrl,
  imageUrl,
  parseCount,
  parseCookieHeader,
  mergeCookies,
  loginFromCookie,
  loginCheck,
  extractUrls,
  classifyUrl,
  parseInput,
  parseUserInput,
  representations,
  photoItem,
  mobileItem,
  atlasMedia,
  singleMedia,
  cdnHosts,
  feedItems,
  feedFromPayload,
  feedGate,
  pageState,
  userFromPayload,
  profileOf,
  hasMedia,
  isHlsUrl,
  chooseRep,
  pickVideo,
  parseInitialState,
  parseMobileState,
  decodeInitState,
  liveStreams,
  liveRoom,
  pickLiveStream
};
