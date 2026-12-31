// popup.js — 扩展弹窗逻辑
// 2026-09 修订（对应审计第 1/2 批）：
//   1) 显示当前激活账户（后台 GET_STATE 现在返回 activeAccount）。
//   2) 按钮置灰条件按实际依赖判断：验证码只要 shared_secret，确认要 steamId64 + identity_secret。
//   3) 切换过程中禁用按钮，避免连点触发多次静默登录。
//   4) 动态码带倒计时，过期自动刷新；复制失败给出提示。
//   5) 确认弹窗按真实类型显示（交易报价/市场上架/账号变更），批量操作前列出明细。

'use strict';

function isZh() {
  try { return /^zh/i.test((chrome.i18n && chrome.i18n.getUILanguage && chrome.i18n.getUILanguage()) || ''); }
  catch (e) { return true; }
}
function tr(key, ...args) {
  let msg = '';
  try { msg = (chrome.i18n && chrome.i18n.getMessage && chrome.i18n.getMessage(key)) || ''; }
  catch (e) { msg = ''; }
  if (!msg) return key;
  return msg.replace(/\{(\d+)\}/g, (m, i) => (args[i] != null ? String(args[i]) : m));
}
function listSep() { return isZh() ? '、' : ', '; }
function semiSep() { return isZh() ? '；' : '; '; }
function applyI18nStatic() {
  if (typeof document === 'undefined' || !document.querySelectorAll) return;
  document.querySelectorAll('[data-i18n]').forEach((n) => { n.textContent = tr(n.getAttribute('data-i18n')); });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((n) => { n.setAttribute('placeholder', tr(n.getAttribute('data-i18n-placeholder'))); });
  document.querySelectorAll('[data-i18n-aria-label]').forEach((n) => { n.setAttribute('aria-label', tr(n.getAttribute('data-i18n-aria-label'))); });
  try { if (document.documentElement) document.documentElement.lang = isZh() ? 'zh-CN' : 'en'; } catch (e) { /* ignore */ }
}
applyI18nStatic();

const $ = (sel) => document.querySelector(sel);
const statusEl = $('#status');
const listEl = $('#list');
const modalEl = $('#modal');
const modalTitle = $('#modalTitle');
const modalMsg = $('#modalMsg');
const modalBody = $('#modalBody');
const selAll = $('#selAll');

let modalAccount = null;
let modalItems = [];
let codeTimer = null;
let busy = false;
let pendingCodeName = null;
let observedSteamId = '';    // 浏览器实际登录的 SteamID64（'' = 未登录），由后台读 cookie 得到
let observedAccount = '';    // 上面那个 ID 对应到插件里的哪个账户（'' = 未收录）

function kindLabel(kind) {
  return tr(kind === 'trade' ? 'kindTrade' : kind === 'market' ? 'kindMarket' : kind === 'account' ? 'kindAccount' : 'kindOther');
}

function send(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(resp);
    });
  });
}

function showStatus(text, type) {
  statusEl.textContent = text || '';
  statusEl.className = 'status ' + (type || '');
  statusEl.classList.toggle('hidden', !text);
}

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

// 账户对外显示名：优先 Steam 昵称，未取到资料时回退账户名。
function accountDisplayName(acc) {
  if (!acc) return '';
  return acc.personaName || acc.name || '';
}

// 没有头像数据时用的占位图：Steam 官方的默认头像（深色方块 + 白色问号）。
// 以前这里是自己画的一个「灰底 + 字母 S」的 data URI，既不像 Steam 也不是 Steam 的素材。
// 直链即可 —— <img> 不受 host_permissions 约束。
// 注意：**同一张图、同一个 `_full` 后缀，在不同 CDN 域名下的分辨率能差很多**
// （真机实测 avatars.st.dl.eccdnx.com 给 184×184，avatars.steamstatic.com 只给 32×32），
// 而且前者是区域性的域名，换网络/关加速器就可能解析不了 —— 所以排成降级链，
// 而不是只写一个 URL（只写一个的话，首选域挂掉就退化成一个空白方块）。
const DEFAULT_AVATARS = [
  'https://avatars.st.dl.eccdnx.com/fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb_full.jpg',
  'https://avatars.steamstatic.com/fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb_full.jpg'
];

