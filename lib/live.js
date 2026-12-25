/**
 * 快手直播录制与开播监控。
 *
 * 录制：ffmpeg 把直播流原样写成一段段 .ts（进程被杀或断电最多丢最后几秒），
 * 断流后重新取直播间地址续录，连续两次确认下播才结束；停止后合并成 mp4（或按分段各存一个 mp4）。
 * 上次异常退出留下的片段可以事后合并。
 * 监控：按间隔逐个检查关注的主播，开播就自动开始录制；遇到验证码或风控自动放慢。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const ks = require('./ks');

const LIVE_DIR = '直播录制';
const PART_RE = /^(.+)\.part(\d{3,})\.ts$/;
const MIN_PART_BYTES = 1024;
const DEFAULT_SEGMENT_SECONDS = 300;
const OFFLINE_CONFIRM = 2;
const MAX_RECORDINGS = 20;
const LIVE_REFERER = 'https://live.kuaishou.com/';

function pad(n, width) {
  return String(n).padStart(width || 2, '0');
}

function stamp(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
}

function sizeOf(file) {
  try {
    return fs.statSync(file).size;
  } catch (e) {
    return 0;
  }
}

function listParts(dir, stem) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    return [];
  }
  const out = [];
  for (const name of names) {
    const m = name.match(PART_RE);
    if (!m || m[1] !== stem) continue;
    const file = path.join(dir, name);
    out.push({ file, n: Number(m[2]), size: sizeOf(file) });
  }
  return out.sort((a, b) => a.n - b.n);
}

function nextPartNumber(dir, stem) {
  const parts = listParts(dir, stem);
  return parts.length ? parts[parts.length - 1].n + 1 : 0;
}

function concatList(files) {
  const quote = (name) => `'${name.replace(/'/g, "'\\''")}'`;
  return `ffconcat version 1.0\n${files.map((f) => `file ${quote(path.basename(f))}`).join('\n')}\n`;
}

function sleepQuiet(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

function recordArgs(url, pattern, startNumber, segmentSeconds, ua) {
  return [
    '-rw_timeout', '15000000',
    '-headers', `Referer: ${LIVE_REFERER}\r\nUser-Agent: ${ua}\r\n`,
    '-i', url,
    '-map', '0:v?', '-map', '0:a?',
    '-c', 'copy',
    '-f', 'segment',
    '-segment_time', String(segmentSeconds),
    '-segment_format', 'mpegts',
    '-segment_start_number', String(startNumber),
    '-reset_timestamps', '1',
    pattern
  ];
}

/**
 * @param {object} deps
 *   app, util
 *   client: () => KsClient
 *   prefs: () => 当前设置（liveQuality / liveCodec / liveSplitMinutes / liveKeepParts）
 *   emit(type, data)
 *   timing: 测试用 { reconnectDelay, maxReconnects, tick, stableMs }
 */
