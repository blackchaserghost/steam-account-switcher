// options.js — 设置页逻辑
// 2026-09 修订（对应审计第 1/2 批）：
//   1) 保存前校验：空名 / 重名账户一律拦截，避免「空名行被静默丢弃 → 全部账户被清空」。
//   2) 保存改为「合并提交」：只上传名字/SteamID64 与新输入的密码，令牌与显示名由后台保留；
//      日常编辑不再把明文令牌读进设置页。
//   3) 未保存修改有提示（beforeunload），避免上传令牌后直接关页面导致令牌丢失。
//   4) 密码框始终是 password 类型。
//   5) 行为开关：切换后是否刷新 Steam 页面、启动时是否恢复登录态。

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

const SC = window.SteamCrypto;
const $ = (sel) => document.querySelector(sel);
const accountsEl = $('#accounts');

function send(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(resp);
    });
  });
}

let accounts = [];
let dirty = false;

function msg(text, type) {
  const m = $('#msg');
  m.textContent = text || '';
  m.className = 'msg ' + (type || '');
}
function markDirty(on) {
  dirty = on !== false;
  const badge = $('#dirty');
  if (badge) badge.classList.toggle('hidden', !dirty);
}

// 纯函数：可被测试直接调用
function validateAccountRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return { ok: false, msg: tr('atLeastOneAccount') };
  const seen = new Set();
  for (const r of list) {
    const name = String((r && r.name) || '').trim();
    if (!name) return { ok: false, msg: tr('emptyAccountName') };
    if (seen.has(name)) return { ok: false, msg: tr('duplicateAccountName', name) };
    seen.add(name);
  }
  return { ok: true };
}