function setButtonsDisabled(on) {
  listEl.querySelectorAll('button').forEach((b) => { b.disabled = on || b.dataset.forceDisabled === '1'; });
}

// 同一份列表只允许最新一次绘制落地：切换成功、资料回写、补头像各自会触发 render()，
// 旧写法是「先清空 → await GET_STATE → 追加」，两次 render 都能通过清空这一步，
// 于是各自追加一遍整份列表（真机：4 个账户显示成 8 行）。
let renderSeq = 0;
let renderTimer = null;
async function render() {
  const seq = ++renderSeq;
  if (codeTimer) { clearInterval(codeTimer); codeTimer = null; }
  const state = await send({ type: 'GET_STATE' });
  if (seq !== renderSeq) return;   // 已有更新的一次绘制在跑：这次整体放弃，不碰 DOM
  listEl.innerHTML = '';           // 清空与填充之间不得再有 await，否则又会被插队
  const accounts = (state && state.accounts) || [];
  // 「当前」以浏览器**真实登录态**为准（后台读 cookie 得到），不是「扩展上次切成了谁」。
  // 这样手动退出 / 手动登录成别的账户之后，标记和「确认前要不要先切换」都不会错。
  observedSteamId = String((state && state.observedSteamId) || '');
  observedAccount = String((state && state.observedAccount) || '');
  const observed = { steamId64: observedSteamId, account: observedAccount };
  // 存的登录令牌已过期（cookie 壳还在、芯死了）→ 行内标注，否则会出现「插件标着已登录、Steam 却不认」
  const expiredSessions = (state && state.expiredSessions) || [];

  if (accounts.length === 0) {
    listEl.appendChild(el('div', 'acc empty-msg', tr('noAccountsHint')));
  }

  for (const acc of accounts) {
    const isCur = isCurrentAccount(acc, observedSteamId, observedAccount);
    const row = el('div', 'acc' + (isCur ? ' active' : ''));
    const avatar = el('img', 'avatar');
    // 降级链：真实头像（如果有）→ 首选占位图 → 备用占位图。任一步加载失败就试下一个，
    // 全失败才留空（.acc .avatar 自带深色底，不会是破图图标）。
    const avChain = (acc.avatar ? [acc.avatar] : []).concat(DEFAULT_AVATARS);
    let avStep = 0;
    avatar.src = avChain[0];
    avatar.alt = '';
    avatar.onerror = () => {
      avStep++;
      if (avStep < avChain.length) avatar.src = avChain[avStep];
      else avatar.onerror = null;
    };
    row.appendChild(avatar);

    const info = el('div', 'info');
    const nameLine = el('div', 'name');
    if (isCur) {
      const curDot = el('span', 'cur-dot');
      curDot.title = tr('currentLogin');
      nameLine.appendChild(curDot);
    }
    nameLine.appendChild(el('span', 'name-text', accountDisplayName(acc)));
    info.appendChild(nameLine);
    // 副标题两行：第一行登录名，第二行 SteamID64
    const sub = el('div', 'sub');
    sub.appendChild(el('div', 'sub-line', tr('usernameLabel', acc.loginName || acc.name || '')));
    const idLine = el('div', 'sub-line', tr('idLabel', acc.steamId64 || tr('missingSteamId')));
    if (expiredSessions.indexOf(acc.name) >= 0 && !isCur) {
      const stale = el('span', 'expired-note', tr('sessionExpiredNote'));
      stale.title = tr('sessionExpiredTitle');
      idLine.appendChild(stale);
    }
    sub.appendChild(idLine);
    info.appendChild(sub);
    row.appendChild(info);

    const btns = el('div', 'buttons');
    const switchBtn = el('button', 'primary', isCur ? tr('relogin') : tr('switchAccount'));
    switchBtn.onclick = (e) => { e.stopPropagation(); switchAccount(acc, isCur); };

    // 验证码只依赖 shared_secret；确认依赖 steamId64 + identity_secret
    const canCode = !!acc.hasSharedSecret;
    const canConfirm = !!(acc.steamId64 && acc.hasIdentitySecret);
    const codeBtn = el('button', '', tr('codeButton'));
    if (!canCode) { codeBtn.disabled = true; codeBtn.dataset.forceDisabled = '1'; codeBtn.title = tr('noSharedSecretTitle'); }
    codeBtn.onclick = (e) => { e.stopPropagation(); if (!canCode) return showStatus(codeBtn.title, 'err'); getCode(acc); };
    const confirmBtn = el('button', '', tr('confirmButton'));
    if (!canConfirm) {
      confirmBtn.disabled = true; confirmBtn.dataset.forceDisabled = '1';
      confirmBtn.title = acc.steamId64 ? tr('noIdentitySecretTitle') : tr('missingSteamIdConfirmTitle');
    }
    confirmBtn.onclick = async (e) => {
      e.stopPropagation();
      if (!canConfirm) return showStatus(confirmBtn.title, 'err');
      // Steam 的确认接口按会话 cookie 认人 → 浏览器实际登录的不是目标账户时先自动切过去。
      // 这里必须用观测值：用手动登录/退出之前记下的 activeName 会判断错（弹窗以为不用切、
      // 后台却按真实 cookie 拒绝，用户点确认永远失败）。
      if (needsSwitchForConfirm(acc, { steamId64: observedSteamId, account: observedAccount })) {
        showStatus(tr('needSwitchBeforeConfirm', accountDisplayName(acc)));
        await switchAccount(acc);   // 内部会重新 render，observedSteamId 随之刷新
        if (needsSwitchForConfirm(acc, { steamId64: observedSteamId, account: observedAccount })) {
          showStatus(tr('switchNotDoneForConfirm'), 'err');
          return;
        }
      }
      openConfirmModal(acc);
    };
    btns.appendChild(switchBtn);
    btns.appendChild(codeBtn);
    btns.appendChild(confirmBtn);
    row.appendChild(btns);

    listEl.appendChild(row);
  }

  // 浏览器登录的是插件里没有的账户（你手动登录的） → 明说，且上面不会给任何一行打「当前」标。
  // 只报状态：不加解释、不加操作指引（用户明确要求）。
  if (observedSteamId && !observedAccount) {
    showStatus(tr('notLoggedInNotListed', observedSteamId), 'warn');
  } else if (!observedSteamId) {
    // 未登录时什么都标不出来，说清楚状态即可，否则看起来像「插件坏了 / 不显示当前登录了」
    const stale = expiredSessions.filter((n) => accounts.some((a) => a.name === n));
    showStatus(tr('notLoggedIn') +
      (stale.length ? tr('expiredSessionsSuffix', stale.join(listSep())) : ''), 'warn');
  }

  // 上次登录还在等验证码 → 恢复输入框
  if (state && state.pendingCode) showCodePanel(state.pendingCode);
  else hideCodePanel();

  // 缺失头像/显示名的账户：后台拉取资料并回写（后台带缓存，不会每次开弹窗都打 Steam）
  await fillMissingProfiles(accounts);
}