function createRecorder(deps) {
  const { app, util } = deps;
  const emit = deps.emit || (() => {});
  const timing = Object.assign({ reconnectDelay: 5000, maxReconnects: 30, tick: 2000, stableMs: 60000 }, deps.timing || {});
  const sessions = new Map();

  function snapshot(s) {
    return {
      userId: s.userId,
      name: s.name,
      title: s.title,
      avatar: s.avatar,
      url: s.url,
      startedAt: s.startedAt,
      jobId: s.jobId,
      auto: s.auto,
      state: s.state,
      label: s.label,
      seconds: Math.round(s.seconds),
      bytes: s.bytes,
      dir: s.dir
    };
  }

  function list() {
    return Array.from(sessions.values()).map(snapshot);
  }

  function changed() {
    emit('live', { recordings: list() });
  }

  function isRecording(userId) {
    return sessions.has(String(userId));
  }

  function report(job, s) {
    s.bytes = listParts(s.dir, s.stem).reduce((sum, p) => sum + p.size, 0);
    const recorded = `已录 ${util.formatDuration(s.seconds)} · ${util.formatBytes(s.bytes)}`;
    let text = `录制中${s.label ? ` · ${s.label}` : ''} · ${recorded}`;
    if (s.state === 'reconnecting') text = `直播流中断，正在重连… · ${recorded}`;
    else if (s.state === 'finishing') text = `正在整理录制文件… · ${recorded}`;
    else if (s.state === 'starting') text = '正在连接直播流…';
    job.update({ text, received: s.bytes });
    changed();
  }

  /** 把片段整理成最终文件；成功后删除（或改名保留）片段 */
  async function finalizeParts(dir, stem, parts, opts) {
    const o = opts || {};
    const usable = [];
    for (const p of parts) {
      if (p.size >= MIN_PART_BYTES) usable.push(p);
      else try { fs.unlinkSync(p.file); } catch (e) { /* ignore */ }
    }
    if (!usable.length) throw util.userError('没有录到可用的内容');
    const outputs = [];
    const copyArgs = ['-map', '0:v?', '-map', '0:a?', '-c', 'copy', '-movflags', '+faststart'];
    if (o.split || usable.length === 1) {
      for (let i = 0; i < usable.length; i++) {
        const name = usable.length === 1 ? `${stem}.mp4` : `${stem}_${pad(i + 1, 3)}.mp4`;
        const out = util.uniquePath(dir, name);
        await app.media.ffmpeg(['-i', path.basename(usable[i].file)].concat(copyArgs, path.basename(out)), { cwd: dir, signal: o.signal });
        outputs.push(out);
      }
    } else {
      const listFile = path.join(dir, `${stem}.concat.txt`);
      fs.writeFileSync(listFile, concatList(usable.map((p) => p.file)), 'utf8');
      const out = util.uniquePath(dir, `${stem}.mp4`);
      try {
        await app.media.ffmpeg(['-f', 'concat', '-safe', '0', '-i', path.basename(listFile)].concat(copyArgs, path.basename(out)), { cwd: dir, signal: o.signal });
      } finally {
        try { fs.unlinkSync(listFile); } catch (e) { /* ignore */ }
      }
      outputs.push(out);
    }
    if (outputs.some((f) => sizeOf(f) === 0)) throw util.userError('合并后的文件是空的，片段已保留，可以稍后在「直播录制」里重新合并');
    usable.forEach((p, i) => {
      try {
        if (o.keepParts) fs.renameSync(p.file, util.uniquePath(dir, `${stem}_片段${pad(i + 1, 3)}.ts`));
        else fs.unlinkSync(p.file);
      } catch (e) { /* ignore */ }
    });
    return outputs;
  }

  async function record(job, s) {
    const prefs = deps.prefs();
    const split = Math.max(0, Math.min(720, Math.round(Number(prefs.liveSplitMinutes) || 0)));
    const segmentSeconds = split > 0 ? split * 60 : DEFAULT_SEGMENT_SECONDS;
    const ua = app.UA.desktop;
    const pattern = `${s.stem}.part%03d.ts`;
    let room = s.room;
    let reconnects = 0;
    let offline = 0;
    let lastError = '';
    const onJobAbort = () => stop(s.userId);
    job.signal.addEventListener('abort', onJobAbort, { once: true });
    report(job, s);
    const tick = setInterval(() => report(job, s), timing.tick);
    try {
      while (!s.stopping) {
        const stream = room && room.living ? ks.pickLiveStream(room, prefs) : null;
        if (stream) {
          s.state = 'recording';
          s.label = stream.label;
          const base = s.seconds;
          const startedRun = Date.now();
          s.run = new AbortController();
          try {
            await app.media.ffmpeg(recordArgs(stream.url, pattern, nextPartNumber(s.dir, s.stem), segmentSeconds, ua), {
              cwd: s.dir,
              signal: s.run.signal,
              onProgress: (p) => {
                if (p && p.seconds) s.seconds = base + p.seconds;
              }
            });
            lastError = '';
          } catch (err) {
            if (err && err.code === 'TOOL_MISSING') throw err;
            lastError = (err && err.message) || '';
          } finally {
            s.run = null;
          }
          if (s.stopping || !app.active) break;
          if (Date.now() - startedRun > timing.stableMs) reconnects = 0;
        }
        reconnects += 1;
        if (reconnects > timing.maxReconnects) break;
        s.state = 'reconnecting';
        report(job, s);
        await sleepQuiet(timing.reconnectDelay, s.controller.signal);
        if (s.stopping) break;
        try {
          room = await deps.client().live(s.userId, { signal: s.controller.signal });
          if (room.living) offline = 0;
          else if (++offline >= OFFLINE_CONFIRM) break;
        } catch (err) {
          if (s.stopping) break;
          lastError = (err && err.message) || '';
          if (err && err.code === 'KS_NOT_FOUND') break;
        }
      }
    } finally {
      clearInterval(tick);
      job.signal.removeEventListener('abort', onJobAbort);
    }
    if (!app.active) return { dir: s.dir };
    s.state = 'finishing';
    report(job, s);
    const parts = listParts(s.dir, s.stem);
    if (!parts.length) {
      throw util.userError(lastError ? `没有录到内容：${lastError}` : '没有录到内容（直播可能刚好结束了）');
    }
    const files = await finalizeParts(s.dir, s.stem, parts, { split: split > 0, keepParts: !!prefs.liveKeepParts, signal: s.dispose.signal });
    return {
      path: files[0],
      files,
      dir: s.dir,
      size: files.reduce((sum, f) => sum + sizeOf(f), 0),
      duration: Math.round(s.seconds)
    };
  }

  /** 开始录制一个正在直播的直播间；已在录制则返回现有的 */
  async function start(room, opts) {
    const o = opts || {};
    const userId = String(room && room.userId || '');
    if (!ks.validId(userId)) throw util.userError('主播的快手号无效');
    const existing = sessions.get(userId);
    if (existing) return snapshot(existing);
    if (!room.living) throw util.userError(`${room.name || userId} 当前没有在直播`);
    if (!ks.pickLiveStream(room, deps.prefs())) throw util.userError('直播间没有提供可以录制的播放地址，请稍后再试或登录快手账号');
    if (sessions.size >= MAX_RECORDINGS) throw util.userError(`同时录制的直播间已达上限（${MAX_RECORDINGS} 个）`);
    await app.requireTools(['ffmpeg']);
    const name = room.name || userId;
    const folder = util.sanitizeFilename(name, userId, 60).replace(/%/g, '％');
    const startedAt = Date.now();
    const s = {
      userId,
      name,
      title: room.title || '',
      avatar: room.avatar || '',
      url: room.url,
      room,
      startedAt,
      dir: app.subDir(LIVE_DIR, folder),
      stem: `${folder}_${stamp(startedAt)}`,
      auto: !!o.auto,
      state: 'starting',
      label: '',
      seconds: 0,
      bytes: 0,
      jobId: '',
      stopping: false,
      run: null,
      controller: new AbortController(),
      dispose: new AbortController()
    };
    sessions.set(userId, s);
    const job = app.jobs.start({
      title: `${o.auto ? '自动录制' : '直播录制'} · ${name}${s.title ? ` · ${s.title}` : ''}`,
      kind: 'live',
      source: room.url,
      cover: room.avatar || room.poster || '',
      meta: { key: `ks-live:${userId}:${startedAt}`, url: room.url, userId },
      stop: { name: 'live.stop', payload: { userId }, text: '停止录制' }
    }, (j) => record(j, s).finally(() => {
      sessions.delete(userId);
      changed();
    }));
    s.jobId = job.id;
    changed();
    return snapshot(s);
  }

  function stop(userId) {
    const s = sessions.get(String(userId || ''));
    if (!s) return false;
    if (!s.stopping) {
      s.stopping = true;
      s.controller.abort();
      if (s.run) s.run.abort();
      changed();
    }
    return true;
  }

  /** 上次异常退出留下、还没合并的片段：[{ dir, stem, parts, size }] */
  function leftovers() {
    const root = path.join(app.downloadDir(), LIVE_DIR);
    const active = new Set(Array.from(sessions.values()).map((s) => path.join(s.dir, s.stem)));
    const groups = new Map();
    let subdirs = [];
    try {
      subdirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).slice(0, 500);
    } catch (e) {
      return [];
    }
    for (const d of subdirs) {
      const dir = path.join(root, d.name);
      let names = [];
      try {
        names = fs.readdirSync(dir);
      } catch (e) {
        continue;
      }
      for (const name of names) {
        const m = name.match(PART_RE);
        if (!m) continue;
        const key = path.join(dir, m[1]);
        if (active.has(key)) continue;
        const g = groups.get(key) || { dir, stem: m[1], parts: 0, size: 0 };
        g.parts += 1;
        g.size += sizeOf(path.join(dir, name));
        groups.set(key, g);
      }
    }
    return Array.from(groups.values()).sort((a, b) => a.stem.localeCompare(b.stem));
  }

  /** 合并一组遗留片段（只接受 leftovers() 里列出的） */
  async function recover(dir, stem) {
    const group = leftovers().find((g) => g.dir === String(dir || '') && g.stem === String(stem || ''));
    if (!group) throw util.userError('没有找到这组录制片段，可能已经合并或删除');
    await app.requireTools(['ffmpeg']);
    const prefs = deps.prefs();
    const dispose = new AbortController();
    return app.jobs.start({
      title: `合并录制片段 · ${group.stem}`,
      kind: 'video',
      meta: { key: `ks-live:recover:${group.stem}` }
    }, async (job) => {
      job.update({ text: `正在合并 ${group.parts} 个片段…` });
      const files = await finalizeParts(group.dir, group.stem, listParts(group.dir, group.stem), {
        split: false,
        keepParts: !!prefs.liveKeepParts,
        signal: dispose.signal
      });
      return { path: files[0], files, dir: group.dir, size: files.reduce((sum, f) => sum + sizeOf(f), 0) };
    });
  }

  function dispose() {
    for (const s of sessions.values()) {
      s.stopping = true;
      s.controller.abort();
      s.dispose.abort();
      if (s.run) s.run.abort();
    }
  }

  return { start, stop, list, isRecording, leftovers, recover, dispose, finalizeParts };
}