// 纯函数：把 list 里 from 位置的元素移到 to 位置，返回**新数组**（不改原数组）。
// 越界一律钳到合法范围；非法入参原样返回一份拷贝 —— 拖动过程中坐标算错时宁可不动，也绝不能错位。
function moveItem(list, from, to) {
  const arr = Array.isArray(list) ? list.slice() : [];
  const n = arr.length;
  if (!n) return arr;
  const f = Number(from);
  const t = Number(to);
  if (!Number.isInteger(f) || f < 0 || f >= n) return arr;
  if (!Number.isInteger(t)) return arr;
  const dest = Math.max(0, Math.min(n - 1, t));
  if (f === dest) return arr;
  const [item] = arr.splice(f, 1);
  arr.splice(dest, 0, item);
  return arr;
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

// 名称格下面那行小字：登录名（改名后仍用它登录）
function metaTextFor(acc) {
  const parts = [];
  const login = String(acc.loginName || '').trim();
  if (login && login !== String(acc.name || '').trim()) parts.push(tr('metaLoginName', login));
  return parts.join(' · ');
}

// 拖动/键盘排序的唯一入口，返回是否真的动了。
//
// **顺序很关键**：syncRowsToAccounts() 是「按下标」把 DOM 行写回 accounts 的
// （rows[i] → accounts[i]）。所以必须**先把当前输入同步回数组，再移动数组，最后整体重渲染**。
// 反过来（先挪 DOM 再同步）会串位 —— 把 A 的密码写进 B，属于数据损坏级的问题。
function reorderTo(from, to) {
  syncRowsToAccounts();
  if (from === to) return false;
  if (from < 0 || to < 0 || from >= accounts.length || to >= accounts.length) return false;
  const moved = accounts[from];
  accounts = moveItem(accounts, from, to);
  markDirty();          // 只标「有未保存的修改」，不再额外弹一句提示（重复且吵）
  renderRows();
  return accounts.indexOf(moved) === to;
}

// ---------- 指针拖动排序 ----------
// 为什么不用原生 HTML5 拖放：跟着鼠标走的是浏览器自己画的**静态幽灵图**（样式和延迟都不可控），
// 被拖的行留在原地只变半透明，其它行完全不动 —— 拖动过程中「什么都没发生」，只有松手才跳一下。
// 这里用指针事件自己实现：被拖的行跟手并「抬起」，其余行用 transform 实时让位，
// 空位会真实地留出来（所以不再需要蓝色插入线）。
//
// 关键：拖动过程**只改 transform，不动 DOM 顺序**，松手才调用 reorderTo() 真正重排。
// 这样既不会因为拖动中的重排打断输入焦点，也因为「视觉空位」与「重排后的真实布局」完全一致，
// 重排那一帧画面是连续的、不会跳。
const DRAG_THRESHOLD = 4;   // px：小于它当成点击（把手本身是可聚焦的按钮）
let dnd = null;             // { row, from, to, rows, geo, gap, startY, active }

function clearDragTransforms() {
  const rows = accountsEl.querySelectorAll('.acc-row');
  for (const r of rows) { r.style.transform = ''; r.classList.remove('dragging'); }
  accountsEl.classList.remove('dnd-active');
}

// 按「要落到第几位」给其余行算视觉位移。
// 行高可能不同（副标题会折行），所以位移量取被拖那一行自己的高度 + 行间距。
function applySlots(to) {
  const shift = dnd.geo[dnd.from].h + dnd.gap;
  dnd.rows.forEach((r, i) => {
    if (i === dnd.from) return;
    let off = 0;
    if (dnd.from < to && i > dnd.from && i <= to) off = -shift;
    else if (dnd.from > to && i >= to && i < dnd.from) off = shift;
    r.style.transform = off ? 'translateY(' + off + 'px)' : '';
  });
}

function startDrag(e, row, handle) {
  if (e.button !== 0 || dnd) return;
  const rows = Array.from(accountsEl.querySelectorAll('.acc-row'));
  const from = rows.indexOf(row);
  if (from < 0) return;
  const geo = rows.map((r) => ({ top: r.offsetTop, h: r.offsetHeight }));
  const gap = rows.length > 1 ? Math.max(0, geo[1].top - (geo[0].top + geo[0].h)) : 0;
  dnd = { row, from, to: from, rows, geo, gap, startY: e.clientY, active: false };
  // 合成事件的 pointerId 没有活跃指针，setPointerCapture 会抛。我们本来也依赖 window 监听，
  // 拿不到捕获不影响功能；真实鼠标/触屏下窗口监听同样收得到 move。
  try { handle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  window.addEventListener('pointermove', onDragMove);
  window.addEventListener('pointerup', onDragEnd);
  window.addEventListener('pointercancel', onDragEnd);
}

function onDragMove(e) {
  if (!dnd) return;
  const dy = e.clientY - dnd.startY;
  if (!dnd.active) {
    if (Math.abs(dy) < DRAG_THRESHOLD) return;   // 还没过阈值：当成点击，什么都不做
    dnd.active = true;
    dnd.row.classList.add('dragging');
    accountsEl.classList.add('dnd-active');
  }
  if (e.cancelable) e.preventDefault();
  // 被拖的行：跟手 + 抬起
  dnd.row.style.transform = 'translateY(' + dy + 'px) scale(1.02)';
  // 目标位次 = 有几行的（**原始**）中心线在这行当前中心线的上方。
  // 必须用原始中心线比较：其它行只是做视觉位移，并没有真的换位。
  const g = dnd.geo[dnd.from];
  const center = g.top + g.h / 2 + dy;
  let to = 0;
  for (let i = 0; i < dnd.rows.length; i++) {
    if (i === dnd.from) continue;
    if (dnd.geo[i].top + dnd.geo[i].h / 2 < center) to++;
  }
  dnd.to = to;
  applySlots(to);
}

function onDragEnd() {
  if (!dnd) return;
  const d = dnd;
  dnd = null;
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointerup', onDragEnd);
  window.removeEventListener('pointercancel', onDragEnd);
  // 先清掉所有视觉位移，再重排 —— 两步在同一个任务里，浏览器只会画最终帧。
  // 因为「空位」本来就等于重排后的布局，这一帧视觉上是连续的、不跳。
  clearDragTransforms();
  if (!d.active) return;
  reorderTo(d.from, d.to);
}

// 重渲染后把手是新元素，键盘排序完要把焦点还给「同一个账户」的把手，否则连按就断了
function focusHandleAt(i) {
  const rows = accountsEl.querySelectorAll('.acc-row');
  const h = rows[i] ? rows[i].querySelector('.drag-handle') : null;
  if (h) h.focus();
}

function makeRow(acc) {
  const row = document.createElement('div');
  row.className = 'acc-row';
  row._acc = acc;

  // 拖拽把手：只有把手能起拖（整行可拖会在输入框里选中文字时误触发拖动）。
  // 它同时是键盘入口：聚焦后 Alt+↑/↓ 移动一位。
  const handle = document.createElement('button');
  handle.type = 'button';
  handle.className = 'drag-handle';
  handle.title = tr('dragHandleTitle');
  handle.setAttribute('aria-label', tr('dragHandleAria', acc.name || tr('unnamed')));
  handle.innerHTML = '<svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true">'
    + '<circle cx="4" cy="3" r="1.5"/><circle cx="8" cy="3" r="1.5"/>'
    + '<circle cx="4" cy="8" r="1.5"/><circle cx="8" cy="8" r="1.5"/>'
    + '<circle cx="4" cy="13" r="1.5"/><circle cx="8" cy="13" r="1.5"/></svg>';

  handle.addEventListener('pointerdown', (e) => startDrag(e, row, handle));
  handle.addEventListener('keydown', (e) => {
    if (!e.altKey) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const from = accounts.indexOf(acc);
    const to = e.key === 'ArrowUp' ? from - 1 : from + 1;
    if (to < 0 || to >= accounts.length) return;
    if (reorderTo(from, to)) focusHandleAt(to);
  });

  const nameCell = document.createElement('div');
  nameCell.className = 'name-cell';
  const name = document.createElement('input');
  name.type = 'text'; name.value = acc.name || ''; name.placeholder = tr('accountNamePlaceholder');
  name.setAttribute('aria-label', tr('accountNameAria'));
  // data-field 是行内取值的唯一依据：按 querySelectorAll('input')[i] 下标取值会在
  // 增删列/调整顺序时静默错位（把密码读成别的字段），属于数据损坏级的问题。
  name.setAttribute('data-field', 'name');
  name.addEventListener('input', () => { acc.name = name.value; markDirty(); });
  nameCell.appendChild(name);
  const meta = document.createElement('div');
  meta.className = 'acc-meta';
  meta.textContent = metaTextFor(acc);
  nameCell.appendChild(meta);

  const pwd = document.createElement('input');
  pwd.type = 'password';
  pwd.setAttribute('aria-label', tr('accountPasswordAria'));
  pwd.setAttribute('data-field', 'password');
  pwd.value = acc._pwdEdited ? (acc._pwdNew || '') : '';
  pwd.placeholder = acc.hasPassword ? tr('passwordSaved') : tr('passwordNotSaved');
  pwd.addEventListener('input', () => { acc._pwdEdited = true; acc._pwdNew = pwd.value; markDirty(); });

  // SteamID64 不再提供输入框：它由「登录成功」或「上传 .maFile」自动写入
  // （background 的 persistSteamId / 上传解析），已有的值在保存时原样保留。

  const hasToken = !!(acc.hasSharedSecret || acc.hasIdentitySecret) && !acc._clearToken;
  const tokenStatus = document.createElement('span');
  tokenStatus.className = 'token-status ' + (hasToken ? 'on' : 'off');
  tokenStatus.textContent = hasToken ? tr('tokenUploaded') : (acc._clearToken ? tr('tokenPendingClear') : tr('tokenNotUploaded'));

  const copyRev = document.createElement('button');
  copyRev.type = 'button';
  copyRev.textContent = tr('copyRecovery');
  copyRev.disabled = !acc.hasRevocationCode;
  if (copyRev.disabled) copyRev.title = tr('copyRecoveryHint');
  copyRev.onclick = async () => {
    const r = await send({ type: 'GET_REVOCATION_CODE', name: acc.name });
    if (!r || !r.ok || !r.code) { msg(tr('noRecoveryCode'), 'err'); return; }
    try {
      await navigator.clipboard.writeText(r.code);
      copyRev.textContent = tr('copied');
      setTimeout(() => { copyRev.textContent = tr('copyRecovery'); }, 1500);
      msg(tr('copiedRecoveryCode', acc.name), 'ok');
    } catch (e) {
      msg(tr('copyFailedClipboard'), 'err');
    }
  };
  const exportMa = document.createElement('button');
  exportMa.type = 'button';
  exportMa.textContent = tr('exportMaFile');
  exportMa.disabled = !acc.hasMaFile;
  if (exportMa.disabled) exportMa.title = tr('exportMaHint');
  exportMa.onclick = async () => {
    const r = await send({ type: 'GET_MAFILE', name: acc.name });
    if (!r || !r.ok || !r.maFile) { msg(tr('noMaFileToExport'), 'err'); return; }
    const blob = new Blob([JSON.stringify(r.maFile, null, 2)], { type: 'application/json' });
    const href = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = href;
    link.download = (acc.name || 'account') + '.maFile';
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
    msg(tr('exportedFile', link.download), 'ok');
  };

  const delToken = document.createElement('button');
  delToken.type = 'button';
  delToken.textContent = tr('deleteToken');
  delToken.title = tr('deleteTokenTitle');
  delToken.onclick = () => {
    acc._clearToken = true; acc.hasSharedSecret = false; acc.hasIdentitySecret = false;
    acc.hasMaFile = false; acc.hasRevocationCode = false; acc._newMaFile = null;   // 底稿里也有密钥，一起清
    markDirty(); renderRows(); msg(tr('tokenMarkedDeleted'), 'ok');   // 「未保存」由角标说明，不再额外催保存
  };

  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'danger';
  del.title = tr('deleteAccountTitle');
  del.setAttribute('aria-label', tr('deleteAccountAria', acc.name || ''));
  del.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>';
  del.onclick = () => {
    if (!confirm(tr('deleteAccountConfirm', acc.name || tr('unnamed')))) return;
    syncRowsToAccounts();
    accounts = accounts.filter((a) => a !== acc);
    markDirty(); renderRows();
  };

  row.appendChild(handle);
  row.appendChild(nameCell); row.appendChild(pwd);
  row.appendChild(tokenStatus); row.appendChild(copyRev); row.appendChild(exportMa); row.appendChild(delToken); row.appendChild(del);
  return row;
}

function renderRows() {
  accountsEl.innerHTML = '';
  if (accounts.length === 0) {
    const e = document.createElement('div');
    e.className = 'empty';
    e.textContent = tr('noAccountsSettings');
    accountsEl.appendChild(e);
    return;
  }
  for (const acc of accounts) accountsEl.appendChild(makeRow(acc));
}

// 把当前 DOM 里已输入的账户名/密码同步回内存 accounts（按行序）。
// 取值一律按 data-field 定位，不用下标 —— 下标读法在删列/调序后会静默错位。
function syncRowsToAccounts() {
  const rows = Array.from(accountsEl.querySelectorAll('.acc-row'));
  rows.forEach((row, i) => {
    const acc = accounts[i];
    if (!acc) return;
    const nameEl = row.querySelector('input[data-field="name"]');
    if (nameEl) acc.name = nameEl.value;
    const pwdEl = row.querySelector('input[data-field="password"]');
    if (acc._pwdEdited && pwdEl) acc._pwdNew = pwdEl.value;
    // steamId64 不在这里维护：它由登录/maFile 自动写入，保存时原样带到后台
  });
}

async function load() {
  const full = await send({ type: 'GET_ACCOUNTS_EDIT' });
  accounts = ((full && full.accounts) || []).map((a) => Object.assign({}, a, { _origName: a.name }));
  const settings = (full && full.settings) || {};
  const reloadBox = $('#reloadTabs');
  if (reloadBox) reloadBox.checked = settings.reloadSteamTabsOnSwitch !== false;
  const restoreBox = $('#restoreOnStartup');
  if (restoreBox) restoreBox.checked = settings.restoreSessionOnStartup !== false;
  const keepBox = $('#keepSession');
  if (keepBox) keepBox.checked = settings.keepSessionOnLogout !== false;
  renderRows();
  markDirty(false);
}

async function save() {
  syncRowsToAccounts();
  const check = validateAccountRows(accounts);
  if (!check.ok) { msg(check.msg, 'err'); return; }

  // 删除账户时二次确认（按「改名前的名字」比对，改名不会被误报成删除）
  const before = await send({ type: 'GET_ACCOUNTS_EDIT' });
  const beforeNames = ((before && before.accounts) || []).map((a) => a.name);
  const keptOrig = new Set(accounts.map((a) => String(a._origName || a.name || '').trim()));
  const removed = beforeNames.filter((n) => !keptOrig.has(n));
  if (removed.length && !confirm(tr('deleteAccountsConfirm', removed.join(listSep())))) return;

  const rows = accounts.map((a) => {
    // origName 让后台能按「改名前的名字」找回令牌/密码，改名不会丢令牌
    const row = { name: a.name, origName: a._origName || '', steamId64: a.steamId64 || '' };
    if (a._pwdEdited) row.password = a._pwdNew || '';
    if (a._clearToken) row.clearToken = true;
    if (a._newMaFile) row.maFile = a._newMaFile;
    // 上传解析出来、还没落盘的令牌：点「保存设置」时一起写入
    if (a._newSharedSecret) row.sharedSecret = a._newSharedSecret;
    if (a._newIdentitySecret) row.identitySecret = a._newIdentitySecret;
    if (a._newLoginName) row.loginName = a._newLoginName;
    return row;
  });
  const r = await send({ type: 'SAVE_ACCOUNTS', accounts: rows });
  if (!r || !r.ok) { msg((r && r.msg) || tr('saveFailed'), 'err'); return; }
  await send({
    type: 'SAVE_SETTINGS',
    settings: {
      reloadSteamTabsOnSwitch: !!($('#reloadTabs') && $('#reloadTabs').checked),
      restoreSessionOnStartup: !!($('#restoreOnStartup') && $('#restoreOnStartup').checked),
      keepSessionOnLogout: !!($('#keepSession') && $('#keepSession').checked)
    }
  });
  markDirty(false);
  await load();
  msg(removed.length ? tr('savedOkDeleted', removed.length) : tr('savedOk'), 'ok');
}

async function uploadFiles(files) {
  if (!files || files.length === 0) { msg(tr('noMaFilesSelected'), 'err'); return; }
  msg(tr('parsingFiles', files.length));
  syncRowsToAccounts();
  const map = new Map();
  for (const a of accounts) {
    const nm = String(a.name || '').trim();
    if (!nm) continue;
    map.set(nm, a);
  }
  let okCount = 0;
  const bad = [];
  for (const f of files) {
    let parsed;
    try { parsed = SC.parseMaFile(await f.text()); } catch (e) { bad.push(f.name); continue; }
    if (!parsed || !parsed.sharedSecret) { bad.push(f.name); continue; }
    const name = parsed.name || f.name.replace(/\.maFile$/i, '');
    if (!name) { bad.push(f.name); continue; }
    const prev = map.get(name) || {};
    map.set(name, {
      name,
      _origName: prev._origName || '',
      steamId64: parsed.steamId || prev.steamId64 || '',
      hasSharedSecret: !!parsed.sharedSecret,
      hasIdentitySecret: !!parsed.identitySecret,
      hasPassword: !!prev.hasPassword,
      personaName: prev.personaName || '',
      avatar: prev.avatar || '',
      _pwdEdited: !!prev._pwdEdited,
      _pwdNew: prev._pwdNew || '',
      // 新导入的令牌要交给后台写入，用一个临时字段带过去
      _newSharedSecret: parsed.sharedSecret,
      _newIdentitySecret: parsed.identitySecret || '',
      _newMaFile: (parsed.raw && typeof parsed.raw === 'object') ? parsed.raw : null,
      hasMaFile: !!(parsed.raw && typeof parsed.raw === 'object'),
      hasRevocationCode: !!String((parsed.raw && parsed.raw.revocation_code) || '').trim(),
      // maFile 里的 account_name 才是登录名：即使保存前改了显示名，也要用它登录
      _newLoginName: name,
      _clearToken: false
    });
    okCount++;
  }
  accounts = [...map.values()];
  renderRows();
  // 用户要求：上传只解析、不落盘；令牌留在内存里，点「保存设置」才写入存储。
  // 提示里不再催「记得点保存设置」—— 页面上的「有未保存的修改」角标已经说明了这一点。
  if (okCount) markDirty(true);
  const parts = [];
  if (okCount) parts.push(tr('parsedTokens', okCount));
  if (bad.length) parts.push(tr('parseFailed', bad.length, bad.join(listSep())));
  msg(parts.join(semiSep()) || tr('noImportableTokens'), bad.length ? 'err' : 'ok');
}

// ---------- 通过 Steam 登录添加令牌 ----------
let linkStage = 'idle';
let linkBusy = false;

function linkMsg(text, type) {
  const m = $('#linkMsg');
  if (!m) return;
  m.textContent = text || '';
  m.className = 'msg ' + (type || '');
}
function setLinkResult(text) {
  const el = $('#linkResult');
  if (!el) return;
  el.textContent = text || '';
  el.classList.toggle('hidden', !text);
}
function linkApplyUi() {
  const active = linkStage === 'code' || linkStage === 'finalize' || linkStage === 'migrateCode';
  const busy = linkBusy;
  const stageBox = $('#linkStage');
  const cancel = $('#linkCancelBtn');
  if (stageBox) stageBox.classList.toggle('hidden', !active);
  if (cancel) cancel.disabled = busy;
  const user = $('#linkUser');
  const pwd = $('#linkPassword');
  const start = $('#linkStartBtn');
  const submit = $('#linkSubmitBtn');
  if (start) start.disabled = busy || active || !user || !user.value.trim() || !pwd || !pwd.value;
  if (submit) submit.disabled = busy;
  if (user) user.disabled = busy || active;
  if (pwd) pwd.disabled = busy || active;
}
function linkSetStage(stage, hint) {
  linkStage = stage || 'idle';
  const hintEl = $('#linkHint');
  if (hintEl) hintEl.textContent = hint || '';
  linkApplyUi();
}
function handleLinkResp(resp) {
  if (!resp || !resp.ok) {
    const keep = resp && resp.stage === linkStage && (linkStage === 'code' || linkStage === 'finalize' || linkStage === 'migrateCode');
    if (!keep) linkSetStage('idle', '');
    if (resp && resp.stage === 'done' && resp.revocationCode) setLinkResult(tr('linkRevocationCode', resp.revocationCode));
    linkMsg((resp && resp.msg) || tr('linkLoginFailed'), 'err');
    linkApplyUi();
    return;
  }
  if (resp.stage === 'done') {
    linkSetStage('idle', '');
    setLinkResult(resp.revocationCode ? tr('linkRevocationCode', resp.revocationCode) : '');
    const codeEl = $('#linkCode');
    if (codeEl) codeEl.value = '';
    const pwdEl = $('#linkPassword');
    if (pwdEl) pwdEl.value = '';
    linkMsg(tr('linkDone'), 'ok');
    load().then(() => linkApplyUi()).catch(() => {});
    return;
  }
  if (resp.stage === 'code' || resp.stage === 'finalize' || resp.stage === 'migrateCode') {
    const codeEl = $('#linkCode');
    if (codeEl) { codeEl.value = ''; codeEl.focus(); }
    linkSetStage(resp.stage, resp.hint || '');
    linkMsg('', '');
    linkApplyUi();
    return;
  }
  linkSetStage('idle', '');
  linkApplyUi();
}
async function linkStart() {
  if (linkBusy) return;
  const userEl = $('#linkUser');
  const username = userEl ? userEl.value.trim() : '';
  if (!username) { linkMsg(tr('linkNeedUsername'), 'err'); return; }
  const pwdEl = $('#linkPassword');
  if (!pwdEl || !pwdEl.value) { linkMsg(tr('linkNeedPassword'), 'err'); return; }
  linkMsg(tr('linkWorking'), '');
  setLinkResult('');
  linkBusy = true;
  linkApplyUi();
  try {
    const resp = await send({ type: 'TOKEN_LINK_START', username, password: pwdEl.value });
    linkBusy = false;
    handleLinkResp(resp || { ok: false, msg: tr('linkLoginFailed') });
  } catch (e) {
    linkBusy = false;
    linkApplyUi();
    linkMsg((e && e.message) || tr('linkLoginFailed'), 'err');
  }
}
async function linkSubmit() {
  if (linkBusy) return;
  const codeEl = $('#linkCode');
  const code = codeEl ? codeEl.value.trim() : '';
  if (!code) { linkMsg(tr('linkNeedCode'), 'err'); return; }
  const type = linkStage === 'code' ? 'TOKEN_LINK_CODE'
    : linkStage === 'finalize' ? 'TOKEN_LINK_FINALIZE'
      : linkStage === 'migrateCode' ? 'TOKEN_LINK_MIGRATE_CONTINUE' : '';
  if (!type) return;
  linkMsg(tr('linkWorking'), '');
  linkBusy = true;
  linkApplyUi();
  try {
    const resp = await send({ type, code });
    linkBusy = false;
    handleLinkResp(resp || { ok: false, msg: tr('linkLoginFailed') });
  } catch (e) {
    linkBusy = false;
    linkApplyUi();
    linkMsg((e && e.message) || tr('linkLoginFailed'), 'err');
  }
}
function openLinkModal() {
  const m = $('#linkModal');
  if (!m) return;
  m.classList.remove('hidden');
  linkResume().then(() => {
    const userEl = $('#linkUser');
    if (linkStage === 'idle' && userEl) userEl.focus();
  });
}
function closeLinkModal() {
  const m = $('#linkModal');
  if (m) m.classList.add('hidden');
}
async function linkCancel() {
  if (linkBusy) return;
  linkSetStage('idle', '');
  setLinkResult('');
  linkMsg('', '');
  closeLinkModal();
  await send({ type: 'TOKEN_LINK_CANCEL' }).catch(() => {});
}
async function linkResume() {
  try {
    const st = await send({ type: 'TOKEN_LINK_STATUS' });
    if (st && st.ok && st.active && (st.username || st.name)) {
      const userEl = $('#linkUser');
      const username = st.username || st.name;
      if (userEl && !userEl.value.trim()) userEl.value = username;
      if (st.stage === 'code' || st.stage === 'finalize' || st.stage === 'migrateCode') {
        linkSetStage(st.stage, st.hint || '');
        linkMsg('', '');
      }
    }
  } catch (e) { /* ignore */ }
  linkApplyUi();
}

// ---------- 诊断日志 ----------
function fmtTs(ms) {
  const d = new Date(Number(ms) || 0);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function renderDiag(list) {
  const box = $('#diagList');
  if (!box) return;
  if (!list || !list.length) { box.textContent = tr('noLogs'); return; }
  box.textContent = list.slice().reverse().map((e) => '[' + fmtTs(e.at) + '] ' + (e.msg || '')).join('\n');
}
async function refreshDiag() {
  const box = $('#diagList');
  if (box) box.textContent = tr('reading');
  try {
    const r = await send({ type: 'GET_DIAG' });
    renderDiag(r && r.diagLog);
  } catch (e) {
    if (box) box.textContent = tr('loadFailedWith', e.message);
  }
}

// ---------- 事件绑定 ----------
$('#saveBtn').onclick = () => save().catch((e) => msg(tr('saveFailedWith', e.message), 'err'));
$('#addBtn').onclick = () => {
  syncRowsToAccounts();
  accounts.push({ name: '', steamId64: '', hasPassword: false, hasSharedSecret: false, hasIdentitySecret: false, _pwdEdited: false, _pwdNew: '' });
  markDirty(); renderRows();
  const rows = accountsEl.querySelectorAll('.acc-row');
  if (rows.length) rows[rows.length - 1].querySelector('input').focus();
};
$('#uploadBtn').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = (e) => {
  const files = Array.from(e.target.files || []);
  uploadFiles(files).catch((x) => msg(tr('uploadFailedWith', x.message || x), 'err'));
  e.target.value = '';
};
if ($('#reloadTabs')) $('#reloadTabs').onchange = () => markDirty();
if ($('#restoreOnStartup')) $('#restoreOnStartup').onchange = () => markDirty();
if ($('#diagRefresh')) $('#diagRefresh').onclick = () => refreshDiag();
if ($('#diagClear')) $('#diagClear').onclick = async () => {
  await send({ type: 'CLEAR_DIAG' }).catch(() => {});
  renderDiag([]);
};

window.addEventListener('beforeunload', (e) => {
  if (!dirty) return;
  e.preventDefault();
  e.returnValue = '';
});

if ($('#linkOpenBtn')) $('#linkOpenBtn').onclick = () => openLinkModal();
if ($('#linkModalClose')) $('#linkModalClose').onclick = () => closeLinkModal();
if ($('#linkModal')) $('#linkModal').addEventListener('click', (e) => { if (e.target === $('#linkModal')) closeLinkModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLinkModal(); });
if ($('#linkStartBtn')) $('#linkStartBtn').onclick = () => linkStart();
if ($('#linkSubmitBtn')) $('#linkSubmitBtn').onclick = () => linkSubmit();
if ($('#linkCancelBtn')) $('#linkCancelBtn').onclick = () => linkCancel();
if ($('#linkUser')) $('#linkUser').addEventListener('input', () => linkApplyUi());
if ($('#linkPassword')) $('#linkPassword').addEventListener('input', () => linkApplyUi());
if ($('#linkPassword')) $('#linkPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); linkStart(); } });
if ($('#linkCode')) $('#linkCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); linkSubmit(); } });

load().then(() => linkResume()).catch((e) => msg(tr('loadFailedWith', e.message), 'err'));