// 短时间内的多次刷新请求合并成一次绘制（资料回写常常连着来几条）。
function scheduleRender() {
  if (renderTimer) clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    renderTimer = null;
    render().catch(() => {});
  }, 200);
}

// 补齐「还没头像 / 还没显示名」的账户资料。
// 拉回来必须**当次重画**：以前只把结果存进 storage 不重画，于是新导入或刚登录的账户
// 第一次打开弹窗只能看到占位图，得关掉再开一次才显示真头像（真机复现过）。
// profileFilled 保证一次弹窗会话只跑一轮 —— 重画会再次走到这里，不加锁就会无限循环。
let profileFilled = false;
async function fillMissingProfiles(accounts) {
  if (profileFilled) return;
  profileFilled = true;
  // 只补缺口：改名后的更新交给「切换到该账户」时的强制刷新，弹窗不再按时长自动重拉
  const todo = accounts.filter((a) => a.steamId64 && (!a.avatar || !a.personaName));
  if (!todo.length) return;
  const results = await Promise.all(todo.map(async (acc) => {
    try {
      const r = await send({ type: 'FETCH_PROFILE', steamId64: acc.steamId64 });
      if (r && (r.avatar || r.personaName)) {
        await send({ type: 'SAVE_AVATAR', name: acc.name, avatar: r.avatar, personaName: r.personaName });
        return true;
      }
    } catch (e) { /* 拉不到就保持占位图，不要因此报错 */ }
    return false;
  }));
  if (results.some(Boolean) && !busy) await render();
}

