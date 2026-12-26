/**
 * 快手作品下载：视频按画质下载（备用地址依次重试、地址过期时重新获取一次），
 * 图集保存成文件夹；文件名按命名模板生成。所有下载都走保持器的下载中心。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const ks = require('./ks');

const REFERER = 'https://www.kuaishou.com/';
const DEFAULT_TEMPLATE = '{title}';
const MAX_DIR_DEPTH = 4;

const VARIABLES = [
  { name: 'title', desc: '标题（去掉话题标签）' },
  { name: 'author', desc: '作者昵称' },
  { name: 'authorId', desc: '作者快手号' },
  { name: 'id', desc: '作品 ID' },
  { name: 'date', desc: '发布日期' },
  { name: 'quality', desc: '画质' }
];

const SAMPLE = {
  id: '3xsample',
  kind: 'video',
  title: '周末去海边看日出',
  author: { id: 'ks_demo', name: '快手用户' },
  timestamp: Date.UTC(2026, 4, 1, 4)
};

function pad(n, width) {
  return String(n).padStart(width || 2, '0');
}

function formatDate(ms) {
  const n = Number(ms) || 0;
  if (!n) return '';
  const d = new Date(n);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function extOf(url, fallback) {
  try {
    const m = new URL(url).pathname.match(/\.(jpe?g|png|webp|gif|heic|mp3|m4a|aac|mp4)$/i);
    return m ? `.${m[1].toLowerCase().replace('jpeg', 'jpg')}` : fallback;
  } catch (e) {
    return fallback;
  }
}

function unknownVariables(template) {
  const known = new Set(VARIABLES.map((v) => v.name));
  const out = [];
  for (const m of String(template || '').matchAll(/\{(\w+)\}/g)) {
    if (!known.has(m[1]) && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

function templateVars(item, quality) {
  const a = item.author || {};
  return {
    title: ks.isBlankText(item.title) ? ks.titleOf(item.caption, item.id) : item.title,
    author: a.name || '',
    authorId: a.id || '',
    id: item.id,
    date: formatDate(item.timestamp),
    quality: quality || ''
  };
}

/**
 * 命名模板 → { dirs: 子目录[], stem: 文件名主干 }。变量值里的斜杠不会生成子目录，只有模板里的 / 会。
 */
function renderName(template, vars, util) {
  // sanitizeFilename 遇到空串会返回兜底名，空段要先去掉
  const clean = (s) => {
    const t = String(s == null ? '' : s).trim();
    return t ? util.sanitizeFilename(t, '_', 80) : '';
  };
  const tpl = String(template || '').trim() || DEFAULT_TEMPLATE;
  const filled = tpl.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] == null ? '' : vars[k]).replace(/[\\/]+/g, ' '));
  const parts = filled.split(/[\\/]+/).map(clean).filter(Boolean);
  const stem = parts.pop() || clean(vars.title) || clean(vars.id) || '快手作品';
  return { dirs: parts.slice(0, MAX_DIR_DEPTH), stem };
}

/** 页面传回来的条目只保留已知字段，地址只接受 http(s) */
function sanitizeItem(raw) {
  if (!raw || typeof raw !== 'object' || !ks.validId(raw.id)) return null;
  const id = String(raw.id);
  const kind = raw.kind === 'atlas' ? 'atlas' : 'video';
  const a = raw.author && typeof raw.author === 'object' ? raw.author : {};
  const m = raw.media && typeof raw.media === 'object' ? raw.media : {};
  const urls = (list, max) => (Array.isArray(list) ? list : []).slice(0, max).map(ks.webUrl).filter(Boolean);
  const imgUrls = (list, max) => (Array.isArray(list) ? list : []).slice(0, max).map(ks.imageUrl).filter(Boolean);
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0);
  const reps = (Array.isArray(m.reps) ? m.reps : []).slice(0, 24).map((r) => {
    const url = r && ks.webUrl(r.url);
    if (!url) return null;
    return {
      url,
      backups: urls(r.backups, 6),
      p: num(r.p),
      width: num(r.width),
      height: num(r.height),
      codec: r.codec === 'hevc' ? 'hevc' : 'h264',
      bitrate: num(r.bitrate),
      label: ks.cleanText(r.label, 40)
    };
  }).filter(Boolean);
  const caption = ks.captionOf({ caption: raw.caption });
  const rawTitle = ks.cleanText(raw.title, 200);
  return {
    id,
    kind,
    title: ks.isBlankText(rawTitle) ? ks.titleOf(caption, id) : rawTitle,
    caption,
    author: { id: ks.validId(a.id) ? String(a.id) : '', name: ks.cleanText(a.name, 80), avatar: ks.imageUrl(a.avatar) },
    cover: ks.imageUrl(raw.cover),
    duration: num(raw.duration),
    timestamp: num(raw.timestamp),
    likes: num(raw.likes),
    views: num(raw.views),
    media: {
      photoUrl: ks.webUrl(m.photoUrl),
      h265Url: ks.webUrl(m.h265Url),
      reps,
      images: imgUrls(m.images, 200),
      music: ks.webUrl(m.music)
    },
    url: kind === 'atlas' ? `https://www.kuaishou.com/fw/photo/${id}` : `https://www.kuaishou.com/short-video/${id}`
  };
}

