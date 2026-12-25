/**
 * 主页/搜索读取窗口的 preload：在 document_start 把网络旁路脚本注入页面主世界。
 *
 * 脚本内容在 lib/net-hook.js（只旁路读页面自己带签名的接口响应，不改请求和响应）；
 * 这里只负责注入。挂在浏览窗口上之后，页面自己的 /rest/v/profile/feed 等响应
 * 就会落进 window.__ksNet，browse.js 每轮取走解析。
 */

'use strict';

const { HOOK } = require('./net-hook');

try {
  const { webFrame } = require('electron');
  if (webFrame && typeof webFrame.executeJavaScript === 'function') {
    // preload 在页面脚本之前跑，这里注入的就是主世界的 window
    webFrame.executeJavaScript(HOOK).catch(() => {});
  }
} catch (e) { /* 没有 webFrame 就别拦，browse.js 会自己再注入一次 */ }