async function switchAccount(acc, force) {
  if (busy) return;
  busy = true;
  setButtonsDisabled(true);
  const dn = accountDisplayName(acc);
  showStatus(force ? tr('reloggingIn', dn) : tr('switchingTo', dn));
  const t0 = Date.now();   // 用于显示这次切换走的是哪条路、花了多久
  try {
    const r = await send({ type: 'SWITCH', name: acc.name, force: !!force });
    const ms = Date.now() - t0;
    if (r && r.ok) {
      // 1.0.3 起不再有「秒切」：切换要么用 refresh_token 重新领取（约 1~2 秒），要么完整登录。
      // 耗时照实显示，以便一眼看出走的是哪条路。
      const viaText = r.via === 'cache_replay' ? tr('viaCacheReplay') : (r.via === 'full_login' ? tr('viaFullLogin') : tr('viaRefresh'));
      showStatus(tr('switchedToWithSuffix', accountDisplayName(acc), viaText, (ms / 1000).toFixed(1)), 'ok');
      await render();
    } else if (r && r.needCode) {
      // 需要手机令牌码 / 邮箱验证码 → 就地让用户输入
      showStatus('');
      showCodePanel({ name: acc.name, codeType: r.codeType, hint: r.hint });
    } else {
      showStatus((r && r.msg) || tr('switchFailedDefault'), 'err');
    }
  } catch (e) {
    showStatus(tr('switchFailedWith', e.message), 'err');
  } finally {
    busy = false;
    setButtonsDisabled(false);
  }
}

// 账号安全类确认（改手机/邮箱/密码）不允许批量放行，必须逐条点「允许」
function bulkAllowBlocked(items) {
  return (items || []).some((i) => i && i.kind === 'account');
}
// 某个账户是不是「浏览器此刻真正登录着的那一个」。以真实登录态为准，优先比 SteamID64
// （比名字可靠：显示名可以随便改，且可能出现重名），没有 ID 时才退化为按名字比。
function isCurrentAccount(acc, sid, name) {
  if (!acc || !sid) return false;
  if (String(acc.steamId64 || '')) return String(acc.steamId64) === String(sid);
  return !!name && acc.name === name;
}
// 确认前是否需要先切换到该账户。
// observed = { steamId64, account }：浏览器真实登录态；steamId64 为空表示当前没登录任何账户。
function needsSwitchForConfirm(acc, observed) {
  if (!acc || !acc.name) return false;
  const sid = String((observed && observed.steamId64) || '');
  if (!sid) return true;                                        // 没登录 → 必须先切
  if (String(acc.steamId64 || '')) return String(acc.steamId64) !== sid;
  return acc.name !== String((observed && observed.account) || '');
}



// ---------- 验证码输入 ----------
function codeMsgShow(text) {
  const el2 = $('#codeMsg');
  el2.textContent = text || '';
  el2.classList.toggle('hidden', !text);
}
function showCodePanel(info) {
  if (!info || !info.name) return;
  pendingCodeName = info.name;
  const hint = $('#codeHint');
  hint.textContent = info.hint || (Number(info.codeType) === 2 ? tr('emailCodePrompt') : tr('mobileCodePrompt'));
  const input = $('#codeInput');
  input.value = '';
  $('#codePanel').classList.remove('hidden');
  codeMsgShow('');
  input.focus();
}
function hideCodePanel() {
  $('#codePanel').classList.add('hidden');
  codeMsgShow('');
  pendingCodeName = null;
}
async function submitCode() {
  if (!pendingCodeName) return;
  const input = $('#codeInput');
  const code = input.value.trim();
  if (!code) { codeMsgShow(tr('enterCode')); input.focus(); return; }
  if (busy) return;
  busy = true;
  setButtonsDisabled(true);
  const btn = $('#codeSubmit');
  btn.disabled = true;
  showStatus(tr('submittingCode'));
  try {
    const r = await send({ type: 'SUBMIT_CODE', name: pendingCodeName, code });
    if (r && r.ok) {
      const st = await send({ type: 'GET_STATE' });
      const acc = ((st && st.accounts) || []).find((a) => a.name === r.account);
      hideCodePanel();
      showStatus(tr('switchedTo', accountDisplayName(acc) || r.account), 'ok');
      await render();
    } else {
      codeMsgShow((r && r.msg) || tr('codeVerifyFailed'));
      showStatus('');
      input.select();
    }
  } catch (e) {
    codeMsgShow(tr('submitFailed', e.message));
    showStatus('');
  } finally {
    btn.disabled = false;
    busy = false;
    setButtonsDisabled(false);
  }
}

