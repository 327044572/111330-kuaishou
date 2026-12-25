/**
 * 主世界网络旁路脚本（字符串）。
 *
 * 快手主页的作品卡片是 <div class="card-container">，点击走 Vue 事件弹播放层，
 * 整页没有一个 <a href="/short-video/...">，所以不能靠 DOM 找作品。
 * 主页列表和搜索列表都是页面自己带 __NS_hxfalcon 签名请求
 * /rest/v/profile/feed、/rest/v/search/feed、/rest/v/profile/user（或 /graphql），
 * 再交给前端渲染。这里把 fetch / XMLHttpRequest 包一层，只旁路克隆读 JSON，
 * 不改原请求参数、不改原响应；截到的数据放进主世界的 window.__ksNet 里。
 *
 * 由 lib/browse-preload.js 在 document_start 注入（webFrame.executeJavaScript 进主世界），
 * browse.js 每轮用 executeJavaScript 把新到的记录取走（splice），所以不会重复计数。
 */

'use strict';

const HOOK = `(function () {
  if (window.__ksNet) return 'already';
  var st = {
    feeds: [],   // 主页 / 搜索 / GraphQL 的列表响应
    users: [],   // 主页信息响应
    last: null,  // 最近一次截到的请求（kind / result / at）
    at: Date.now()
  };
  window.__ksNet = st;

  function kindOf(url) {
    var u = String(url || '');
    if (/\\/rest\\/(?:v\\/profile\\/feed|n\\/feed\\/profile)|\\/live_api\\/profile\\/public/.test(u)) return 'feed';
    // 现网主页头部信息走 /rest/v/profile/get（旧版是 /rest/v/profile/user，直播主页走 /live_api/baseuser/userinfo/byid）
    if (/\\/rest\\/v\\/profile\\/(get|user|otherUser)|\\/live_api\\/baseuser\\/userinfo\\/byid/.test(u)) return 'user';
    if (/\\/rest\\/v\\/search\\/feed/.test(u)) return 'search';
    if (/\\/graphql/.test(u)) return 'graphql';
    return '';
  }

  function push(kind, url, text) {
    try {
      if (!text || text.length < 2 || text.length > 4000000) return;
      var body = typeof text === 'string' ? JSON.parse(text) : text;
      if (!body || typeof body !== 'object') return;
      var res = body.result;
      if (res == null && body.data && body.data.result != null) res = body.data.result;
      st.last = { kind: kind, result: res, at: Date.now(), url: String(url || '').slice(0, 200) };
      var rec = { kind: kind, at: Date.now(), body: body };
      if (kind === 'user') {
        st.users.push(rec);
        if (st.users.length > 10) st.users.shift();
      } else {
        st.feeds.push(rec);
        if (st.feeds.length > 80) st.feeds.shift();
      }
    } catch (e) { /* 不是 JSON 或太大，忽略 */ }
  }

  // fetch：先克隆响应再读文本，页面照常用自己的那一份
  try {
    var origFetch = window.fetch;
    if (typeof origFetch === 'function') {
      window.fetch = function (input, init) {
        var url = typeof input === 'string' ? input : (input && input.url) || '';
        var kind = kindOf(url);
        var p = origFetch.apply(this, arguments);
        if (!kind) return p;
        return p.then(function (resp) {
          try {
            var copy = resp.clone();
            copy.text().then(function (text) { push(kind, url, text); })['catch'](function () {});
          } catch (e) { /* 有些响应不能克隆 */ }
          return resp;
        }, function (err) { throw err; });
      };
    }
  } catch (e) { /* 忽略 */ }

  // XMLHttpRequest：axios 之类走这条
  try {
    var origOpen = XMLHttpRequest.prototype.open;
    var origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      try { this.__ksUrl = String(url || ''); } catch (e) { /* 忽略 */ }
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      try {
        var xhr = this;
        var kind = kindOf(xhr.__ksUrl);
        if (kind) {
          xhr.addEventListener('load', function () {
            try {
              var text = '';
              var type = xhr.responseType;
              if (!type || type === 'text') text = xhr.responseText;
              else if (type === 'json' && xhr.response) text = JSON.stringify(xhr.response);
              push(kind, xhr.__ksUrl, text);
            } catch (e) { /* 忽略 */ }
          });
        }
      } catch (e) { /* 忽略 */ }
      return origSend.apply(this, arguments);
    };
  } catch (e) { /* 忽略 */ }

  return 'ok';
})()`;

/** 把新到的记录取走；记录的是响应体本身，交给 ks.feedFromPayload / userFromPayload 解析 */
const READ_NET_JS = `(function () {
  var st = window.__ksNet;
  if (!st) return { ready: false, feeds: [], users: [], last: null };
  var feeds = st.feeds.splice(0, st.feeds.length);
  var users = st.users.splice(0, st.users.length);
  return { ready: true, feeds: feeds, users: users, last: st.last || null };
})()`;

module.exports = { HOOK, READ_NET_JS };