function historyKey(item) {
  return `ks:${item.id}:${item.kind === 'atlas' ? 'atlas' : 'video'}`;
}

function fileSize(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() ? st.size : 0;
  } catch (e) {
    return 0;
  }
}

/**
 * 看文件头判断下回来的是什么。
 * 快手对部分作品只给 HLS 播放列表，直接存下来就是几 KB 到几十 KB 的文本（以前会被当成视频存成 .mp4）。
 * @returns {'mp4'|'webm'|'ts'|'flv'|'hls'|'text'|''}
 */
function sniffVideo(file) {
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    head = Buffer.alloc(64);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    fs.closeSync(fd);
    head = head.slice(0, n);
  } catch (e) {
    return '';
  }
  if (!head.length) return '';
  const text = head.toString('latin1');
  if (text.startsWith('#EXTM3U')) return 'hls';
  if (/^\s*(?:<!doctype|<html|<\?xml|\{|\[)/i.test(text)) return 'text';
  // MP4 / 分片 MP4：前 4 字节是长度，第 5-8 字节是 box 类型
  if (/^(ftyp|styp|moov|mdat|free|skip|wide|pnot)$/.test(text.slice(4, 8))) return 'mp4';
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'webm';
  if (head[0] === 0x47 && (head.length < 189 || head[188] === 0x47)) return 'ts';
  if (text.startsWith('FLV')) return 'flv';
  return '';
}

/** 文件头看起来是能播放的视频 */
function isVideoKind(kind) {
  return kind === 'mp4' || kind === 'webm' || kind === 'ts' || kind === 'flv';
}

/** 看文件头判断是不是 WebP 图片（兼容扩展名被 CDN 标成 .jpg 但内容仍是 WebP 的情况） */
function isWebpFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(12);
    const n = fs.readSync(fd, head, 0, 12, 0);
    return n === 12 && head.slice(0, 4).toString('latin1') === 'RIFF' && head.slice(8, 12).toString('latin1') === 'WEBP';
  } catch (e) {
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch (e) { /* ignore */ }
  }
}

/** 下回来的不是视频时给用户看得懂的原因（在 createDownloader 里用 deps.util 拼） */
function notVideoError(u, kind) {
  if (kind === 'hls') return u.userError('这个地址返回的是 HLS 播放列表（.m3u8），不是能直接下载的视频文件，已换下一个地址重试');
  if (kind === 'text') return u.userError('快手返回的是说明页，不是视频文件（地址可能已过期），已换下一个地址重试');
  return u.userError('下载到的文件不是可识别的视频，已换下一个地址重试');
}

/**
 * @param {object} deps { app, util, client?, ua? }
 *   client 用来在地址失效时重新取详情（KsClient 或同样有 photo(id) 的对象）
 */