// ---------- 交易确认弹窗 ----------
function modalMsgShow(text, type) {
  modalMsg.textContent = text || '';
  modalMsg.className = 'modal-msg ' + (type || '') + (text ? '' : ' hidden');
}

function setSelAll() {
  const checks = modalBody.querySelectorAll('input[type=checkbox].conf-check');
  let all = checks.length > 0;
  for (const c of checks) if (!c.checked) { all = false; break; }
  selAll.checked = all;
}

async function openConfirmModal(acc) {
  modalAccount = acc;
  modalTitle.textContent = tr('confirmModalTitle', accountDisplayName(acc));
  modalItems = [];
  modalEl.classList.remove('hidden');
  modalMsgShow('');
  modalBody.innerHTML = '';
  modalBody.appendChild(el('div', 'empty-msg', tr('loadingConfirmations')));
  await loadConfirmations(acc, false);
}

function closeModal() {
  modalEl.classList.add('hidden');
  modalBody.innerHTML = '';
  modalItems = [];
  modalAccount = null;
  modalMsgShow('');
  selAll.checked = false;
}

async function loadConfirmations(acc, keepMsg) {
  try {
    const r = await send({ type: 'CONFIRM_LIST', name: acc.name });
    // 弹窗已关闭或已切到别的账户：丢弃这次迟到的列表
    if (!modalAccount || modalAccount !== acc) return;
    if (r && r.listOnly && Array.isArray(r.confirmations)) {
      modalItems = r.confirmations.map((c) => ({
        id: c.id,
        key: c.key,
        kind: c.kind || 'other',
        typeName: c.typeName || '',
        title: c.headline || c.typeName || tr('confirmItemDefault'),
        sub: [c.sending, c.receiving].filter(Boolean).join(' → ') || tr('creatorId', c.creator || '')
      }));
      renderConfirmations();
      if (!keepMsg) modalMsgShow('');
    } else {
      modalBody.innerHTML = '';
      modalMsgShow((r && r.msg) || tr('loadConfirmationsFailed'), 'err');
    }
  } catch (e) {
    if (!modalAccount || modalAccount !== acc) return;
    modalBody.innerHTML = '';
    modalMsgShow(tr('readFailed', e.message), 'err');
  }
}

function renderConfirmations() {
  modalBody.innerHTML = '';
  if (!modalItems || modalItems.length === 0) {
    modalBody.appendChild(el('div', 'empty-msg', tr('noPendingConfirmations')));
    selAll.checked = false;
    return;
  }
  for (const item of modalItems) {
    const row = el('div', 'conf-row');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'conf-check';
    chk.setAttribute('data-id', item.id);
    chk.setAttribute('aria-label', tr('selectItemAria', item.title));
    chk.onchange = () => setSelAll();
    row.appendChild(chk);

    const info = el('div', 'conf-info');
    const titleLine = el('div', 'conf-title');
    titleLine.appendChild(el('span', 'kind kind-' + item.kind, kindLabel(item.kind)));
    titleLine.appendChild(document.createTextNode(' ' + item.title));
    info.appendChild(titleLine);
    info.appendChild(el('div', 'conf-sub', item.sub));
    row.appendChild(info);

    const actions = el('div', 'conf-actions');
    const okBtn = el('button', 'ok', tr('allow'));
    okBtn.onclick = () => runConfirm([{ id: item.id, key: item.key }], false);
    const cancelBtn = el('button', 'cancel', tr('deny'));
    cancelBtn.onclick = () => runConfirm([{ id: item.id, key: item.key }], true);
    actions.appendChild(okBtn);
    actions.appendChild(cancelBtn);
    row.appendChild(actions);

    modalBody.appendChild(row);
  }
  setSelAll();
}

