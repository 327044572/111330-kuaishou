/* 快手下载 · 页面 */
(function () {
  'use strict';

  const { h, $, $$, clear, invoke, on, toast, modal, confirm, busy, handleError, toolPrompt, formatDuration, formatCount, formatBytes, formatTime } = Kit;

  const LINK_HINT = /kuaishou\.com|chenzhongtech\.com|gifshow\.com|kuaishouapp\.com/i;
  const VERIFY_TITLES = {
    KS_CAPTCHA: '快手要求安全验证',
    KS_LOGIN: '需要登录快手',
    KS_RISK: '快手暂时限制了访问',
    KS_SESSION: '快手没接受当前登录'
  };
  const ITEM_FIELDS = ['id', 'kind', 'title', 'caption', 'author', 'cover', 'duration', 'timestamp', 'likes', 'views', 'media', 'url'];
  const REC_STATE = {
    starting: ['连接中', 'warn'],
    recording: ['录制中', 'danger'],
    reconnecting: ['重连中', 'warn'],
    finishing: ['整理中', 'brand']
  };

  const state = {
    sources: [],
    profile: null,
    search: null,
    room: null,
    recordings: [],
    leftovers: [],
    monitors: null,
    settings: {},
    lastClip: '',
    ignoredClip: '',
    switchAfterLogin: false,
    loggedIn: false,
    profileLoading: false,
    jobs: null,
    history: null,
    settingsCtl: null,
    batch: null,
    sourceSetAll: new Map(),
    rendering: false
  };

  // ---------------- 小工具 ----------------

  function pickItem(item) {
    const out = {};
    for (const key of ITEM_FIELDS) if (item[key] !== undefined) out[key] = item[key];
    return out;
  }

  function formatDate(ms) {
    const n = Number(ms) || 0;
    if (!n) return '';
    const d = new Date(n);
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function prepare(items) {
    for (const it of items || []) it.selected = !it.downloaded;
    return items || [];
  }

  function setText(sel, text) {
    const el = $(sel);
    if (el) el.textContent = text || '';
  }

  function safeImgUrl(url) {
    const s = String(url || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) return `https:${s}`;
    if (/^http:\/\//i.test(s) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(s)) {
      return `https://${s.slice(7)}`;
    }
    return s;
  }

  function openExternal(url) {
    if (url) busy(null, () => invoke('kit:open.external', { url }));
  }

  /** 调用主进程；快手要求验证 / 登录 / 风控时弹出引导条，其他错误照常提示 */
  function run(button, name, payload) {
    return busy(button, async () => {
      try {
        return await invoke(name, payload);
      } catch (err) {
        if (err && VERIFY_TITLES[err.code]) {
          showVerify(err.code, err.message);
          return undefined;
        }
        throw err;
      }
    });
  }

  // ---------------- 登录与验证 ----------------

  async function refreshWhoami() {
    const el = $('#whoami');
    try {
      const me = await invoke('whoami');
      state.loggedIn = !!me.loggedIn;
      if (me.loggedIn) {
        el.className = 'kit-badge ok';
        el.textContent = me.name;
        el.title = `${me.name}：点这里跳到账号设置，可以切换账号或退出`;
      } else {
        el.className = 'kit-badge warn';
        el.textContent = '未登录（匿名）';
        el.title = me.error ? `读取登录状态失败：${me.error}` : '点这里登录快手；未登录时主页列表和搜索基本都需要登录';
      }
      el.setAttribute('aria-label', el.title);
    } catch (err) {
      state.loggedIn = false;
      el.className = 'kit-badge';
      el.textContent = '登录状态未知';
      el.title = err.message || '';
    }
  }

  /** 已登录时点徽标：切到「链接下载」，把账号那一行滚到可见处并闪一下 */
  function focusAccountRow() {
    switchView('parse');
    requestAnimationFrame(() => {
      const row = $('#account');
      if (!row) return;
      row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      row.classList.remove('account-flash');
      void row.offsetWidth;
      row.classList.add('account-flash');
      setTimeout(() => row.classList.remove('account-flash'), 1600);
    });
  }

  /** 清掉插件里的快手 Cookie 再打开登录窗口：快手不认这份登录时用来彻底重来 */
  async function reloginFresh(button) {
    await busy(button, async () => {
      try {
        await invoke('kit:login.clear');
      } catch (e) { /* 清不掉也继续打开登录窗口 */ }
      state.switchAfterLogin = true;
      $('#verify-banner').classList.add('kit-hidden');
      toast('已清掉旧的登录信息，请在打开的窗口里重新登录快手', 'ok', 2600);
      await invoke('kit:login.open');
    });
  }

  function onWhoamiClick() {
    if (state.loggedIn) {
      focusAccountRow();
      return;
    }
    state.switchAfterLogin = true;
    invoke('kit:login.open').catch(handleError);
  }

  function showVerify(code, message) {
    const source = state.settings.accountSource || 'none';
    let tip = '';
    if (code === 'KS_SESSION') {
      tip = source === 'plugin'
        ? '登录还在，但快手把它当成未登录了。点右边的按钮在插件里重新登录一次；如果还是一样，先点右上角徽标清掉这份登录再重新登录。'
        : '登录信息还在，但快手把它当成未登录了。点右边的按钮在插件里重新登录（登录后会自动改用插件内的登录），或到保持器里重新登录这个快手账号后再回来试。';
    } else if (source === 'none') tip = '当前是匿名模式。可以在「链接下载」页的账号里选择保持器里已登录的快手账号，或点右边的按钮在插件里登录，登录后会自动改用插件内登录。';
    else if (source === 'plugin') tip = '如果快手要求滑块验证：点右边的按钮打开快手网页，在里面随便打开一个作品完成验证，关掉窗口后再试。';
    else tip = '可以在保持器里重新登录这个快手账号，或者稍等几分钟再试。';
    setText('#verify-title', VERIFY_TITLES[code] || '快手需要验证');
    setText('#verify-text', `${message || ''} ${tip}`.trim());
    const loginBtn = $('#verify-login');
    if (loginBtn) {
      const fresh = code === 'KS_SESSION' && source === 'plugin';
      loginBtn.textContent = fresh ? '清除旧登录并重新登录' : '在插件里登录快手';
      loginBtn.dataset.fresh = fresh ? '1' : '';
    }
    $('#verify-banner').classList.remove('kit-hidden');
  }

  async function maybeSwitchToPlugin() {
    if (!state.switchAfterLogin) return;
    try {
      const st = await invoke('kit:accounts.state');
      if (st && st.login && st.login.loggedIn) {
        state.switchAfterLogin = false;
        // 用户刚刚是在插件里登录的，就一定改用这份登录：原来是保持器账号的话，
        // 那份账号的 Cookie 已经被快手拒了，接着用它会继续读不出来
        if ((st.source || 'none') !== 'plugin') {
          await state.settingsCtl.save({ accountSource: 'plugin' });
          toast('已改用插件内登录的快手账号', 'ok');
        }
        $('#verify-banner').classList.add('kit-hidden');
      }
    } catch (e) { /* ignore */ }
  }

  // ---------------- 作品卡片 ----------------

  function itemCard(item, onToggle) {
    const cb = h('input', { type: 'checkbox', class: 'item-check', 'aria-label': '选择' });
    cb.checked = !!item.selected;
    const images = item.media && item.media.images ? item.media.images.length : 0;
    const tag = item.kind === 'atlas' ? (images === 1 ? '图片' : `图集${images ? ` ${images} 张` : ''}`) : (item.duration ? formatDuration(item.duration) : '视频');
    const meta = [item.author && item.author.name, formatDate(item.timestamp), item.likes ? `赞 ${formatCount(item.likes)}` : ''].filter(Boolean).join(' · ');
    const card = h('div', { class: `item-card${item.selected ? ' selected' : ''}`, dataset: { id: item.id } },
      h('div', { class: 'item-thumb' },
        item.cover
          ? h('img', { src: safeImgUrl(item.cover), referrerpolicy: 'no-referrer', alt: '', loading: 'lazy' })
          : h('div', { class: 'item-thumb-empty' }, item.kind === 'atlas' ? '🖼️' : '🎬'),
        h('span', { class: 'item-tag' }, tag),
        item.downloaded ? h('span', { class: 'kit-badge ok item-done' }, '已下载') : null,
        cb),
      h('div', { class: 'item-body' },
        h('div', { class: 'item-title', title: item.caption || item.title }, item.title),
        h('div', { class: 'item-meta kit-muted', title: meta }, meta)));
    const set = (value, silent) => {
      item.selected = !!value;
      cb.checked = item.selected;
      card.classList.toggle('selected', item.selected);
      if (!silent) onToggle();
    };
    cb.addEventListener('change', () => set(cb.checked));
    card.addEventListener('click', (e) => {
      if (e.target !== cb) set(!item.selected);
    });
    return { card, set };
  }

  /**
   * 作品列表卡片：解析结果、主页作品、搜索结果共用。
   * opts: { badge, sub, onRemove, extra: [按钮], footer }
   */
  function sourceCard(source, opts) {
    const o = opts || {};
    const setters = new Map();
    const countEl = h('span', { class: 'count' });
    const dlBtn = h('button', { class: 'kit-btn primary' }, '下载选中 ', countEl);
    const selected = () => source.items.filter((it) => it.selected);
    const update = () => {
      const n = selected().length;
      countEl.textContent = `(${n})`;
      dlBtn.disabled = n === 0;
      syncBatch();
    };
    const setAll = (fn) => {
      for (const it of source.items) {
        const set = setters.get(it);
        if (set) set(!!fn(it), true);
      }
      update();
    };
    state.sourceSetAll.set(source, setAll);
    dlBtn.addEventListener('click', () => startDownload(source, selected(), dlBtn, false));

    const cards = source.items.map((it) => {
      const c = itemCard(it, update);
      setters.set(it, c.set);
      return c.card;
    });
    const cover = source.cover
      ? h('img', { class: `source-cover${source.kind === 'profile' ? ' round' : ''}`, src: safeImgUrl(source.cover), referrerpolicy: 'no-referrer', alt: '' })
      : h('div', { class: 'source-cover placeholder' }, source.kind === 'profile' ? '👤' : '🎬');
    const multi = source.items.length > 1 || source.kind !== 'photo';
    const toolbar = h('div', { class: 'kit-row source-tools' },
      multi ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => true) }, '全选') : null,
      multi ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll(() => false) }, '全不选') : null,
      multi ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((it) => !it.selected) }, '反选') : null,
      source.items.some((it) => it.downloaded)
        ? h('button', { class: 'kit-btn sm ghost', onClick: () => setAll((it) => !it.downloaded) }, '只选未下载')
        : null,
      ...(o.extra || []),
      h('span', { class: 'kit-spacer' }),
      dlBtn);
    const card = h('div', { class: 'kit-card source', dataset: { key: source.key } },
      h('div', { class: 'kit-card-header source-head' },
        cover,
        h('div', { class: 'kit-grow source-meta' },
          h('div', { class: 'source-title', title: source.title },
            h('span', { class: 'kit-badge brand' }, o.badge || '作品'), ' ', source.title),
          h('div', { class: 'kit-muted source-sub' }, o.sub || '')),
        h('div', { class: 'kit-row nowrap' },
          source.url ? h('button', { class: 'kit-btn sm ghost', onClick: () => openExternal(source.url) }, '打开原页') : null,
          o.onRemove ? h('button', { class: 'kit-btn sm ghost', title: '从结果里移除', onClick: o.onRemove }, '移除') : null)),
      h('div', { class: 'kit-card-body source-body' }, toolbar),
      source.items.length
        ? h('div', { class: 'grid-wrap' }, h('div', { class: 'item-grid' }, cards))
        : h('div', { class: 'list-empty kit-muted' }, '没有读到作品'),
      o.footer || null);
    update();
    return card;
  }

  function itemSummary(item) {
    return [item.author && item.author.name, item.kind === 'atlas' ? '图集' : (item.duration ? formatDuration(item.duration) : ''),
      item.views ? `播放 ${formatCount(item.views)}` : '', item.likes ? `赞 ${formatCount(item.likes)}` : '', formatDate(item.timestamp)]
      .filter(Boolean).join(' · ');
  }

  function profileSub(user, source) {
    const parts = [];
    if (user && user.fans) parts.push(`粉丝 ${formatCount(user.fans)}`);
    if (user && user.works) parts.push(`作品 ${formatCount(user.works)}`);
    parts.push(source.done ? `已读取全部 ${source.items.length} 个` : `已读取 ${source.items.length} 个`);
    if (user && user.description) parts.push(user.description);
    return parts.join(' · ');
  }

  // ---------------- 下载 ----------------

  /** 勾中的作品连同各自的目标子文件夹一起交给主进程 */
  function folderOf(source) {
    return source.kind === 'profile' ? (source.folder || source.title || '') : '';
  }

  function payloadOf(targets) {
    return targets.map((t) => Object.assign(pickItem(t.item), { folder: t.folder || '' }));
  }

  async function submitDownload(targets, button, force) {
    if (!targets.length) {
      toast('请先勾选要下载的作品', 'warn');
      return;
    }
    const r = await run(button, 'download', { items: payloadOf(targets), force: !!force });
    if (!r) return;
    if (r.started) toast(`已加入 ${r.started} 个下载任务`, 'ok');
    if (r.skipped && r.skipped.length) {
      const again = await modal({
        title: `${r.skipped.length} 个已经下载过`,
        body: h('div', null,
          h('p', { style: { marginTop: 0 } }, '这些作品之前已经下载过，文件也还在，所以跳过了：'),
          h('ul', { class: 'skip-list' }, r.skipped.slice(0, 8).map((s) => h('li', { class: 'kit-ellipsis', title: s.path }, s.title))),
          r.skipped.length > 8 ? h('div', { class: 'kit-muted' }, `……另有 ${r.skipped.length - 8} 个`) : null),
        actions: [
          { text: '知道了', value: false },
          { text: '仍然重新下载', kind: 'primary', value: true }
        ]
      });
      if (again) {
        const r2 = await run(null, 'download', { items: payloadOf(r.skipped.map((s) => ({ item: s.item, folder: s.folder }))), force: true });
        if (r2 && r2.started) toast(`已加入 ${r2.started} 个下载任务`, 'ok');
      }
    }
  }

  async function startDownload(source, items, button, force) {
    const folder = folderOf(source);
    await submitDownload(items.map((it) => ({ item: it, folder })), button, force);
  }

  // ---------------- 跨卡片的批量下载 ----------------

  /** 解析出多张卡片时，顶部给一个把所有卡片勾选的作品一起下载的入口 */
  function batchTargets() {
    const out = [];
    for (const s of state.sources) {
      const folder = folderOf(s);
      for (const it of s.items || []) if (it.selected) out.push({ item: it, folder });
    }
    return out;
  }

  function batchItems() {
    const out = [];
    for (const s of state.sources) for (const it of s.items || []) out.push(it);
    return out;
  }

  function syncBatch() {
    const bar = $('#batch-bar');
    if (!bar || state.rendering) return;
    const sources = state.sources.filter((s) => s.items && s.items.length);
    if (sources.length < 2) {
      bar.classList.add('kit-hidden');
      clear(bar);
      state.batch = null;
      return;
    }
    const items = batchItems();
    const n = items.filter((it) => it.selected).length;
    if (state.batch) {
      state.batch.count.textContent = `（${n}）`;
      state.batch.total.textContent = `共 ${sources.length} 个来源、${items.length} 个作品；已选 ${n} 个`;
      state.batch.dl.disabled = n === 0;
    } else {
      const count = h('span', { class: 'count' }, `（${n}）`);
      const total = h('span', { class: 'kit-muted' }, `共 ${sources.length} 个来源、${items.length} 个作品；已选 ${n} 个`);
      const dl = h('button', { class: 'kit-btn primary', onClick: () => submitDownload(batchTargets(), dl, false) }, '下载全部选中 ', count);
      dl.disabled = n === 0;
      const all = (fn) => {
        for (const s of state.sources) {
          const setAll = state.sourceSetAll.get(s);
          if (setAll) setAll(fn);
        }
        syncBatch();
      };
      const hasDone = sources.some((s) => s.items.some((it) => it.downloaded));
      const tools = h('div', { class: 'kit-row batch-tools' });
      if (hasDone) tools.append(h('button', { class: 'kit-btn sm ghost', onClick: () => all((it) => !it.downloaded) }, '只选未下载'));
      tools.append(
        h('button', { class: 'kit-btn sm ghost', onClick: () => all(() => true) }, '全部全选'),
        h('button', { class: 'kit-btn sm ghost', onClick: () => all(() => false) }, '全部全不选'));
      state.batch = { count, total, dl };
      bar.append(h('div', { class: 'kit-card batch-bar' },
        h('div', { class: 'kit-card-body kit-row' },
          h('div', { class: 'kit-grow batch-info' }, h('strong', null, '批量下载'), total),
          tools,
          dl)));
    }
    bar.classList.remove('kit-hidden');
  }


  let marksTimer = null;
  function refreshMarksSoon() {
    clearTimeout(marksTimer);
    marksTimer = setTimeout(() => refreshMarks().catch(() => {}), 400);
  }

  function allItems() {
    const out = [];
    for (const s of state.sources) for (const it of s.items || []) out.push(it);
    if (state.profile) out.push(...state.profile.items);
    if (state.search) out.push(...state.search.items);
    return out;
  }

  async function refreshMarks() {
    const all = allItems();
    if (!all.length) return;
    const ids = new Set(await invoke('downloaded', { items: all.map((it) => ({ id: it.id, kind: it.kind })) }));
    let changed = false;
    for (const it of all) {
      const next = ids.has(it.id);
      if (!!it.downloaded !== next) {
        it.downloaded = next;
        changed = true;
      }
    }
    if (changed) {
      renderResults();
      renderProfile();
      renderSearch();
    }
  }

  // ---------------- 链接解析 ----------------

  async function parse(text) {
    const input = $('#input');
    const value = String(text !== undefined ? text : input.value).trim();
    if (!value) {
      toast('请先粘贴链接', 'warn');
      input.focus();
      return;
    }
    setText('#parse-status', '解析中…');
    const result = await run($('#btn-parse'), 'parse', { text: value });
    if (!result) {
      setText('#parse-status', '');
      return;
    }
    const incoming = result.sources || [];
    for (const s of incoming) prepare(s.items);
    state.sources = incoming.concat(state.sources.filter((s) => !incoming.some((x) => x.key === s.key)));
    renderErrors(result.errors || []);
    renderResults();
    const total = incoming.reduce((sum, s) => sum + (s.items ? s.items.length : 0), 0);
    setText('#parse-status', incoming.length ? `解析完成：${incoming.length} 个来源${total ? `，共 ${total} 个作品` : ''}` : '');
    const verify = (result.errors || []).find((e) => VERIFY_TITLES[e.code]);
    if (verify) showVerify(verify.code, verify.message);
  }

  function renderErrors(errors) {
    const box = clear($('#errors'));
    if (!errors.length) return;
    box.append(h('div', { class: 'kit-banner danger' },
      h('div', { class: 'kit-grow' },
        h('strong', null, `${errors.length} 条没有解析成功`),
        h('ul', { class: 'error-list' }, errors.slice(0, 10).map((e) => h('li', null,
          e.input ? h('span', { class: 'kit-mono' }, e.input.length > 60 ? `${e.input.slice(0, 60)}…` : e.input) : null,
          e.input ? '：' : '', e.message)))),
      h('button', { class: 'kit-btn sm ghost', onClick: () => clear(box) }, '关闭')));
  }

  function removeSource(source) {
    state.sources = state.sources.filter((s) => s !== source);
    renderResults();
  }

  function renderResults() {
    const box = clear($('#results'));
    state.rendering = true;
    state.sourceSetAll.clear();
    state.batch = null;
    clear($('#batch-bar'));
    $('#parse-empty').classList.toggle('kit-hidden', state.sources.length > 0);
    for (const source of state.sources) {
      if (source.kind === 'live') {
        box.append(h('div', { class: 'kit-card' },
          h('div', { class: 'kit-card-header' }, h('h3', null, '直播间'), h('span', { class: 'kit-spacer' }),
            h('button', { class: 'kit-btn sm ghost', onClick: () => removeSource(source) }, '移除')),
          h('div', { class: 'kit-card-body' }, roomCard(source.live))));
      } else if (source.kind === 'profile') {
        box.append(sourceCard(source, { badge: '主页', sub: profileSub(source.user, source), onRemove: () => removeSource(source) }));
      } else {
        const item = source.items[0];
        box.append(sourceCard(source, {
          badge: item && item.kind === 'atlas' ? '图集' : '视频',
          sub: item ? itemSummary(item) : '',
          onRemove: () => removeSource(source)
        }));
      }
    }
    state.rendering = false;
    syncBatch();
  }

  // ---------------- 主页下载 ----------------

  async function loadProfile(more, button) {
    const input = $('#profile-input').value.trim();
    if (!more && !input) {
      toast('请输入主页链接或快手号', 'warn');
      return;
    }
    state.profileLoading = true;
    setText('#profile-status', '正在打开浏览器窗口读取…（窗口里可点开始/停止滑动）');
    const payload = more ? { userId: state.profile.userId, pcursor: state.profile.pcursor } : { input };
    const r = await run(button || $('#btn-profile'), 'profile', payload);
    state.profileLoading = false;
    if (!r) {
      setText('#profile-status', '');
      return;
    }
    prepare(r.items);
    if (more && state.profile) {
      const known = new Set(state.profile.items.map((it) => it.id));
      state.profile.items.push(...r.items.filter((it) => !known.has(it.id)));
      Object.assign(state.profile, { pcursor: r.pcursor, done: r.done });
    } else {
      state.profile = {
        key: `profile:${r.userId}`,
        kind: 'profile',
        userId: r.userId,
        user: r.user,
        title: r.user.name,
        folder: r.user.name,
        cover: r.user.avatar,
        url: r.user.url,
        items: r.items,
        pcursor: r.pcursor,
        done: r.done
      };
    }
    renderProfile();
    setText('#profile-status', `已读取 ${state.profile.items.length} 个作品${state.profile.done ? '（全部）' : ''}`);
  }

  function renderProfile() {
    const box = clear($('#profile-result'));
    const p = state.profile;
    $('#profile-empty').classList.toggle('kit-hidden', !!p);
    if (!p) return;
    const moreBtn = h('button', { class: 'kit-btn' }, '继续读取更多');
    moreBtn.addEventListener('click', () => loadProfile(true, moreBtn));
    const monitorBtn = h('button', { class: 'kit-btn sm ghost', title: '主播开播时自动录制' }, '加入开播监控');
    monitorBtn.addEventListener('click', () => addMonitor(p.userId, p.title, monitorBtn));
    const liveBtn = h('button', { class: 'kit-btn sm ghost' }, '查看直播间');
    liveBtn.addEventListener('click', () => {
      $('#live-input').value = p.userId;
      switchView('live');
      checkRoom();
    });
    box.append(sourceCard(p, {
      badge: '主页',
      sub: profileSub(p.user, p),
      extra: [monitorBtn, liveBtn],
      footer: p.done ? null : h('div', { class: 'kit-card-body load-more' }, moreBtn)
    }));
  }

  // ---------------- 搜索 ----------------

  async function doSearch(more, button) {
    const keyword = more && state.search ? state.search.keyword : $('#search-input').value.trim();
    if (!keyword) {
      toast('请输入搜索关键词', 'warn');
      return;
    }
    setText('#search-status', '搜索中…');
    const payload = more ? { keyword, pcursor: state.search.pcursor, sessionId: state.search.sessionId } : { keyword };
    const r = await run(button || $('#btn-search'), 'search', payload);
    if (!r) {
      setText('#search-status', '');
      return;
    }
    prepare(r.items);
    if (more && state.search) {
      const known = new Set(state.search.items.map((it) => it.id));
      state.search.items.push(...r.items.filter((it) => !known.has(it.id)));
      Object.assign(state.search, { pcursor: r.pcursor, sessionId: r.sessionId, done: r.done });
    } else {
      state.search = { key: 'search', kind: 'search', keyword, title: `搜索「${keyword}」`, items: r.items, pcursor: r.pcursor, sessionId: r.sessionId, done: r.done };
    }
    renderSearch();
    setText('#search-status', `已显示 ${state.search.items.length} 个结果`);
  }

  function renderSearch() {
    const box = clear($('#search-result'));
    const s = state.search;
    $('#search-empty').classList.toggle('kit-hidden', !!s);
    if (!s) return;
    const moreBtn = h('button', { class: 'kit-btn' }, '加载更多');
    moreBtn.addEventListener('click', () => doSearch(true, moreBtn));
    box.append(sourceCard(s, {
      badge: '搜索',
      sub: `${s.items.length} 个结果${s.done ? '（已全部加载）' : ''}`,
      footer: s.done ? null : h('div', { class: 'kit-card-body load-more' }, moreBtn)
    }));
  }

  // ---------------- 直播间 ----------------

  function recordingOf(userId) {
    return state.recordings.find((r) => r.userId === userId) || null;
  }

  function isMonitored(userId) {
    return !!(state.monitors && state.monitors.items.some((m) => m.userId === userId));
  }

  function roomCard(room) {
    const rec = recordingOf(room.userId);
    const actions = h('div', { class: 'kit-row room-actions' });
    if (rec) {
      const stopBtn = h('button', { class: 'kit-btn danger' }, '停止录制');
      stopBtn.addEventListener('click', () => stopRecording(room.userId, stopBtn));
      actions.append(stopBtn);
    } else if (room.living) {
      const startBtn = h('button', { class: 'kit-btn primary' }, '开始录制');
      startBtn.addEventListener('click', () => startRecording(room.userId, startBtn));
      actions.append(startBtn);
    }
    if (!isMonitored(room.userId)) {
      const monBtn = h('button', { class: 'kit-btn' }, '加入开播监控');
      monBtn.addEventListener('click', () => addMonitor(room.userId, room.name, monBtn));
      actions.append(monBtn);
    } else {
      actions.append(h('span', { class: 'kit-badge ok' }, '已在监控列表'));
    }
    actions.append(h('button', { class: 'kit-btn ghost', onClick: () => openExternal(room.url) }, '打开直播间'));
    const status = rec
      ? h('span', { class: 'kit-badge danger' }, '录制中')
      : h('span', { class: `kit-badge ${room.living ? 'danger' : ''}` }, room.living ? '直播中' : '未开播');
    return h('div', { class: 'room' },
      room.avatar
        ? h('img', { class: 'room-avatar', src: safeImgUrl(room.avatar), referrerpolicy: 'no-referrer', alt: '' })
        : h('div', { class: 'room-avatar placeholder' }, '👤'),
      h('div', { class: 'room-main' },
        h('div', { class: 'room-name' }, room.name, status),
        room.title ? h('div', { class: 'room-title' }, room.title) : null,
        room.living && room.qualities && room.qualities.length
          ? h('div', { class: 'kit-row' }, h('span', { class: 'kit-muted', style: { fontSize: '12px' } }, '可录画质：'),
            room.qualities.map((q) => h('span', { class: `kit-chip ${q === room.picked ? 'active' : ''}` }, q)))
          : null,
        !room.living && !rec ? h('div', { class: 'room-desc kit-muted' }, '主播现在没有开播。加入开播监控后，开播时会自动开始录制。') : null,
        actions));
  }

  async function checkRoom() {
    const input = $('#live-input').value.trim();
    if (!input) {
      toast('请输入直播间链接、主页链接或快手号', 'warn');
      return;
    }
    const room = await run($('#btn-live-check'), 'live.check', { input });
    if (!room) return;
    state.room = room;
    renderRoom();
  }

  function renderRoom() {
    const box = clear($('#live-room'));
    if (state.room) box.append(roomCard(state.room));
    for (const s of state.sources) {
      if (s.kind === 'live') {
        renderResults();
        break;
      }
    }
  }

  async function startRecording(userId, button) {
    const r = await run(button, 'live.start', { userId });
    if (!r) return;
    toast('已开始录制，进度在「任务」和「直播录制」里都能看到', 'ok');
    await refreshLive();
  }

  async function stopRecording(userId, button) {
    const r = await run(button, 'live.stop', { userId });
    if (r && r.stopped) toast('正在停止并整理录制文件…', 'ok');
  }

  async function refreshLive() {
    const r = await invoke('live.list');
    state.recordings = r.recordings || [];
    state.leftovers = r.leftovers || [];
    renderRecordings();
    renderLeftovers();
    renderRoom();
  }

  function renderRecordings() {
    const box = clear($('#recordings'));
    const list = state.recordings;
    const count = $('#live-count');
    count.textContent = list.length ? String(list.length) : '';
    count.classList.toggle('kit-hidden', !list.length);
    setText('#rec-sub', list.length ? `${list.length} 个直播间正在录制` : '');
    if (!list.length) {
      box.append(h('div', { class: 'list-empty kit-muted' }, '现在没有正在录制的直播间。查询直播间后点「开始录制」，或把主播加入开播监控。'));
      return;
    }
    box.append(h('table', { class: 'kit-table rec-table' }, h('tbody', null, list.map((r) => {
      const [label, cls] = REC_STATE[r.state] || [r.state, ''];
      const stopBtn = h('button', { class: 'kit-btn sm danger' }, '停止录制');
      stopBtn.disabled = r.state === 'finishing';
      stopBtn.addEventListener('click', () => stopRecording(r.userId, stopBtn));
      return h('tr', null,
        h('td', { class: 'col-name' },
          h('div', { class: 'cell-title', title: r.title || r.name }, r.name, r.auto ? h('span', { class: 'kit-badge brand', style: { marginLeft: '6px' } }, '自动') : null),
          h('div', { class: 'cell-sub kit-muted' }, [r.title, `开始于 ${formatTime(r.startedAt)}`].filter(Boolean).join(' · '))),
        h('td', { class: 'col-state' }, h('span', { class: `kit-badge ${cls}` }, label)),
        h('td', { class: 'col-stat kit-muted' }, `${formatDuration(r.seconds || 0)} · ${formatBytes(r.bytes || 0)}${r.label ? ` · ${r.label}` : ''}`),
        h('td', { class: 'col-act' },
          h('button', { class: 'kit-btn sm ghost', onClick: () => busy(null, () => invoke('kit:open.dir', { dir: r.dir })) }, '打开文件夹'),
          stopBtn));
    }))));
  }

  function renderLeftovers() {
    const box = clear($('#leftover-banner'));
    const list = state.leftovers;
    box.classList.toggle('kit-hidden', !list.length);
    if (!list.length) return;
    box.append(h('div', { class: 'kit-grow' },
      h('strong', null, `发现 ${list.length} 组上次没有合并完的录制片段`),
      h('div', { class: 'kit-muted', style: { fontSize: '12px', marginTop: '2px' } }, '可能是录制中程序被关闭或电脑重启了，合并后就是完整的 mp4。'),
      h('ul', { class: 'leftover-list' }, list.slice(0, 10).map((g) => {
        const btn = h('button', { class: 'kit-btn sm primary' }, '合并');
        btn.addEventListener('click', async () => {
          const r = await run(btn, 'live.recover', { dir: g.dir, stem: g.stem });
          if (r) {
            toast('已开始合并，完成后会出现在历史里', 'ok');
            refreshLive().catch(() => {});
          }
        });
        return h('li', null,
          h('span', { class: 'kit-ellipsis', title: g.dir }, g.stem),
          h('span', { class: 'kit-muted' }, `${g.parts} 段 · ${formatBytes(g.size)}`),
          btn,
          h('button', { class: 'kit-btn sm ghost', onClick: () => busy(null, () => invoke('kit:open.dir', { dir: g.dir })) }, '打开文件夹'));
      }))));
  }

  // ---------------- 开播监控 ----------------

  async function addMonitor(userId, name, button) {
    const r = await run(button, 'monitors.add', { input: userId, name });
    if (!r) return;
    state.monitors = r;
    renderMonitors();
    renderRoom();
    toast(r.warning || `已把「${name || userId}」加入开播监控`, r.warning ? 'warn' : 'ok');
  }

  async function addMonitorFromInput() {
    const input = $('#monitor-input').value.trim();
    if (!input) {
      toast('请输入直播间链接、主页链接或快手号', 'warn');
      return;
    }
    const r = await run($('#btn-monitor-add'), 'monitors.add', { input });
    if (!r) return;
    $('#monitor-input').value = '';
    state.monitors = r;
    renderMonitors();
    renderRoom();
    toast(r.warning || '已加入开播监控', r.warning ? 'warn' : 'ok');
  }

  function intervalText(seconds) {
    return seconds >= 60 ? `${Math.round(seconds / 60)} 分钟` : `${seconds} 秒`;
  }

  function renderMonitors() {
    const snap = state.monitors;
    const box = clear($('#monitors'));
    if (!snap) return;
    const sub = [snap.enabled ? `已开启 · 每 ${intervalText(snap.interval)}检查一次` : '已关闭'];
    if (snap.running) sub.push('正在检查…');
    else if (snap.lastRound) sub.push(`上次检查 ${formatTime(snap.lastRound)}`);
    if (snap.backoffUntil) sub.push(`快手限制了访问，${formatTime(snap.backoffUntil)} 后再自动检查`);
    setText('#monitor-sub', sub.join(' · '));
    if (!snap.items.length) {
      box.append(h('div', { class: 'list-empty kit-muted' }, '还没有监控的主播。添加后，插件开着时会定时检查，主播开播就自动录制（关掉窗口也会继续）。'));
      return;
    }
    box.append(h('table', { class: 'kit-table mon-table' },
      h('thead', null, h('tr', null, h('th', null, '主播'), h('th', null, '状态'), h('th', null, '上次检查'), h('th', { class: 'col-on' }, '启用'), h('th', null, ''))),
      h('tbody', null, snap.items.map((m) => {
        let status;
        if (m.recording) status = h('span', { class: 'kit-badge danger' }, '录制中');
        else if (m.error) status = h('span', { class: 'kit-badge warn kit-ellipsis', title: m.error, style: { maxWidth: '200px' } }, m.error);
        else if (m.checkedAt) status = h('span', { class: `kit-badge ${m.living ? 'danger' : ''}` }, m.living ? '直播中' : '未开播');
        else status = h('span', { class: 'kit-muted' }, '等待检查');
        const toggle = h('input', { type: 'checkbox', 'aria-label': '启用' });
        toggle.checked = m.enabled !== false;
        toggle.addEventListener('change', async () => {
          const r = await run(null, 'monitors.toggle', { userId: m.userId, enabled: toggle.checked });
          if (r) {
            state.monitors = r;
            renderMonitors();
          }
        });
        const removeBtn = h('button', { class: 'kit-btn sm ghost danger' }, '删除');
        removeBtn.addEventListener('click', async () => {
          const r = await run(removeBtn, 'monitors.remove', { userId: m.userId });
          if (r) {
            state.monitors = r;
            renderMonitors();
            renderRoom();
          }
        });
        return h('tr', null,
          h('td', { class: 'col-name' },
            h('div', { class: 'cell-title', title: m.name }, m.name || m.userId),
            h('div', { class: 'cell-sub kit-muted' }, m.title || m.userId)),
          h('td', { class: 'col-state' }, status),
          h('td', { class: 'col-time kit-muted' }, m.checkedAt ? formatTime(m.checkedAt) : '-'),
          h('td', { class: 'col-on' }, toggle),
          h('td', { class: 'col-act' },
            m.toolName && !m.recording
              ? h('button', {
                class: 'kit-btn sm primary',
                onClick: async () => {
                  if (await toolPrompt(m.toolName)) $('#btn-monitor-check').click();
                }
              }, '安装组件')
              : null,
            h('button', { class: 'kit-btn sm ghost', onClick: () => openExternal(`https://live.kuaishou.com/u/${encodeURIComponent(m.userId)}`) }, '直播间'),
            removeBtn));
      }))));
  }

  // ---------------- 剪贴板 ----------------

  async function checkClipboard() {
    if (!state.settings.watchClipboard) return;
    let text = '';
    try {
      text = String(await invoke('kit:clipboard.read') || '').trim();
    } catch (e) {
      return;
    }
    if (!text || text.length > 5000 || !LINK_HINT.test(text)) return;
    if (text === state.lastClip || text === state.ignoredClip) return;
    if ($('#input').value.includes(text)) return;
    state.lastClip = text;
    setText('#clip-text', `剪贴板里有快手链接：${text.length > 80 ? `${text.slice(0, 80)}…` : text}`);
    $('#clip-banner').classList.remove('kit-hidden');
  }

  // ---------------- 设置页 ----------------

  let previewTimer = null;
  function updatePreviewSoon() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => updatePreview().catch(() => {}), 200);
  }

  async function updatePreview() {
    const r = await invoke('namingPreview', { nameTemplate: $('#tpl-name').value });
    setText('#preview-name', r.sample);
    const warn = $('#tpl-warn');
    warn.classList.toggle('kit-hidden', !r.unknown.length);
    warn.textContent = r.unknown.length ? `模板里有不认识的变量：${r.unknown.map((x) => `{${x}}`).join('、')}，会被当作空白` : '';
    const vars = $('#tpl-vars');
    if (!vars.childElementCount) {
      for (const v of r.variables) {
        vars.append(h('button', { class: 'kit-chip', type: 'button', title: v.desc, onClick: () => insertVariable(`{${v.name}}`) }, `{${v.name}} ${v.desc}`));
      }
    }
  }

  function insertVariable(token) {
    const input = $('#tpl-name');
    const start = input.selectionStart == null ? input.value.length : input.selectionStart;
    const end = input.selectionEnd == null ? input.value.length : input.selectionEnd;
    input.value = input.value.slice(0, start) + token + input.value.slice(end);
    input.focus();
    input.setSelectionRange(start + token.length, start + token.length);
    input.dispatchEvent(new Event('change'));
    updatePreviewSoon();
  }

  function applySettings(s) {
    state.settings = s;
    setText('#max-profile', String(s.maxProfileItems || 300));
  }

  // ---------------- 启动 ----------------

  let switchView = () => {};

  async function main() {
    await Kit.init();
    const tabs = $$('.kit-tab');
    switchView = (view) => {
      const tab = tabs.find((t) => t.dataset.view === view);
      if (tab) tab.click();
    };
    Kit.tabs(document, (view) => {
      if (view === 'history' && state.history) state.history.refresh().catch(() => {});
      if (view === 'settings') updatePreviewSoon();
      if (view === 'live') refreshLive().catch(() => {});
    });

    state.settingsCtl = await Kit.bindSettings(document);
    applySettings(state.settingsCtl.get());
    on('settings', (s) => {
      const prev = state.settings;
      applySettings(s);
      if (prev.accountSource !== s.accountSource) refreshWhoami();
      if (prev.monitorEnabled !== s.monitorEnabled || prev.monitorInterval !== s.monitorInterval) {
        invoke('monitors.get').then((snap) => {
          state.monitors = snap;
          renderMonitors();
        }).catch(() => {});
      }
    });
    on('accounts', () => {
      refreshWhoami();
      maybeSwitchToPlugin();
    });
    on('parse-progress', (p) => {
      if (!p || (!p.loaded && p.mode !== 'browser')) return;
      let text;
      if (p.mode === 'browser') {
        text = p.loaded
          ? `浏览器窗口读取中：已读到 ${p.loaded} 个${p.scrolling === false ? '（已暂停滑动）' : ''}`
          : (p.needLogin
            ? '浏览器窗口已打开：在窗口里扫码登录，登录后会自动读取'
            : '浏览器窗口已打开，可点「开始滑动」或自己往下滚');
      } else {
        text = `正在读取作品… 已读取 ${p.loaded} 个`;
      }
      if (state.profileLoading) setText('#profile-status', text);
      else setText('#parse-status', text);
    });
    on('job', (job) => {
      if (job && job.state === 'done') refreshMarksSoon();
    });
    on('live', (data) => {
      state.recordings = (data && data.recordings) || [];
      renderRecordings();
      if (state.room) renderRoom();
    });
    on('monitors', (snap) => {
      state.monitors = snap;
      renderMonitors();
    });

    await Kit.mountAccountPicker($('#account'));
    state.jobs = await Kit.mountJobs($('#jobs'), {
      emptyText: '勾选作品点「下载选中」，或开始录制直播后，进度会显示在这里。',
      onChange: (c) => {
        const el = $('#job-count');
        el.textContent = c.active ? String(c.active) : '';
        el.classList.toggle('kit-hidden', !c.active);
      }
    });
    state.history = await Kit.mountHistory($('#history'), { emptyText: '下载完成的作品和录制好的直播会记在这里，也用来判断是否重复下载。' });
    await Kit.mountTools($('#tools'));

    $('#btn-parse').addEventListener('click', () => parse());
    $('#input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) parse();
    });
    $('#btn-paste').addEventListener('click', () => busy($('#btn-paste'), async () => {
      const text = String(await invoke('kit:clipboard.read') || '').trim();
      if (!text) {
        toast('剪贴板是空的', 'warn');
        return;
      }
      $('#input').value = text;
      await parse(text);
    }));
    $('#btn-clear').addEventListener('click', () => {
      state.sources = [];
      renderErrors([]);
      renderResults();
      setText('#parse-status', '');
    });
    $('#btn-profile').addEventListener('click', () => loadProfile(false));
    $('#profile-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') loadProfile(false);
    });
    $('#btn-search').addEventListener('click', () => doSearch(false));
    $('#search-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') doSearch(false);
    });
    $('#btn-live-check').addEventListener('click', () => checkRoom());
    $('#live-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') checkRoom();
    });
    $('#btn-monitor-add').addEventListener('click', () => addMonitorFromInput());
    $('#monitor-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addMonitorFromInput();
    });
    $('#btn-monitor-check').addEventListener('click', async () => {
      const snap = await run($('#btn-monitor-check'), 'monitors.check');
      if (snap) {
        state.monitors = snap;
        renderMonitors();
      }
    });
    $('#verify-login').addEventListener('click', () => {
      const btn = $('#verify-login');
      if (btn.dataset.fresh === '1') {
        reloginFresh(btn);
        return;
      }
      state.switchAfterLogin = true;
      busy(btn, () => invoke('kit:login.open'));
    });
    $('#whoami').addEventListener('click', onWhoamiClick);
    $('#whoami').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      onWhoamiClick();
    });
    $('#verify-close').addEventListener('click', () => $('#verify-banner').classList.add('kit-hidden'));
    $('#btn-clear-jobs').addEventListener('click', () => busy(null, () => state.jobs.clearFinished()));
    $('#btn-reset-dir').addEventListener('click', () => busy(null, () => state.settingsCtl.save({ downloadDir: '' })));
    $('#clip-parse').addEventListener('click', () => {
      $('#clip-banner').classList.add('kit-hidden');
      $('#input').value = state.lastClip;
      parse(state.lastClip);
    });
    $('#clip-ignore').addEventListener('click', () => {
      state.ignoredClip = state.lastClip;
      $('#clip-banner').classList.add('kit-hidden');
    });
    $('#tpl-name').addEventListener('input', updatePreviewSoon);
    window.addEventListener('focus', () => checkClipboard());

    renderResults();
    renderProfile();
    renderSearch();
    state.monitors = await invoke('monitors.get');
    renderMonitors();
    await Promise.all([refreshWhoami(), refreshLive().catch(() => {}), updatePreview().catch(() => {})]);
    checkClipboard();
    window.__ksReady = true;
  }

  main().catch((err) => {
    handleError(err);
    window.__ksReady = true;
  });
})();