function createDownloader(deps) {
  const { app, util } = deps;
  const headers = () => ({ Referer: REFERER, 'User-Agent': deps.ua || app.UA.desktop });
  const client = () => (typeof deps.client === 'function' ? deps.client() : deps.client);

  function ensureDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function isTransientError(err) {
    if (!err || err.code === 'ABORTED' || err.code === 'TOOL_MISSING') return false;
    const code = String(err.code || '');
    const msg = String(err.message || '');
    if (code === 'NETWORK' || code === 'TIMEOUT' || code === 'DOWNLOAD_FAILED') {
      return !/HTTP\s+(?:401|403|404|410)\b/i.test(msg);
    }
    if (code === 'TOOL_FAILED') return /(?:50[0-4]|408|429|timeout|reset|ECONN|timed out)/i.test(msg);
    return false;
  }

  function delay(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const e = new Error('已取消');
        e.code = 'ABORTED';
        return reject(e);
      }
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        const e = new Error('已取消');
        e.code = 'ABORTED';
        reject(e);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function refresh(job, item) {
    const c = client();
    if (!c) return null;
    job.update({ text: '下载地址失效，正在重新获取…' });
    try {
      return await c.photo(item.id, { signal: job.signal });
    } catch (err) {
      if (job.signal.aborted || (err && err.code === 'ABORTED')) throw err;
      return null;
    }
  }

  /** 列表里看着像视频、重新取详情才发现是图集（图片作品）的情况 */
  function refreshToAtlas(current) {
    return !!(current && current.kind === 'atlas' && current.media && current.media.images && current.media.images.length);
  }

  function canConvertImage() {
    const m = app && app.media;
    if (!m || typeof m.ffmpeg !== 'function') return false;
    if (typeof m.has === 'function' && !m.has('ffmpeg')) return false;
    return true;
  }

  /**
   * 如果文件是 WebP 且开启了转 JPG，则调用 ffmpeg 转成高质量 JPG。
   * 缺少 ffmpeg 或转换失败时保留原文件，不中断下载。
   * @returns {Promise<{path: string, converted: boolean, keptWebp: boolean}>}
   */
  async function maybeConvertWebpToJpg(file, prefs, signal) {
    if (!file || (prefs && prefs.convertToJpg === false)) {
      return { path: file, converted: false, keptWebp: false };
    }
    const ext = path.extname(file).toLowerCase();
    const isWebp = ext === '.webp' || ((ext === '.jpg' || ext === '.jpeg' || !ext) && isWebpFile(file));
    if (!isWebp) return { path: file, converted: false, keptWebp: false };
    if (!canConvertImage()) return { path: file, converted: false, keptWebp: true };
    const dir = path.dirname(file);
    const stem = path.basename(file, path.extname(file));
    const inName = path.basename(file);
    const targetPath = ext === '.jpg' ? file : util.uniquePath(dir, `${stem}.jpg`);
    const tmpName = `.${path.basename(targetPath)}.converting.jpg`;
    const tmpPath = path.join(dir, tmpName);
    try {
      await app.media.ffmpeg(['-i', inName, '-q:v', '2', tmpName], { cwd: dir, signal });
      if (fileSize(tmpPath) <= 0) {
        try { fs.unlinkSync(tmpPath); } catch (e) { /* ignore */ }
        return { path: file, converted: false, keptWebp: true };
      }
      if (targetPath === file) {
        fs.renameSync(tmpPath, file);
      } else {
        fs.renameSync(tmpPath, targetPath);
        try { fs.unlinkSync(file); } catch (e) { /* ignore */ }
      }
      return { path: targetPath, converted: true, keptWebp: false };
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch (e) { /* ignore */ }
      if ((signal && signal.aborted) || (err && err.code === 'ABORTED')) throw err;
      return { path: file, converted: false, keptWebp: true };
    }
  }

  async function saveCover(job, item, dir, stem, prefs) {
    if (!item.cover) return '';
    try {
      job.update({ text: '保存封面' });
      const filename = path.basename(util.uniquePath(dir, `${stem}${extOf(item.cover, '.jpg')}`));
      const r = await app.downloadFile({ url: item.cover, filename, dir, headers: headers() });
      const conv = await maybeConvertWebpToJpg(r.path, prefs, job.signal);
      return conv.path;
    } catch (err) {
      if (job.signal.aborted || (err && err.code === 'ABORTED')) throw err;
      return '';
    }
  }

  /**
   * 把 HLS 分片合片成 mp4：ffmpeg 边下边拼（-c copy 不重新编码）。
   * 直接下载 .m3u8 只会得到一个几 KB 的播放列表，这正是「下回来只有几十 KB」的原因。
   */
  async function fetchHls(job, url, dir, filename, o) {
    const finalPath = path.join(dir, filename);
    const part = path.join(dir, `.${filename}.part.mp4`);
    const from = Number(o.from) || 0;
    const to = o.to === undefined ? 100 : Number(o.to);
    job.update({ text: `${o.text || '下载视频'} · HLS 分片合片` });
    try {
      await app.media.fromStream(url, part, {
        headers: headers(),
        duration: o.duration || 0,
        signal: job.signal,
        onProgress: (p) => {
          const percent = Number.isFinite(p && p.percent)
            ? p.percent
            : (o.duration ? Math.min(99, ((p && p.seconds) || 0) / o.duration * 100) : 0);
          job.update({ percent: from + ((to - from) * percent) / 100, text: `${o.text || '下载视频'} · HLS 分片合片` });
        }
      });
      const kind = sniffVideo(part);
      if (!isVideoKind(kind)) throw notVideoError(util, kind);
      fs.renameSync(part, finalPath);
      return finalPath;
    } catch (err) {
      try { fs.unlinkSync(part); } catch (e) { /* ignore */ }
      throw err;
    }
  }

  /** 下载一个视频地址；不是视频文件（播放列表、说明页）时抛错，让调用方换下一个地址 */
  async function fetchVideo(job, url, filename, dir, o) {
    if (ks.isHlsUrl(url)) return fetchHls(job, url, dir, filename, o);
    const [file] = await app.downloadAll(job, [{ url, filename, dir, headers: headers() }], {
      from: Number(o.from) || 0,
      to: o.to === undefined ? 100 : Number(o.to),
      text: o.text || '下载视频'
    });
    const kind = sniffVideo(file);
    if (!isVideoKind(kind)) {
      try { fs.unlinkSync(file); } catch (e) { /* ignore */ }
      // 地址没带 .m3u8 但下回来是播放列表：改用 ffmpeg 合片
      if (kind === 'hls') return fetchHls(job, url, dir, filename, o);
      throw notVideoError(util, kind);
    }
    return file;
  }

  async function runVideo(job, item, dir, stem, prefs, picked) {
    let current = item;
    let pick = picked;
    const withCover = !!(prefs.saveCover && item.cover);
    let lastErr = null;
    for (let round = 0; round < 2; round++) {
      if (!pick) {
        if (round > 0) break;
        current = await refresh(job, current) || current;
        if (refreshToAtlas(current)) return runAtlas(job, current, dir, stem, prefs);
        pick = ks.pickVideo(current, prefs);
        if (!pick) throw util.userError('没有找到这个作品可下载的视频地址');
      }
      const filename = path.basename(util.uniquePath(dir, `${stem}.mp4`));
      for (const url of [pick.url].concat(pick.backups || [])) {
        let retriedUrl = false;
        while (true) {
          job.throwIfCanceled();
          try {
            const file = await fetchVideo(job, url, filename, dir, {
              from: 0,
              to: withCover ? 96 : 100,
              duration: current.duration,
              text: `下载视频 · ${pick.label}`
            });
            const size = fileSize(file);
            if (!size) throw util.userError('下载到的视频是空文件');
            const cover = withCover ? await saveCover(job, current, dir, stem, prefs) : '';
            return {
              path: file,
              files: cover ? [file, cover] : [file],
              size,
              quality: pick.label
            };
          } catch (err) {
            if (job.signal.aborted || (err && err.code === 'ABORTED')) throw err;
            // 缺 ffmpeg 时换地址也没用，直接把「去装组件」的提示交给界面
            if (err && err.code === 'TOOL_MISSING') throw err;
            lastErr = err;
            if (!retriedUrl && isTransientError(err)) {
              retriedUrl = true;
              await delay(Number(deps.retryDelayMs) || 350, job.signal);
              continue;
            }
            break;
          }
        }
      }
      if (round === 0) {
        const fresh = await refresh(job, current);
        if (!fresh) break;
        current = fresh;
        if (refreshToAtlas(current)) return runAtlas(job, current, dir, stem, prefs);
        pick = ks.pickVideo(current, prefs);
      }
    }
    throw lastErr || util.userError('视频下载失败');
  }

  async function runAtlas(job, item, dir, stem, prefs) {
    let current = item;
    if (!current.media.images.length) {
      current = await refresh(job, current) || current;
      if (!current.media || !current.media.images || !current.media.images.length) {
        throw util.userError('没有找到这个图集的图片地址');
      }
    }
    const images = current.media.images;
    const folder = ensureDir(util.uniquePath(dir, stem));
    const width = images.length >= 100 ? 3 : 2;
    const parts = images.map((url, i) => ({ url, filename: `${pad(i + 1, width)}${extOf(url, '.jpg')}`, dir: folder, headers: headers() }));
    if (prefs.atlasMusic && current.media.music) {
      parts.push({ url: current.media.music, filename: `背景音乐${extOf(current.media.music, '.m4a')}`, dir: folder, headers: headers() });
    }
    const files = await app.downloadAll(job, parts, { text: `下载图集（${images.length} 张）` });
    let webpKept = 0;
    let converted = 0;
    for (let i = 0; i < images.length && i < files.length; i++) {
      job.throwIfCanceled();
      const conv = await maybeConvertWebpToJpg(files[i], prefs, job.signal);
      files[i] = conv.path;
      if (conv.converted) {
        converted += 1;
        job.update({ text: `正在转换图片格式（${converted}）…` });
      } else if (conv.keptWebp) {
        webpKept += 1;
      }
    }
    if (prefs.saveCover && current.cover) {
      const cover = await saveCover(job, current, folder, '封面', prefs);
      if (cover) files.push(cover);
    }
    const hint = webpKept > 0 ? ` · ${webpKept} 张 .webp 未转 JPG（安装 ffmpeg 后自动转换）` : '';
    if (hint) job.update({ text: `图集已保存${hint}` });
    return {
      path: folder,
      dir: folder,
      files,
      size: files.reduce((sum, f) => sum + fileSize(f), 0),
      quality: `图集 ${images.length} 张`,
      ...(webpKept > 0 ? { note: `${webpKept} 张 .webp 未转 JPG，安装 ffmpeg 组件后可自动转成 JPG` } : {})
    };
  }

  /**
   * 下载一个作品。opts: { prefs, folder }；folder 是相对下载目录的子文件夹（主页批量下载时为作者名）
   */
  async function runItem(job, item, opts) {
    const o = opts || {};
    const prefs = o.prefs || {};
    const rawFolder = String(o.folder || '').trim();
    const folder = rawFolder ? util.sanitizeFilename(rawFolder, '快手', 80) : '';
    const base = folder ? app.subDir(folder) : app.downloadDir();
    const pick = item.kind === 'atlas' ? null : ks.pickVideo(item, prefs);
    const quality = item.kind === 'atlas' ? '图集' : (pick ? pick.label : '');
    const { dirs, stem } = renderName(prefs.nameTemplate, templateVars(item, quality), util);
    const dir = ensureDir(dirs.length ? path.join(base, ...dirs) : base);
    job.update({ text: '准备下载' });
    if (item.kind === 'atlas') return runAtlas(job, item, dir, stem, prefs);
    return runVideo(job, item, dir, stem, prefs, pick);
  }

  function preview(template) {
    const tpl = String(template || '').trim() || DEFAULT_TEMPLATE;
    const r = renderName(tpl, templateVars(SAMPLE, '1080P'), util);
    return {
      sample: r.dirs.concat(`${r.stem}.mp4`).join(' / '),
      unknown: unknownVariables(tpl),
      variables: VARIABLES
    };
  }

  return { runItem, preview, headers };
}

module.exports = {
  REFERER,
  VARIABLES,
  DEFAULT_TEMPLATE,
  createDownloader,
  sanitizeItem,
  historyKey,
  renderName,
  unknownVariables,
  templateVars,
  formatDate,
  extOf,
  sniffVideo,
  isWebpFile
};