function selectedItems() {
  const out = [];
  const checks = modalBody.querySelectorAll('input[type=checkbox].conf-check');
  for (const c of checks) {
    if (c.checked) {
      const it = modalItems.find((m) => String(m.id) === String(c.getAttribute('data-id')));
      if (it) out.push({ id: it.id, key: it.key });
    }
  }
  return out;
}

function describeItems(items) {
  const picked = modalItems.filter((m) => items.some((i) => String(i.id) === String(m.id)));
  return picked.map((m) => tr('describedItem', kindLabel(m.kind), m.title, m.sub ? tr('subParen', m.sub) : '')).join('\n');
}

async function runConfirm(items, cancel) {
  if (!modalAccount || !items || !items.length) return;
  modalMsgShow(cancel ? tr('denyingSelected') : tr('allowingSelected'), '');
  // 长连接只用于显示已完成条数；连接不可用时退回原来的处理中提示。
  let progressPort = null;
  try {
    progressPort = chrome.runtime.connect({ name: 'confirm-progress' });
    progressPort.onDisconnect.addListener(() => { void chrome.runtime.lastError; });
    progressPort.onMessage.addListener((p) => {
      if (!p || p.type !== 'CONFIRM_PROGRESS' || !modalAccount) return;
      if (!p.total) { modalMsgShow(tr(p.cancel ? 'denyingSelected' : 'allowingSelected'), ''); return; }
      modalMsgShow(tr(p.cancel ? 'denyingProgress' : 'allowingProgress', p.done, p.total), '');
    });
  } catch (e) { progressPort = null; }
  try {
    const r = await send({
      type: 'CONFIRM',
      name: modalAccount.name,
      items: items.map((i) => ({ id: i.id, key: i.key })),
      cancel: !!cancel
    });
    if (r && r.ok && (r.count || 0) > 0) {
      modalMsgShow(tr(cancel ? 'deniedCount' : 'allowedCount', r.count || 0), 'ok');
    } else if (r && r.ok) {
      modalMsgShow(r.msg || tr('noItemsLeft'), 'err');
    } else if (r && r.results && r.results.length) {
      const failed = r.results.filter((x) => !x.ok).map((x) => x.message || tr('failed')).join(semiSep());
      modalMsgShow(tr('partialFailed', r.accepted || 0, r.count || 0, failed), 'err');
    } else {
      modalMsgShow((r && r.msg) || tr('operationFailed'), 'err');
    }
    // 先按结果本地移除已成功的条目，列表刷新放到后台，不再阻塞结果展示
    const okIds = new Set(((r && r.results) || []).filter((x) => x && x.ok).map((x) => String(x.id)));
    if (okIds.size) {
      modalItems = modalItems.filter((m) => !okIds.has(String(m.id)));
      renderConfirmations();
    }
    if (modalAccount) loadConfirmations(modalAccount, true);
  } catch (e) {
    modalMsgShow(tr('operationFailedWith', e.message), 'err');
  } finally {
    if (progressPort) { try { progressPort.disconnect(); } catch (e) { /* ignore */ } }
  }
}

// ---------- 动态码 ----------
async function getCode(acc) {
  try {
    const r = await send({ type: 'GET_CODE', name: acc.name });
    if (!r || !r.ok || !r.code) {
      showStatus(tr('codeNotSupported'), 'err');
      return;
    }
    let copied = false;
    try {
      await navigator.clipboard.writeText(r.code);
      copied = true;
    } catch (e) { /* 复制失败仍显示码本身 */ }
    // 倒计时每一拍都写同一句式：复制结果只决定前缀，不换成「账户 X 的动态码」那种写法
    const paint = (secs) => showStatus(
      tr(copied ? 'codeCopied' : 'codeWithRemainingCopyFailed', r.code, secs),
      copied ? 'ok' : 'err'
    );
    let left = Number(r.secondsLeft || 30);
    paint(left);
    if (codeTimer) clearInterval(codeTimer);
    codeTimer = setInterval(async () => {
      left -= 1;
      if (left <= 0) {
        clearInterval(codeTimer); codeTimer = null;
        await getCode(acc); // 过期自动换新码
        return;
      }
      paint(left);
    }, 1000);
  } catch (e) {
    showStatus(tr('getCodeFailed', e.message), 'err');
  }
}