/**
 * @param {object} deps
 *   client: () => KsClient
 *   recorder
 *   settings: () => 当前设置（monitorEnabled / monitorInterval / monitors）
 *   rename(userId, name): 主播改名后更新列表
 *   emit(type, data)
 *   timing: 测试用 { gap, tick, minInterval }
 */
function createMonitor(deps) {
  const emit = deps.emit || (() => {});
  const timing = Object.assign({ gap: 2000, tick: 5000, minInterval: 30, firstDelay: 8000 }, deps.timing || {});
  const status = new Map();
  const controller = new AbortController();
  let timer = null;
  let running = false;
  let disposed = false;
  let lastRound = 0;
  let backoff = 0;
  let backoffUntil = 0;
  let startedAt = 0;

  function interval() {
    const n = Math.round(Number(deps.settings().monitorInterval) || 60);
    return Math.max(timing.minInterval, Math.min(3600, n));
  }

  function snapshot() {
    const s = deps.settings();
    return {
      enabled: !!s.monitorEnabled,
      interval: interval(),
      running,
      lastRound,
      backoffUntil: backoffUntil > Date.now() ? backoffUntil : 0,
      items: (s.monitors || []).map((m) => Object.assign({ living: false, checkedAt: 0, error: '', toolName: '', title: '' }, status.get(m.userId) || {}, m, {
        recording: deps.recorder.isRecording(m.userId)
      }))
    };
  }

  function changed() {
    emit('monitors', snapshot());
  }

  async function checkOne(m) {
    const room = await deps.client().live(m.userId, { signal: controller.signal });
    status.set(m.userId, { living: room.living, checkedAt: Date.now(), error: '', title: room.title, avatar: room.avatar });
    if (room.name && room.name !== m.name && typeof deps.rename === 'function') deps.rename(m.userId, room.name);
    if (room.living && !deps.recorder.isRecording(m.userId)) {
      try {
        await deps.recorder.start(room, { auto: true });
      } catch (err) {
        status.set(m.userId, Object.assign(status.get(m.userId), {
          error: `自动录制没有开始：${err.message}`,
          toolName: (err.code === 'TOOL_MISSING' && err.toolName) || ''
        }));
      }
    }
  }

  /** 检查一轮；force = 手动点「立即检查」，忽略开关和放慢 */
  async function round(force) {
    if (running || disposed) return snapshot();
    const s = deps.settings();
    if (!force && !s.monitorEnabled) return snapshot();
    const list = (s.monitors || []).filter((m) => m && m.enabled !== false);
    if (!list.length) return snapshot();
    running = true;
    changed();
    let limited = false;
    try {
      for (let i = 0; i < list.length && !disposed; i++) {
        const m = list[i];
        if (deps.recorder.isRecording(m.userId)) {
          status.set(m.userId, Object.assign({}, status.get(m.userId), { living: true, checkedAt: Date.now(), error: '', toolName: '' }));
          continue;
        }
        if (i > 0) await sleepQuiet(timing.gap, controller.signal);
        if (disposed) break;
        try {
          await checkOne(m);
        } catch (err) {
          if (err && err.code === 'ABORTED') break;
          status.set(m.userId, Object.assign({}, status.get(m.userId), { checkedAt: Date.now(), error: (err && err.message) || '检查失败', toolName: '' }));
          if (err && (err.code === 'KS_CAPTCHA' || err.code === 'KS_RISK')) {
            limited = true;
            break;
          }
        }
        changed();
      }
    } finally {
      running = false;
      lastRound = Date.now();
      if (limited) {
        backoff = Math.min(backoff ? backoff * 2 : 5 * 60 * 1000, 30 * 60 * 1000);
        backoffUntil = Date.now() + backoff;
      } else {
        backoff = 0;
        backoffUntil = 0;
      }
      changed();
    }
    return snapshot();
  }

  function loop() {
    if (disposed) return;
    const now = Date.now();
    const s = deps.settings();
    const ready = now - startedAt >= timing.firstDelay;
    if (ready && s.monitorEnabled && !running && now >= lastRound + interval() * 1000 && now >= backoffUntil) {
      round(false).catch(() => {});
    }
    timer = setTimeout(loop, timing.tick);
  }

  function start() {
    if (timer || disposed) return;
    startedAt = Date.now();
    timer = setTimeout(loop, Math.min(timing.tick, timing.firstDelay));
  }

  function forget(userId) {
    status.delete(String(userId));
  }

  function dispose() {
    disposed = true;
    if (timer) clearTimeout(timer);
    timer = null;
    controller.abort();
  }

  return { start, round, snapshot, forget, dispose };
}

module.exports = {
  LIVE_DIR,
  PART_RE,
  MAX_RECORDINGS,
  createRecorder,
  createMonitor,
  recordArgs,
  listParts,
  nextPartNumber,
  concatList,
  stamp
};