// ---------- 事件绑定 ----------
$('#refreshBtn').onclick = () => { render().then(() => showStatus(tr('refreshed'), 'ok')).catch((e) => showStatus(tr('refreshFailed', e.message), 'err')); };
$('#optionsBtn').onclick = () => chrome.runtime.openOptionsPage();
$('#steamBtn').onclick = async () => {
  // 已经有商店页就切过去，并把它的窗口置前。
  // 只调 tabs.update({active:true}) 的话，那个标签在别的窗口/最小化时屏幕上不会有任何变化
  // （Chrome 的 active 只管窗口内的活动标签，聚焦窗口要 windows.update({focused:true})）。
  try {
    const tabs = await chrome.tabs.query({});
    const found = tabs.find((t) => t.url && /store\.steampowered\.com/.test(t.url));
    if (found) {
      try { await chrome.tabs.update(found.id, { active: true }); } catch (e) { /* ignore */ }
      if (found.windowId != null) {
        try { await chrome.windows.update(found.windowId, { focused: true }); } catch (e) { /* ignore */ }
      }
      return;
    }
  } catch (e) { /* 查询失败就退化成新开一个 */ }
  try { await chrome.tabs.create({ url: 'https://store.steampowered.com/' }); } catch (e) { /* ignore */ }
};
$('#modalClose').onclick = () => closeModal();
$('#modalRefresh').onclick = async () => {
  if (!modalAccount) return;
  const btn = $('#modalRefresh');
  if (btn.disabled) return;   // 上一次刷新还没回来就忽略，避免连点叠出多条请求
  btn.disabled = true;
  try {
    await loadConfirmations(modalAccount, true);
  } finally {
    btn.disabled = false;
  }
};
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modalEl.classList.contains('hidden')) closeModal(); });

$('#modalCancel').onclick = () => {
  const items = selectedItems();
  if (items.length === 0) { modalMsgShow(tr('selectDenyItems'), 'err'); return; }
  if (!confirm(tr('confirmDenyPrompt', items.length, describeItems(items)))) return;
  runConfirm(items, true);
};
$('#confirmSelected').onclick = () => {
  const items = selectedItems();
  if (items.length === 0) { modalMsgShow(tr('selectAllowItems'), 'err'); return; }
  const picked = modalItems.filter((m) => items.some((i) => String(i.id) === String(m.id)));
  // 账号变更类确认（改手机/邮箱/密码）风险最高，禁止批量放行，必须逐条点「允许」
  if (bulkAllowBlocked(picked)) {
    modalMsgShow(tr('bulkAccountBlocked'), 'err');
    return;
  }
  const hasTrade = picked.some((m) => m.kind === 'trade');
  const warn = hasTrade ? tr('tradeWarning') : '';
  if (!confirm(tr('confirmAllowPrompt', items.length, describeItems(items), warn))) return;
  runConfirm(items, false);
};
$('#selAll').onchange = () => {
  const on = selAll.checked;
  modalBody.querySelectorAll('input[type=checkbox].conf-check').forEach((c) => { c.checked = on; });
};

// 验证码面板
$('#codeSubmit').onclick = () => submitCode();
$('#codeCancel').onclick = () => { send({ type: 'CANCEL_CODE' }).catch(() => {}); hideCodePanel(); showStatus(tr('loginCancelled'), 'err'); };
$('#codeInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submitCode(); } });

// 后台在切换成功后补刷资料（公开接口可能比切换本身慢），刷到就重绘一次，不重发切换。
chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'PROFILE_UPDATED') return;
  scheduleRender();
});

render().catch((e) => showStatus(tr('loadFailed', e.message), 'err'));