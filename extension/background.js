// background.js — MV3 后台 Service Worker。
// 负责账户/设置存储、资料获取、切换账户（静默登录→写 cookie→回读校验）、交易确认入口。
//
// 2026-09 修订（对应审计第 1/2 批）：
//   1) 会话校验不再靠「从 store 页跨域请求 community」判定：区分「确认未登录」与「无法校验」，
//      无法校验时不再删缓存；校验前先快照 cookie，失败回滚，避免把浏览器留在半切换状态。
//   2) 写 cookie 带 expirationDate，并在浏览器启动/页面加载时检查 cookie 是否真的还在，
//      缺失就从缓存补写（修复「关浏览器后静默掉线」）。
//   3) 切换前清理旧的登录 cookie，只写一种域形态，避免同名 cookie 重复歧义。
//   4) 切换后回读校验，cookie 与目标账户不一致时不得报成功。
//   5) （1.0.3 之后已移除）「临期自动续期」组件：代码归档在 Tools/autoRefreshExpiringTokens/。
//      扩展现在只在「点切换」和「启动时按缓存补写」这两个时机改动登录态。
//   6) 交易确认：后台直连 needAuth 时继续走社区域同源兜底；不再劫持用户正在浏览的社区标签页。
//   7) 消息层校验 sender，并新增掩码读取/合并保存，明文密码与令牌不再流经设置页。

'use strict';

importScripts('steam.js', 'auth.js', 'page-mint.js');

// 用户可见文案按浏览器界面语言取词条；内部诊断日志保持中文。
function tr(key, ...args) {
  let s = key;
  try {
    const m = chrome.i18n && chrome.i18n.getMessage && chrome.i18n.getMessage(key);
    if (m) s = m;
  } catch (e) { /* ignore */ }
  for (let i = 0; i < args.length; i++) s = s.split('{' + i + '}').join(String(args[i]));
  return s;
}
function isZh() {
  try {
    const lang = (chrome.i18n && chrome.i18n.getUILanguage && chrome.i18n.getUILanguage()) || '';
    return /^zh/i.test(lang);
  } catch (e) { return true; }
}
function semiSep() { return isZh() ? '；' : '; '; }

// 网页登录会写这些 cookie（steamRefresh_steam 是网页会话的续期凭据）
const COOKIE_NAMES = ['steamLoginSecure', 'sessionid', 'steamRefresh_steam'];
// steam.tv 也是登录态的一份子：登录收尾的 transfer 会给它发一次 settoken（manifest 里有该域权限）。
// 不把它列进来，那个域就会永久停在旧账户上，而且回读/校验都看不到它。
const COOKIE_FILTERS = [{ domain: 'steampowered.com' }, { domain: 'steamcommunity.com' }, { domain: 'steam.tv' }];
const STEAM_TAB_RE = /(store\.steampowered\.com|steamcommunity\.com)/;
// 只包含我们真正有 host 权限的域：没有权限时 tab.url 读不到，
// 把 help./partner. 写进来只会让人误以为它们会被刷新。
const STEAM_ANY_RE = /(store\.steampowered\.com|steamcommunity\.com|help\.steampowered\.com)/;
          // token 距过期不到 12 小时就提前续期
const DEFAULT_COOKIE_TTL_SEC = 30 * 24 * 3600; // 拿不到 token exp 时的 cookie 兜底有效期
    // 自动续命最小间隔
 // 单账户失败后的退避起点
const PROFILE_TTL_MS = 6 * 60 * 60 * 1000;
const PROFILE_FAIL_TTL_MS = 60 * 60 * 1000;
const PROFILE_CACHE_MAX_ENTRIES = 100;
const PROFILE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SWITCH_CHECK_TTL_MS = 10 * 60 * 1000;    // 切换后校验结果的回显有效期
const CONFIRM_FRESH_MS = 10 * 60 * 1000;       // 切换后多久内做确认要强制刷新页面

const DEFAULT_SETTINGS = { reloadSteamTabsOnSwitch: true, restoreSessionOnStartup: true, keepSessionOnLogout: true };

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function nowSec() { return Math.floor(Date.now() / 1000); }

// ---------- cookie 写入串行锁 ----------
// 所有会写登录 cookie 的操作（切换账户 / 提交验证码 / 后台续期 / 启动补写 / 失效自愈）
// 必须串行执行：它们都是「清空 + 写目标账户 cookie」，并发交错会导致
// 「浏览器实际登录的账户 ≠ activeAccount」（用户看到的是切成了 B，浏览器里却是 A）。
let cookieWriteChain = Promise.resolve();
// 当前是否持有 cookie 锁。用它来判断「cookie 变化是不是扩展自己造成的」比枚举流程可靠：
// 切换 / 输码登录 / 续期 / 回滚 / 启动补写 全都走 withCookieLock，新加一条流程不会被漏掉。
let cookieLockDepth = 0;
function withCookieLock(fn) {
  const run = cookieWriteChain.then(async () => {
    cookieLockDepth++;
    try { return await fn(); } finally { cookieLockDepth--; }
  });
  cookieWriteChain = run.then(() => {}, () => {});
  return run;
}

// ---------- 存储 ----------
async function getState() {
  if (!(await isSeeded())) await seedDefaults();
  const { settings, accounts } = await chrome.storage.local.get(['settings', 'accounts']);
  return { settings: Object.assign({}, DEFAULT_SETTINGS, settings || {}), accounts: accounts || [] };
}
async function isSeeded() {
  const { settings, accounts } = await chrome.storage.local.get(['settings', 'accounts']);
  return !!(settings || (accounts && accounts.length > 0));
}
async function seedDefaults() {
  const { settings } = await chrome.storage.local.get(['settings']);
  if (!settings) await chrome.storage.local.set({ settings: Object.assign({}, DEFAULT_SETTINGS) });
}

function accountNameFor(acc) { return (acc && (acc.name || acc.account_name || '')) || ''; }
// 登录用的账号名：改名只改显示名（name），登录名（loginName）保持不变
function loginNameFor(acc) {
  if (!acc) return '';
  return String(acc.loginName || '').trim() || accountNameFor(acc);
}
function publicAccount(acc) {
  return {
    name: accountNameFor(acc),
    loginName: loginNameFor(acc),
    steamId64: String(acc.steamId64 || acc.steamId || acc.steamid || '').trim(),
    hasPassword: !!String(acc.password || ''),
    hasSharedSecret: !!String(acc.sharedSecret || '').trim(),
    hasIdentitySecret: !!String(acc.identitySecret || '').trim(),
    hasRefreshToken: !!String(acc.refreshToken || '').trim(),
    avatar: String(acc.avatar || '').trim(),
    personaName: String(acc.personaName || '').trim(),
    profileAt: Number(acc.profileAt || 0)
  };
}
// 设置页用：不回传明文密码/令牌，只回传「有没有」以及可编辑字段
function editableAccount(acc, sessions) {
  return {
    name: accountNameFor(acc),
    loginName: loginNameFor(acc),
    steamId64: String(acc.steamId64 || '').trim(),
    personaName: String(acc.personaName || '').trim(),
    avatar: String(acc.avatar || '').trim(),
    hasPassword: !!String(acc.password || ''),
    hasSharedSecret: !!String(acc.sharedSecret || '').trim(),
    hasIdentitySecret: !!String(acc.identitySecret || '').trim(),
    // 整份 .maFile 底稿只在用户点按钮时按需取，编辑接口只回传有没有
    hasMaFile: !!(acc.maFile && typeof acc.maFile === 'object'),
    hasRevocationCode: !!String((acc.maFile && acc.maFile.revocation_code) || '').trim()
  };
}

// ---------- 设备指纹（每个浏览器 profile 一个，所有账户共用）----------
// 需求：同一台设备/同一个浏览器 = 同一个 id（不管切哪个账户）；换设备才换 id。
// 所以这里持久化一个随机 16 字节 id，而不是按账户名派生。
async function getDeviceMachineId() {
  const st = await chrome.storage.local.get(['deviceMachineId']);
  if (st && typeof st.deviceMachineId === 'string' && /^[0-9a-f]{32}$/i.test(st.deviceMachineId)) {
    return st.deviceMachineId.toLowerCase();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  await chrome.storage.local.set({ deviceMachineId: hex });
  return hex;
}

// ---------- 时钟偏移（用响应的 HTTP Date 头算出来，供动态码/确认密钥使用）----------
async function getClockOffset() {
  const { clockOffset } = await chrome.storage.local.get(['clockOffset']);
  if (!clockOffset || typeof clockOffset.offset !== 'number') return 0;
  if (Date.now() - Number(clockOffset.at || 0) > 24 * 3600 * 1000) return 0; // 超过 24 小时不再采信
  return Number(clockOffset.offset);
}
async function saveClockOffset(offset) {
  if (typeof offset !== 'number' || !isFinite(offset) || Math.abs(offset) > 3600) return;
  await chrome.storage.local.set({ clockOffset: { offset, at: Date.now() } });
}

// ---------- 资料（头像 / 显示名）----------
async function fetchProfile(steamId64, opts) {
  if (!steamId64) return { avatar: '', personaName: '' };
  // noCache：改名后同一个 URL 会被浏览器 HTTP 缓存顶回旧 XML，强制刷新时带时间戳并声明不使用缓存
  const noCache = !!(opts && opts.noCache);
  try {
    const url = 'https://steamcommunity.com/profiles/' + steamId64 + '/?xml=1' + (noCache ? '&cb=' + Date.now() : '');
    const r = await fetch(url, noCache ? { cache: 'no-store' } : undefined);
    if (!r.ok) return { avatar: '', personaName: '', failed: true };
    const xml = await r.text();
    return {
      avatar: self.SteamCrypto ? self.SteamCrypto.avatarUrlFromProfileXml(xml) : '',
      personaName: self.SteamCrypto ? self.SteamCrypto.personaNameFromProfileXml(xml) : ''
    };
  } catch (e) {
    return { avatar: '', personaName: '', failed: true };
  }
}
// 带缓存：成功缓存 6 小时、失败缓存 1 小时；并做上限与过期清理，避免长期累积
// force: 跳过 TTL。切换成功后要拿最新显示名 —— Steam 侧改过名时 6 小时内不会再拉
async function fetchProfileCached(steamId64, opts) {
  if (!steamId64) return { avatar: '', personaName: '' };
  const force = !!(opts && opts.force);
  const st = await chrome.storage.local.get(['profileCache']);
  let cache = (st && st.profileCache) || {};
  const hit = cache[steamId64];
  const ttl = hit && hit.failed ? PROFILE_FAIL_TTL_MS : PROFILE_TTL_MS;
  if (!force && hit && Date.now() - Number(hit.at || 0) < ttl) {
    return { avatar: hit.avatar || '', personaName: hit.personaName || '', cached: true };
  }
  const prof = await fetchProfile(steamId64, { noCache: force });
  cache[steamId64] = { avatar: prof.avatar || '', personaName: prof.personaName || '', at: Date.now(), failed: !!prof.failed };
  // 清理：超过 30 天的丢掉；条数超过 100 时保留最新的 100 条
  const cutoff = Date.now() - PROFILE_CACHE_MAX_AGE_MS;
  for (const k of Object.keys(cache)) {
    if (Number((cache[k] && cache[k].at) || 0) < cutoff) delete cache[k];
  }
  const keys = Object.keys(cache);
  if (keys.length > PROFILE_CACHE_MAX_ENTRIES) {
    keys.sort((a, b) => Number(cache[b].at || 0) - Number(cache[a].at || 0));
    for (const k of keys.slice(PROFILE_CACHE_MAX_ENTRIES)) delete cache[k];
  }
  await chrome.storage.local.set({ profileCache: cache });
  return prof;
}

// 刷新账户资料：Steam 侧改过显示名时，弹窗大字标题要跟着变。
// 拉取失败（离线/限流）时保持原值且不写 profileAt，下次打开弹窗会再试。
async function refreshAccountProfile(name, steamId64) {
  const sid = String(steamId64 || '').trim();
  if (!sid) return false;
  const prof = await fetchProfileCached(sid, { force: true });
  if (!prof || prof.failed) return false;
  const personaName = String(prof.personaName || '');
  const avatar = String(prof.avatar || '');
  if (!personaName && !avatar) return false;
  const { accounts } = await getState();
  const updated = accounts.map((a) => accountNameFor(a) === name
    ? Object.assign({}, a, {
      personaName: personaName || a.personaName || '',
      avatar: avatar || a.avatar || '',
      profileAt: Date.now()
    })
    : a);
  await chrome.storage.local.set({ accounts: updated });
  return true;
}

// 上次提交令牌码用的 30 秒窗口（存在 session 存储里）。
// 传给页面侧，用于避免「同一个窗口的码被重复提交」——那会被 Steam 判为重复使用（error 88）。
async function getLastTotpStep(name) {
  try {
    const key = 'totpStep:' + name;
    return Number((await chrome.storage.session.get([key]))[key] || 0);
  } catch (e) { return 0; }
}

// ---------- 登录态 cookie ----------
// 从登录 cookie 提取 steamID64（steamLoginSecure = "<steamid>||<accessToken>"）
// 登录 cookie 里的 access token（JWT）本身只有约 24 小时寿命，cookie 的 expirationDate 是壳
// （Steam 给一年）。只看 cookie 在不在，就会把「壳还在、芯早死了」的死会话当成已登录。
function steamLoginTokenExp(value) {
  let s = String(value || '');
  try { s = decodeURIComponent(s); } catch (e) { /* 保持原样 */ }
  const idx = s.indexOf('||');
  if (idx < 0) return null;
  try {
    const fn = self.SteamAuth && self.SteamAuth.jwtExp;
    const e = fn ? fn(s.slice(idx + 2)) : null;
    return typeof e === 'number' ? e : null;
  } catch (e) { return null; }
}

// cookie 自身的 expirationDate 只是壳：Steam 给盖章一年，里面的令牌可能 24 小时就死了；
// 反过来，缓存里的 expirationDate 常已经过期，而令牌还没到期。真实有效期只认 JWT 的 exp。
function cookieExpFromValue(c) {
  if (!c || !c.value) return 0;
  if (c.name === 'steamLoginSecure') return Number(steamLoginTokenExp(c.value)) || 0;
  if (c.name === 'steamRefresh_steam') {
    try {
      const fn = self.SteamAuth && self.SteamAuth.jwtExp;
      return Number(fn ? fn(String(c.value)) : 0) || 0;
    } catch (e) { return 0; }
  }
  return 0;
}

async function extractSteamIdFromCookies() {
  const now = nowSec();
  for (const url of ['https://store.steampowered.com/', 'https://steamcommunity.com/']) {
    try {
      const ck = await chrome.cookies.get({ url, name: 'steamLoginSecure' });
      if (!ck) continue;
      let v = ck.value || '';
      try { v = decodeURIComponent(v); } catch (e) { /* keep */ }
      const idx = v.indexOf('||');
      const sid = idx >= 0 ? v.slice(0, idx) : v;
      if (!sid) continue;
      const exp = steamLoginTokenExp(ck.value);
      if (typeof exp === 'number' && exp <= now) continue;   // 令牌过期：服务端不认，不算已登录
      return sid;
    } catch (e) { /* ignore */ }
  }
  return '';
}
// 快照里最新一份 access token 的到期时间（同批登录时各域令牌几乎同时签发，差别在分钟级）
function sessionTokenExpiry(cookies) {
  let max = 0;
  for (const c of cookies || []) {
    if (!c || typeof c === 'string' || c.name !== 'steamLoginSecure') continue;
    const e = steamLoginTokenExp(c.value);
    if (typeof e === 'number' && e > max) max = e;
  }
  return max;
}

// 令牌已过期、且没有续期凭据的账户：弹窗据此提示「点切换重新领取」。
// 有 refresh_token 的不列 —— Steam 会自己续，催用户重登只会让人白输一次密码。
function expiredSessionNames(sessions) {
  const out = [];
  const t = nowSec();
  for (const name of Object.keys(sessions || {})) {
    const s = sessions[name];
    if (!s || s.refreshToken) continue;
    const e = sessionTokenExpiry(s.cookies);
    if (e && e <= t) out.push(name);
  }
  return out;
}

// 登录 cookie 的身份（steamLoginSecure = "<steamid>||<token>"，值是百分号编码）
function authCookieSid(cookie) {
  try {
    const v = decodeURIComponent(String((cookie && cookie.value) || ''));
    const idx = v.indexOf('||');
    return (idx >= 0 ? v.slice(0, idx) : v).trim();
  } catch (e) { return ''; }
}
// 逐域核对登录 cookie 的真实身份：只读 chrome.cookies，不信任何 HTTP 状态码。
// 2026-11-19 的事故正是「HTTP 200 但 cookie 没落地」被当成成功（settoken 返 200 + HTML / 302 到登录页）：
// Set-Cookie 属 fetch 禁止读取的响应头，唯一可靠的判据就是事后回读。
// 域覆盖：SLS 的域能否覆盖某个子域（.steampowered.com 覆盖 store/help/checkout/login/api）
function domainCoversCookie(outerDomain, innerDomain) {
  const d = String(outerDomain || '').replace(/^\./, '').toLowerCase();
  const h = String(innerDomain || '').replace(/^\./, '').toLowerCase();
  return !!d && !!h && (h === d || h.endsWith('.' + d));
}

const AUTH_AUDIT_HOSTS = [
  'https://store.steampowered.com/', 'https://help.steampowered.com/', 'https://checkout.steampowered.com/',
  'https://steamcommunity.com/', 'https://steam.tv/'
];
// 五个登录域都是硬要求：任一域缺席或身份不符都说明登录态不完整，
// 只要求 store+community 会让缺 help/checkout 的残缺缓存被当成完整会话，客服页停在旧账户。
const AUTH_HARD_HOSTS = AUTH_AUDIT_HOSTS.map(function (u) { return u.replace(/^https:\/\//, '').replace(/\/$/, ''); });
async function auditAuthCookies(targetSid) {
  const target = String(targetSid || '').trim();
  const out = { ok: [], bad: [], missing: [], hardBad: [], hardOk: false };
  // 五个域并发回读：串行时这 5 次 IPC 是纯等待，切换处处都在这个热路径上
  const got = await Promise.all(AUTH_AUDIT_HOSTS.map((url) =>
    chrome.cookies.get({ url, name: 'steamLoginSecure' }).catch(() => null)));
  AUTH_AUDIT_HOSTS.forEach((url, i) => {
    const host = url.replace(/^https:\/\//, '').replace(/\/$/, '');
    const ck = got[i];
    if (!ck) { out.missing.push(host); return; }
    const sid = authCookieSid(ck);
    if (!target || sid === target) { out.ok.push(host); return; }
    out.bad.push({ host, sid: sid });
  });
  out.hardBad = AUTH_HARD_HOSTS.filter((h) => out.missing.indexOf(h) >= 0 || out.bad.some((b) => b.host === h));
  out.hardOk = out.hardBad.length === 0;
  return out;
}
// 用「刚抓到的 cookie 清单」核对身份：抓取本身就来自 jar，域覆盖与身份判定规则和 auditAuthCookies 一致，
// 但不需要再发 5 次 cookies.get。只有核对不通过时，才回到 auditAuthCookies 拿精确的逐域结论。
function auditFromCaptured(list, targetSid) {
  const target = String(targetSid || '').trim();
  const out = { ok: [], bad: [], missing: [], hardBad: [], hardOk: false };
  const sls = (list || []).filter(function (c) { return c && c.name === 'steamLoginSecure'; });
  for (const url of AUTH_AUDIT_HOSTS) {
    const host = url.replace(/^https:\/\//, '').replace(/\/$/, '');
    const hit = sls.filter(function (c) { return domainCoversCookie(c.domain, host); })[0];
    if (!hit) { out.missing.push(host); continue; }
    const sid = authCookieSid(hit);
    if (!target || sid === target) { out.ok.push(host); continue; }
    out.bad.push({ host: host, sid: sid });
  }
  out.hardBad = AUTH_HARD_HOSTS.filter(function (h) {
    return out.missing.indexOf(h) >= 0 || out.bad.some(function (b) { return b.host === h; });
  });
  out.hardOk = out.hardBad.length === 0;
  return out;
}

function auditSummary(audit) {
  const a = audit || {};
  const parts = [];
  if (a.ok && a.ok.length) parts.push(tr('auditOk', a.ok.join(',')));
  if (a.missing && a.missing.length) parts.push(tr('auditMissing', a.missing.join(',')));
  if (a.bad && a.bad.length) parts.push(tr('auditBad', a.bad.map((b) => tr('auditBadItem', b.host, b.sid || tr('identityEmpty'))).join(',')));
  return parts.join(semiSep()) || tr('auditNone');
}
function auditNoteworthy(audit) {
  const a = audit || {};
  return (a.bad && a.bad.length > 0) || (a.missing && a.missing.length > 0);
}

// ——— 在 steamcommunity 页面上下文里换取网页 cookie ———
// 实现见 page-mint.js：常驻内容脚本与 executeScript 回退共用同一份代码。

// 换 cookie 的请求必须来自 Steam 域：有已打开的 Steam 页面就借它，没有就开一个商店页面。
// 这个页面不关：下次切换直接复用，也免得每次切换都重开一个。

// 借用你已经打开的任意 Steam 页面，省掉新开页面。用哪个来源很重要：Steam 网页登录本身
// 就发生在 steamcommunity，所以社区优先；退而求其次用商店，再退到帮助/结账/steam.tv。
// 真机日志会把实际用的来源打出来，判定码异常时先看这一项。
async function findSteamPageTab() {
  const PREFERRED = [
    'https://steamcommunity.com/*',
    'https://store.steampowered.com/*',
    'https://help.steampowered.com/*',
    'https://checkout.steampowered.com/*',
    'https://steam.tv/*',
    'https://login.steampowered.com/*'
  ];
  // 六个模式并发查（原先逐个 await：5~6 次 IPC 往返全串在一起，切换一开始就要付）。
  // 命中顺序仍按 PREFERRED 从前往后取第一个。
  const lists = await Promise.all(PREFERRED.map(function (pattern) {
    return chrome.tabs.query({ url: [pattern] }).catch(function () { return []; });
  }));
  let loading = null;   // 还在加载的 Steam 页面：注入只要文档建立即可，不必等整页加载完
  for (const tabs of lists) {
    // Chrome 的错误页（chrome-error://）看着像 Steam 页面，但注入脚本必然失败，直接跳过
    const list = (tabs || []).filter(function (t) { return typeof t.id === 'number' && !/^chrome-error:/.test(String(t.url || '')); });
    const hit = list.filter(function (t) { return t.status === 'complete'; })[0];
    if (hit) return hit.id;
    if (!loading && list.length) loading = list[0].id;
  }
  return loading;
}

// 换 cookie 的请求必须来自 Steam 域：有已打开的 Steam 页面就借它，没有就开一个商店页面。
// 这个页面不关：下次切换直接复用，也免得每次切换都重开一个。
async function pageMintWebCookies(sessionId, refreshToken, steamid) {
  if (!chrome.tabs || !chrome.scripting) return { ok: false, msg: tr('pgMissingApis') };
  const warm = await takeWarmMintTab();
  let tabId = typeof warm === 'number' ? warm : await findSteamPageTab();
  // 借来的页面（含预热好的）应当是已经加载过的：注入等 800ms 还进不去就换页。
  // 自己新开的页面要给它 3 秒加载时间。
  const borrowed = typeof tabId === 'number';
  if (typeof tabId === 'number') {
    try {
      const t = await chrome.tabs.get(tabId);
      await warn('页面上下文：' + (typeof warm === 'number' ? '使用预热好的 ' : '借用已打开的 ') + String((t && t.url) || '').replace(/^(https:\/\/[^/]+).*/, '$1') + ' 标签页换取登录 cookie');
    } catch (e) { /* 记不到来源不影响换取 */ }
  } else {
    let t = null;
    try {
      t = await chrome.tabs.create({ url: 'https://store.steampowered.com/', active: false });
    } catch (e) {
      return { ok: false, msg: tr('pgCannotOpenStore', (e && e.message) || e) };
    }
    tabId = (t && t.id) || null;
    if (typeof tabId !== 'number') return { ok: false, msg: tr('pgCannotOpenStorePlain') };
    await warn('页面上下文：打开 store.steampowered.com 页面承载换取（该页面保留不关）');
  }
  // 注入不等整页加载完成：页面文档一建立就能执行，商店页完整加载约 3 秒，而注入通常 200ms 内即可。
  // 换取的 5 个请求由页面自己发出，与页面后续加载无关。
  const tMint0 = Date.now();
  // 单次注入调用的硬上限：页面主线程卡住时 executeScript 的 Promise 可以长时间不落地
  // （2026-12-12 00:18 真机：一次调用 29 秒才返回，结果还是空的，10 秒切换预算被它吃光）。
  // 页面级上限只约束两次等待之间，约束不了单次调用本身，所以这里再包一层。
  // 上限取「本次切换的剩余预算」而不是固定的几秒：页面里跑满 5 个域的换取实测要 6.6 秒，
  // 短上限会把本来能成功的换取切断；只有超出预算的那部分才是纯损失。
  const INJECT_IDLE_CAP_MS = 15000;
  const withCallCap = async (p, ms) => {
    let timer = null;
    const cap = new Promise(function (resolve) {
      timer = setTimeout(function () { resolve({ timedOut: true }); }, Math.max(1, ms));
    });
    const settled = Promise.resolve(p).then(
      function (v) { return { value: v }; },
      function (e) { return { failed: e }; }
    );
    try { return await Promise.race([settled, cap]); } finally { if (timer) clearTimeout(timer); }
  };
  const pageArgs = { refreshToken: refreshToken, sessionId: sessionId, steamid: steamid, deadline: switchDeadline || 0 };
  const inject = async (id, capMs) => {
    const tries = [];
    const tChan = Date.now();
    // 常驻脚本通道：页面文档启动时已加载，直接消息调用换取，不再每次重新注入脚本。
    // 接收端不在（扩展重载前打开的页面、文档还在切换）时立刻回退 executeScript，不空等。
    if (chrome.tabs && typeof chrome.tabs.sendMessage === 'function') {
      const callCap = switchDeadline
        ? Math.max(200, Math.min(INJECT_IDLE_CAP_MS, switchDeadline - Date.now()))
        : INJECT_IDLE_CAP_MS;
      const step = await withCallCap(
        Promise.resolve().then(function () { return chrome.tabs.sendMessage(id, { type: 'PAGE_MINT', args: pageArgs }); }),
        callCap
      );
      const msg = step ? step.value : null;
      if (msg && msg.ok && msg.out) {
        tries.push({ ms: Date.now() - tChan, ok: true, channel: true });
        return { out: msg.out, lastErr: '', tries: tries };
      }
      if (step && step.timedOut) {
        tries.push({ ms: Date.now() - tChan, ok: false, channel: true });
        return { out: null, lastErr: tr('pgChanTimeout', callCap), tries: tries };
      }
      // 其余情况（没有接收端、常驻脚本未就绪或报错）：走下面的 executeScript 注入。
    }
    let got = null;
    let err = '';
    const t0 = Date.now();
    // 单张页面的等待上限：借来的/预热的页面本来就该是加载好的，等 800ms 还注入不进去就换页；
    // 自己新开的页面要给加载留时间（3 秒）。两者都不超过本次切换的剩余预算。
    const pageCap = Math.min(Number(capMs) || 3000, budgetLeft(600));
    while (Date.now() - t0 < pageCap) {
      const tA = Date.now();
      const callCap = switchDeadline
        ? Math.max(200, Math.min(INJECT_IDLE_CAP_MS, switchDeadline - Date.now()))
        : INJECT_IDLE_CAP_MS;
      const step = await withCallCap(chrome.scripting.executeScript({
        target: { tabId: id },
        world: 'MAIN',
        func: pageMint,
        args: [pageArgs]
      }), callCap);
      if (step && step.timedOut) {
        err = tr('pgInjectTimeout', callCap);
        tries.push({ ms: Date.now() - tA, ok: false });
        break;
      }
      if (step && step.failed) {
        err = (step.failed && step.failed.message) || String(step.failed);
        tries.push({ ms: Date.now() - tA, ok: false });
        // 坏页（错误页 / 标签已关）不会因为再等几秒就变好：立刻放弃，交给下面的换页逻辑。
        // 「Cannot access contents」不算坏页：页面还在换文档时也会这么报，继续重试（总时长由 pageCap 兜住）。
        if (/error page|chrome-error|No tab with id|No such frame|No frame with id/i.test(String(err))) break;
        await sleep(120);   // 文档还没建立：等一下再注入
        continue;
      }
      const res = step ? step.value : null;
      got = (res && res[0] && res[0].result) || null;
      if (got) {
        tries.push({ ms: Date.now() - tA, ok: true });
        break;
      }
      // 注入投递成功、页面却没有回结果：多半是页面正在换文档或主线程卡住。
      // 旧代码在这里当作「跑完了但没有结果」直接收场，于是白等之后只剩一句「没有返回结果」。
      err = tr('pgInjectNoReply');
      tries.push({ ms: Date.now() - tA, ok: false });
      if (Date.now() - t0 + 200 >= pageCap) break;
      await sleep(120);
    }
    return { out: got, lastErr: err, tries: tries };
  };
  let res1 = await inject(tabId, typeof warm === 'number' || borrowed ? 800 : 3000);
  let out = res1.out;
  let lastErr = res1.lastErr;
  let tries = res1.tries || [];
  // 借来的页面可能根本没法承载换取：错误页、注入挂住、投递后没有回结果都算。
  // 这不是登录问题，也不是用户的问题：换一张自己开的 store 页面再试一次。
  // 剩余预算不够一次换取时不再开新页面 —— 开了也只能被预算截断，白占一个标签。
  const budgetAllowsNewCarrier = function () {
    return !switchDeadline || (switchDeadline - Date.now()) > 2500;
  };
  if (!out && borrowed && budgetAllowsNewCarrier()) {
    try {
      const t2 = await chrome.tabs.create({ url: 'https://store.steampowered.com/', active: false });
      const id2 = (t2 && t2.id) || null;
      if (typeof id2 === 'number') {
        await warn('页面上下文：借用的页面没有完成换取（' + (lastErr || '没有返回结果') + '），改为新开一张 store 页面');
        const res2 = await inject(id2, 3000);
        out = res2.out;
        lastErr = res2.lastErr;
        tries = tries.concat(res2.tries || []);
        tabId = id2;
      }
    } catch (e) { /* 换页也失败就沿用原来的错误 */ }
  }
  if (!out) return { ok: false, msg: tr('pgExecFailed', lastErr || tr('noResult')) };
  const readyMs = Date.now() - tMint0;
  const pageMs = Number((out && out.pageMs) || 0);
  // 投递等待 = 就绪总时长 - 页面内耗时：注入投递或常驻通道消息挂住时会全落在这一项。
  const waitMs = Math.max(0, readyMs - pageMs);
  const tryText = tries.map(function (t) { return t.ms + 'ms' + (t.ok ? '' : '✗'); }).join(' / ');
  const pend = Array.isArray(out.pending) ? out.pending : [];
  const shortHost = function (u) { return String(u || '').replace(/^https:\/\/([^/]+).*/, '$1'); };
  const channelOnly = tries.length > 0 && tries.every(function (t) { return t && t.channel; });
  await warn('页面上下文：就绪 ' + readyMs + 'ms，换取结束，共 ' + (out.count || 0) + ' 个域（' + (channelOnly ? '通道等待 ' : '注入等待 ') + waitMs + 'ms + 页面内 ' + pageMs + 'ms，其中 finalizelogin ' + Number(out.finalMs || 0) + 'ms，' + (channelOnly ? '常驻通道 ' : '注入 ') + tries.length + ' 次：' + tryText + '）' +
    (pend.length ? '；未落地 ' + pend.length + ' 个域仍在途：' + pend.map(shortHost).join(' / ') : ''));
  const slow = (Array.isArray(out.transfers) ? out.transfers : []).filter(function (t) { return Number(t && t.ms) >= 500; });
  if (slow.length) {
    await warn('页面上下文：慢请求 ' + slow.map(function (t) { return String((t && t.url) || '').replace(/^https:\/\/([^/]+).*/, '$1') + ' ' + t.ms + 'ms'; }).join('，'));
  }
  return out;
}

// 后台快路（扩展自己的 fetch）在某些环境里恒定失败：Steam 按请求来源拒收，settoken 回 result=8。
// 记下最近一次失败，30 分钟内直接走页面上下文，省掉每次 1~4 秒的白等；到期再试一次，不永久放弃。
const BACKEND_MINT_KEY = 'backendMint';
const BACKEND_MINT_SKIP_MS = 30 * 60 * 1000;
async function backendMintShouldTry() {
  try {
    if (!chrome.storage || !chrome.storage.session) return true;
    const rec = (await chrome.storage.session.get([BACKEND_MINT_KEY]))[BACKEND_MINT_KEY];
    if (!rec || !rec.failAt) return true;
    return Date.now() - Number(rec.failAt) >= BACKEND_MINT_SKIP_MS;
  } catch (e) { return true; }
}
async function backendMintRecord(ok) {
  try {
    if (!chrome.storage || !chrome.storage.session) return;
    if (ok) { await chrome.storage.session.remove(BACKEND_MINT_KEY); return; }
    await chrome.storage.session.set({ [BACKEND_MINT_KEY]: { failAt: Date.now() } });
  } catch (e) { /* 记账失败不影响换取 */ }
}

// 预热：一旦确定要走网络登录，先把承载换取的那个 Steam 页面弄出来，让页面加载与登录请求并行。
// 只负责把页面弄出来，不等加载完 —— 注入由 pageMintWebCookies 的重试循环等文档建立。
let warmTabId = null;
let warmPromise = null;
let warmLookup = null;
// 找承载页本身是 1~6 次 tabs.query。每次切换开始时查一次（只认已经开着的页面），
// 预热与换取都复用这一次结果，不在清空 cookie 之后重查。切换开始处清空。
function warmLookupOnce() {
  if (warmLookup) return warmLookup;
  warmLookup = findSteamPageTab().catch(function () { return null; }).then(function (id) {
    return typeof id === 'number' ? id : null;
  });
  return warmLookup;
}
async function warmMintPage() {
  if (typeof warmTabId === 'number') return warmTabId;
  const exist = await warmLookupOnce();
  if (typeof exist === 'number') { warmTabId = exist; return exist; }
  try {
    const t = await chrome.tabs.create({ url: 'https://store.steampowered.com/', active: false });
    if (t && typeof t.id === 'number') {
      warmTabId = t.id;
      await warn('页面上下文：预热 store.steampowered.com 页面（与登录请求并行加载）');
    }
    return warmTabId;
  } catch (e) { return null; }
}
// 只登记「已经开着的 Steam 页面」，绝不新开 —— 用户只是打开弹窗看一眼时，
// 不该因此多出一张标签页。
async function warmMintExisting() {
  if (typeof warmTabId === 'number') return warmTabId;
  try {
    const id = await warmLookupOnce();
    if (typeof id === 'number') warmTabId = id;
  } catch (e) { /* ignore */ }
  return warmTabId;
}
function warmMintPageSoon() {
  if (!chrome.tabs) return;
  if (warmPromise) return;
  warmPromise = warmMintPage().catch(function () { return null; });
}
// 每次切换都先登记承载页：续期与完整登录都要用它，等到换取那一步再找就落在清空之后。
function warmMintExistingSoon() {
  if (!chrome.tabs) return;
  warmMintExisting().catch(function () { return null; });
}
async function takeWarmMintTab() {
  if (warmPromise) { try { await warmPromise; } catch (e) { /* ignore */ } }
  const id = warmTabId;
  warmTabId = null;
  warmPromise = null;
  if (typeof id !== 'number') return null;
  try { await chrome.tabs.get(id); return id; } catch (e) { return null; }   // 用户把页面关了
}

// auth.js 的 finishWithTokens 会优先调用这个实现（存在即用，不再走扩展 fetch 的 transfer）。
if (self.SteamAuth) {
  self.SteamAuth.pageMintWebCookies = pageMintWebCookies;
  self.SteamAuth.shouldTryBackendMint = backendMintShouldTry;
  self.SteamAuth.onBackendMintResult = backendMintRecord;
}


// 社区域是否也登录着目标账户（防止只写了一半的会话被当成"已在该账户"而跳过写入）
async function communityHasLogin(sid) {
  try {
    const ck = await chrome.cookies.get({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure' });
    if (!ck) return false;
    let v = ck.value || '';
    try { v = decodeURIComponent(v); } catch (e) { /* keep */ }
    const idx = v.indexOf('||');
    const got = idx >= 0 ? v.slice(0, idx) : v;
    return !!got && (!sid || got === sid);
  } catch (e) { return false; }
}

// 清理所有登录态 cookie（切换前调用，避免旧账户 cookie 与新账户并存）
// 说明：Chrome 的 cookies.remove({url,name}) 会用 CookieDeletionFilter(url,name) 删除「该 URL 能收到的
// 全部同名 cookie」（域 cookie + host-only 都删），而 cookies.getAll({domain}) 只返回扩展有域权限的 cookie
// （我们的 host_permissions 只覆盖具体子域，拿不到 .steampowered.com 这类父域 cookie），
// 所以这里以「按 URL 显式删除」为主，getAll 仅做兜底清扫。
const CLEAR_URLS = [
  'https://store.steampowered.com/', 'https://steamcommunity.com/',
  'https://login.steampowered.com/', 'https://checkout.steampowered.com/',
  'https://help.steampowered.com/', 'https://steam.tv/'
];
// 列出 jar 里现存的登录 cookie（三种过滤域并发，按 name|domain|path 去重）。
// 旧实现用 6 个 url × 3 个名字逐个 cookies.get 快照、逐个 remove 清空：其中绝大多数本来就不存在，
// 每次切换白付十几个 IPC，而缓存重放整条路径只有 200ms 左右，这些空转占比不小。
async function listAuthCookies() {
  // 三个根域过滤并发整读；只有整读结果里根本没有覆盖客服域的登录 cookie 时，
  // 才逐名补抓客服域（真实 Chrome 的域过滤可能漏掉子域）。
  const lists = await Promise.all(COOKIE_FILTERS.map(function (f) {
    return chrome.cookies.getAll(f).catch(function () { return []; });
  }));
  const out = [];
  const seen = {};
  const add = function (c) {
    if (!c || COOKIE_NAMES.indexOf(c.name) < 0) return;
    const key = c.name + '|' + c.domain + '|' + (c.path || '/');
    if (seen[key]) return;
    seen[key] = true;
    out.push(c);
  };
  for (const list of lists) for (const c of list || []) add(c);
  const hasHelpLogin = out.some(function (c) {
    return c.name === 'steamLoginSecure' && domainCoversCookie(c.domain, 'help.steampowered.com');
  });
  if (!hasHelpLogin) {
    const helpCookies = await Promise.all(COOKIE_NAMES.map(function (name) {
      return chrome.cookies.get({ url: 'https://help.steampowered.com/zh-cn/', name: name }).catch(function () { return null; });
    }));
    for (const c of helpCookies) if (c) add(c);
  }
  return out;
}

// 清空登录 cookie。传入 preListed（已列过的清单）就不再重复列一遍。
async function clearAuthCookies(preListed) {
  const existing = Array.isArray(preListed) ? preListed : await listAuthCookies();
  // 删除 URL 必须落在能覆盖该 cookie 的宿主上：help/checkout 的 cookie 拿 store 的 URL 是删不掉的
  // （Chrome 只删 url 作用域内的 cookie）。writeUrlForCookie 就是按这条规则做的映射。
  const existingList = (existing || []).filter(Boolean);
  const removeFor = function (c) {
    const url = writeUrlForCookie(c.domain, c.path);
    if (!url) return Promise.resolve();
    return chrome.cookies.remove({ url: url, name: c.name }).catch(function () {});
  };
  await Promise.all(existingList.map(removeFor));
  // 同名 cookie 可能是「域 cookie + host-only」两份（切换写 .steampowered.com，Steam 完整登录写 host-only），
  // 一次 remove 只删掉其中一个 → 再检查一遍，有残留就补删（最多 2 轮）。
  // 探测只发往「真的删过东西的宿主」+ 两个硬要求域：jar 里通常只有 store/community 两份，
  // 对 6 个 URL 恒定探测是四次空转；jar 本来就干净时更不该发。
  if (!existingList.length) return;
  const probeUrls = [];
  const pushProbe = function (url) { if (url && probeUrls.indexOf(url) < 0) probeUrls.push(url); };
  for (const c of existingList) pushProbe(writeUrlForCookie(c.domain, c.path));
  pushProbe('https://store.steampowered.com/');
  pushProbe('https://steamcommunity.com/');
  for (let pass = 0; pass < 2; pass++) {
    const probes = await Promise.all(probeUrls.map((url) =>
      chrome.cookies.get({ url, name: 'steamLoginSecure' }).catch(() => null)));
    if (!probes.filter(Boolean).length) break;
    await Promise.all(probeUrls.map((url) => chrome.cookies.remove({ url, name: 'steamLoginSecure' }).catch(() => {})));
  }
}

// 退出登录：只清本地登录态，不请求 Steam 的 /logout —— 那一请求会让服务端当场作废会话，
// 缓存里的登录 cookie 随之失效，回切只能重新走密码登录（还会再登记一条已授权设备）。
const LOCAL_LOGOUT_KEY = 'localLogoutAt';
const LOCAL_LOGOUT_GUARD_MS = 10 * 1000;
const LOGOUT_GUARD_LOG_MS = 5 * 60 * 1000;
const logoutGuardSeen = new Map();

// 每个标签页最近的 Steam 页面地址：注销导航经 DNR 重定向到 logout.html 后 document.referrer 为空，
// 退出页无法知道用户原来在哪一页；守卫脚本把地址报上来，按标签页记在会话存储里。
const STEAM_TAB_PAGE_KEY = 'steamTabPage';
function steamBackUrl(raw) {
  let u = null;
  try { u = new URL(String(raw || '')); } catch (e) { return ''; }
  if (u.protocol !== 'https:') return '';
  if (!/(^|\.)(steampowered\.com|steamcommunity\.com|steam\.tv)$/i.test(u.hostname)) return '';
  const p = String(u.pathname || '');
  if (/\/logout(\/|\?|$)/i.test(p) || /\/actions\/logout/i.test(p)) return '';
  return u.href;
}
async function rememberSteamTabPage(tabId, rawUrl) {
  if (tabId === null || tabId === undefined) return;
  const url = steamBackUrl(rawUrl);
  if (!url) return;
  try {
    const key = String(tabId);
    const st = await chrome.storage.session.get([STEAM_TAB_PAGE_KEY]);
    const map = Object.assign({}, (st && st[STEAM_TAB_PAGE_KEY]) || {});
    map[key] = { url: url, at: Date.now() };
    const keys = Object.keys(map);
    if (keys.length > 200) {
      keys.sort(function (a, b) { return Number((map[a] && map[a].at) || 0) - Number((map[b] && map[b].at) || 0); });
      for (let i = 0; i < keys.length - 200; i++) delete map[keys[i]];
    }
    await chrome.storage.session.set({ [STEAM_TAB_PAGE_KEY]: map });
  } catch (e) { /* ignore */ }
}
async function lastSteamTabPage(tabId) {
  if (tabId === null || tabId === undefined) return '';
  try {
    const st = await chrome.storage.session.get([STEAM_TAB_PAGE_KEY]);
    const rec = st && st[STEAM_TAB_PAGE_KEY] && st[STEAM_TAB_PAGE_KEY][String(tabId)];
    return steamBackUrl(rec && rec.url);
  } catch (e) { return ''; }
}

// 点击守卫挡不住所有注销路径（表单、脚本发起的导航），所以再按导航兜一层：
// 把 Steam 的注销页在主框架层重定向到扩展页，由扩展页只做本地退出。
const LOGOUT_RULE_IDS = [9101, 9102, 9103];
const LOGOUT_RULES = [
  { id: 9101, regexFilter: '^https://([^/]+\\.)*steampowered\\.com/(.*/)?[Ll]ogout(/|\\?|$)' },
  { id: 9102, regexFilter: '^https://([^/]+\\.)*steamcommunity\\.com/(.*/)?[Ll]ogout(/|\\?|$)' },
  { id: 9103, regexFilter: '^https://([^/]+\\.)*steam\\.tv/(.*/)?[Ll]ogout(/|\\?|$)' }
];
async function syncLogoutRules(settingsArg) {
  const dnr = chrome.declarativeNetRequest;
  if (!dnr || typeof dnr.updateDynamicRules !== 'function') return;
  let keep = true;
  try {
    const s = settingsArg || (await getState()).settings;
    keep = !s || s.keepSessionOnLogout !== false;
  } catch (e) { keep = true; }
  const addRules = keep ? LOGOUT_RULES.map((r) => ({
    id: r.id,
    priority: 1,
    action: { type: 'redirect', redirect: { extensionPath: '/logout.html' } },
    condition: { regexFilter: r.regexFilter, resourceTypes: ['main_frame', 'sub_frame'] }
  })) : [];
  try {
    const old = await dnr.getDynamicRules();
    const removeRuleIds = (old || []).map((r) => r.id).filter((id) => LOGOUT_RULE_IDS.indexOf(id) >= 0);
    await dnr.updateDynamicRules({ removeRuleIds: removeRuleIds, addRules: addRules });
  } catch (e) {
    await warn('退出拦截规则更新失败：' + ((e && e.message) || String(e)));
  }
}

// 扩展自己清 cookie 时，onAuthCookiesChanged 同样会看到「身份 → 未登录」；
// 这段时间内不当成用户手动退出，否则刚缓存的会话会被立刻判死。
async function localLogoutRecent() {
  try {
    const at = Number((await chrome.storage.session.get([LOCAL_LOGOUT_KEY]))[LOCAL_LOGOUT_KEY] || 0);
    return !!at && Date.now() - at < LOCAL_LOGOUT_GUARD_MS;
  } catch (e) { return false; }
}

async function localLogout() {
  // 退出登录要清 jar 并改 activeAccount：与切换共用同一把锁。
  // 以前不取锁，切换进行中退出会被它在途的写入把 sessions[name]/activeAccount 又写回去，storage 与 jar 脱节。
  return await withCookieLock(async () => {
    const listed = await listAuthCookies();
    await clearAuthCookies(listed);
    try { await chrome.storage.session.set({ [LOCAL_LOGOUT_KEY]: Date.now() }); } catch (e) { /* ignore */ }
    await chrome.storage.local.set({ activeAccount: '' });
    await warn('本地退出：只清本地登录态，服务端会话保留（回切不必密码登录）');
    await refreshSteamTabs(true);
    return { cleared: (listed || []).length };
  });
}

// 快照当前登录态 cookie，供校验失败时回滚
// 注意：每个 url+name 只可能取回一个 cookie（Chrome 的 cookies.get 语义），
// 正常情况下清理后每个 key 也只有一份，够用于回滚。
// 快照 = jar 里现存的登录 cookie 全量清单。原来按 6 个 url × 3 个名字逐个 get（18 次 IPC），
// 而 Chrome 的 cookies.get 每个 url+name 只回一份，同名域 cookie 与 host-only 两份时会漏掉一份；
// 改成一次列出全部，既快又完整。
async function snapshotAuthCookies(list) {
  return Array.isArray(list) ? list.slice() : await listAuthCookies();
}
// ---------- cookie 写入地址映射（1.0.2 修复） ----------
// Chrome 有两条硬规则（真机探针实测，mock 里也照此模拟）：
//   1) chrome.cookies.set 的 url 必须落在扩展的 host_permissions 内，否则抛
//      「No host permissions for cookies at url: ...」；
//   2) cookie 的 domain 必须能匹配 url 的域，否则抛「Failed to parse or set cookie named ...」。
// 我们的 host_permissions 只覆盖具体子域（store/help/checkout/login/api/community），
// 所以**绝不能拿 cookie 自己的 domain 去拼 url**：domain 是 `.steampowered.com` 时会拼出
// https://steampowered.com/ → 被规则 1 直接拒绝。历史上 applyCookies 就是这么写的，
// 于是「切换先把父域 cookie 删掉、又写不回来」，异常还被 catch 吞掉，完全无感。
// 正确做法：域本身有权限就用它；没有就退到同父域下**有权限的子域**当写入地址，
// domain 仍旧原样传给 chrome.cookies.set（于是 cookie 的实际作用域不变）。
const COOKIE_URL_HOSTS = [
  'store.steampowered.com', 'help.steampowered.com', 'checkout.steampowered.com',
  'login.steampowered.com', 'api.steampowered.com', 'steamcommunity.com',
  // manifest 里一直有 https://steam.tv/*，但这里漏了它 → 抓得到、写不回，
  // 回滚和启动恢复会把用户的 steam.tv 登录态静默清掉，日志还写着「域名不在 host 权限内」（错误原因）。
  'steam.tv'
];
function writeUrlForCookie(domain, cookiePath) {
  const host = String(domain || '').replace(/^\./, '').toLowerCase();
  const path = cookiePath || '/';
  if (!host) return '';
  if (COOKIE_URL_HOSTS.indexOf(host) >= 0) return 'https://' + host + path;
  if (/(^|\.)steamcommunity\.com$/.test(host)) return 'https://steamcommunity.com' + path;
  if (/(^|\.)steampowered\.com$/.test(host)) return 'https://store.steampowered.com' + path;
  if (/(^|\.)steam\.tv$/.test(host)) return 'https://steam.tv' + path;
  return '';   // 不认识的域：调用方跳过并记日志，绝不抛异常中断切换
}

// ---------- 诊断日志 ----------
// 这里原本散布着 18 个 `catch (e) { /* ignore */ }`：出问题时一行线索都没有。
// 「登录 cookie 没写进去」属于会静默改变登录态的事故，必须留痕；SW 会被回收，
// 所以不只 console.warn，还要落到 chrome.storage.local（有上限，不会无限增长）。
// 一次切换就会写十几条；50 条只够装两三次切换，出问题时最需要的早期记录已经被挤掉
const DIAG_MAX = 200;
let diagChain = Promise.resolve();
// 落盘前的脱敏：调用方会把底层 e.message、cookie 清单、JSON 拼进日志，
// 这里统一做一次「凭据形态」过滤，保证任何 cookie 值 / 令牌都不会进 storage.local。
// 只在写入侧做，是因为将来新增的调用点没法保证自己只传非凭据文本。
function redactSecrets(s) {
  return String(s)
    // 只吃「像凭据的值」：长度 ≥8 且不是取证用的枚举词（unknown/有/无/一致…），
    // 否则会把日志里的取证字段（页面里sessionid=unknown｜jar里sessionid=有(...)）一起吃掉。
    // 值里必须排除日志分隔符与括号，否则 "sessionid=no｜jar里sessionid=有(..." 会被当成一整个值吃掉。
    .replace(/(steamLoginSecure|sessionid|steamRefresh_steam|shared_secret|identity_secret|refresh_token|access_token)=((?!(?:unknown|none|no|yes|same|different|空|有|无|可见|不可见|一致|不一致))[^;,\s"'｜{()\[\]]{8,})/gi, '$1=<已隐去>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '<JWT 已隐去>')
    .replace(/\b\d{17}\|\|[A-Za-z0-9%._-]{8,}/g, '<登录令牌已隐去>');
}
function warn(msg) {
  const safeMsg = redactSecrets(msg);
  try { console.warn('[steam-switcher] ' + safeMsg); } catch (e) { /* ignore */ }
  diagChain = diagChain.then(async () => {
    try {
      const st = await chrome.storage.local.get(['diagLog']);
      const log = (st && st.diagLog) || [];
      log.push({ at: Date.now(), msg: safeMsg.slice(0, 400) });
      while (log.length > DIAG_MAX) log.shift();
      await chrome.storage.local.set({ diagLog: log });
    } catch (e) { /* 记日志本身失败不能再抛 */ }
  }).catch(() => {});
  return diagChain;
}

// 登录收尾时 Steam 会给每个域各回一条 transfer（各 POST 一次 /login/settoken）。
// 某个域失败不影响整体成功（只要还有一个域成功），但**那个域会停在旧账户上**。
// 这条信息以前一路被丢：finalizeLogin 返回的 failed 数组在 auth.js 就被扔了，后台也没人消费，
// 于是「某个域静默停在旧账户」毫无痕迹 —— 2026-09 的 steam.tv 被 CORS 拦掉就是这样，
// 除了浏览器 console 里一条红字，设置页的诊断日志什么都看不到。
async function warnPartialTransfers(where, resp) {
  const failed = (resp && resp.failedTransfers) || [];
  const pending = (resp && resp.pendingTransfers) || [];
  if (!failed.length && !pending.length) return;
  if (pending.length) {
    await warn(where + '：' + pending.length + ' 个域未落地（' + pending.join('；') + '）');
  }
  if (!failed.length) return;
  const total = Number(resp && resp.transferTotal) || failed.length;
  // 每条 failed 里带着 url 与 HTTP 层原因（auth.js 的 err）。这里只报事实，不猜成因：
  // 旧文案把失败一律说成「不在 host_permissions / 被 CORS 拦掉」，而 steamcommunity.com 本来就在权限里，
  // 猜错方向会把排查引到错误的地方。
  await warn(where + '：登录收尾有 ' + failed.length + ' 个域没写成功（共 ' + total + ' 个），' +
    '这些域会停在旧账户上 → ' + failed.join('；'));
}

// 续期失败按原因分开记：
//   'token'   Steam 明确拒绝了这个凭据 → 才值得计数并在连续 2 次后停用；
//   'landing' 请求成功但 cookie 没落地 → 多是 Steam 侧/网络，token 很可能还有效，绝不能销毁；
//   'transient' 取消/超时/网络异常 → 用户或网络的问题，连试也不该算账。
// 旧代码把三类合成一个计数，现场「续期成功但没落地」连发 12 次，第 2 次就销毁了唯一免密码凭据，
// 从此只剩「去官网手动登录」这一条路 —— 可恢复的故障被放大成不可恢复。
function renewFailureKind(msg) {
  const m = String(msg || '');
  if (/取消|cancel|超时|timeout|没跑完|Failed to fetch|NetworkError|网络|ERR_/i.test(m)) return 'transient';
  // 扩展这一侧的问题（注入不进去、借到的标签页是 Chrome 错误页、标签页被关掉）与凭据无关。
  // 真机 2026-11-21 21:27：两次「页面上下文执行失败：Frame with ID 0 is showing error page」
  // 被旧规则当成 Steam 拒绝，第 2 次就把 refresh_token 清了 —— 扩展自己的失败不许算到凭据头上。
  if (/页面上下文|executeScript|Frame with ID|Cannot access|No tab with id|error page|chrome-error|执行失败|注入/i.test(m)) return 'transient';
  // 只有 Steam 明确回绝才记到 token 名下
  if (/finalizelogin|refresh_token|令牌|EResult|result=\d+/i.test(m)) return 'token';
  return 'transient';
}

async function markRenewFailure(name, sessions, kind) {
  try {
    // sessions 是切换开跑时的快照：整份写回会盖掉这期间别处（保存账户、另一个切换）的改动。
    // 写前重读，只改本账户这一条。
    let live = {};
    try { live = (await chrome.storage.local.get(['sessions'])).sessions || {}; } catch (e) { live = {}; }
    if (!live[name] && sessions && sessions[name]) live[name] = sessions[name];
    const entry = live[name];
    if (!entry) return;
    const passed = (sessions && sessions[name]) || null;
    // 存储读回来的是副本：调用方手里的快照也要跟上，否则它按旧字段继续判断
    const commit = async () => {
      if (passed && passed !== entry) Object.assign(passed, entry);
      await chrome.storage.local.set({ sessions: live });
    };
    const k = kind || 'token';
    const note = { at: Date.now(), kind: k };
    entry.lastRenewIssue = note;
    if (k === 'transient') {
      await warn('账户 ' + name + ' 续期中断（取消/超时/网络），不计入失效次数，refresh_token 保留');
      await commit();
      return;
    }
    if (k === 'landing') {
      // 请求成功却没落地：记次数但不销毁 token —— 换一次网络/时机就可能成功
      entry.landingFailStreak = Number(entry.landingFailStreak || 0) + 1;
      await warn('账户 ' + name + ' 续期请求成功但登录 cookie 没落地（第 ' + entry.landingFailStreak + ' 次），refresh_token 保留');
      await commit();
      return;
    }
    const streak = Number(entry.renewFailStreak || 0) + 1;
    entry.renewFailStreak = streak;
    if (streak >= 2 && entry.refreshToken) {
      // 只标记，不删除：清空不可逆，用户会永久失去免密登录（真机 2026-11-21 21:27 就是这样丢的）。
      // 标记后界面可以提示，下一次切换仍会拿它试一次，Steam 若只是临时拒绝还有救。
      entry.refreshTokenInvalid = { at: Date.now(), reason: 'Steam 连续 ' + streak + ' 次拒绝了这个 refresh_token' };
      await warn('账户 ' + name + ' 的 refresh_token 连续 ' + streak + ' 次被 Steam 拒绝，已标记失效（凭据保留，需要免密请手动「切换」重领）');
    }
    await commit();
  } catch (e) { /* 记不上账不影响主流程 */ }
}

// 只做「写入」的部分：调用方负责 clear + 这些 set。
// exp 传 0 表示「快照里没有过期时间就别硬加」——回滚要保留原本的会话 cookie 语义，
// 而切换写缓存时需要一个兜底有效期（否则浏览器重启就掉线）。
async function writeAuthCookies(list, exp) {
  const arr = Array.isArray(list) ? list : [];
  const results = new Array(arr.length).fill(null);
  const written = [];
  await Promise.all(arr.map(async (c, i) => {
    const url = writeUrlForCookie(c.domain, c.path);
    if (!url) { results[i] = c.name + '@' + (c.domain || '(无域)') + '：域名不在 host 权限内，已跳过'; return; }
    const itemExp = Number(c.expirationDate || 0) > nowSec() ? Number(c.expirationDate) : (Number(exp || 0) || cookieExpFromValue(c));
    // host-only 的 cookie 不能带 domain：带上就被 Chrome 升格成域 cookie，于是 jar 里同名条目
    // 出现两份（一份作用在 store，一份作用在整个 steampowered.com），身份核对与删除都会错乱。
    const hostOnly = c.hostOnly === true || !/^\./.test(String(c.domain || ''));
    const wantValue = c.value == null ? '' : String(c.value);
    const path = c.path || '/';
    try {
      await chrome.cookies.set({
        url, name: c.name, value: wantValue, path,
        secure: c.secure !== false, httpOnly: !!c.httpOnly, sameSite: c.sameSite || 'unspecified',
        ...(itemExp > 0 ? { expirationDate: itemExp } : {}),
        ...(c.domain && !hostOnly ? { domain: c.domain } : {})
      });
    } catch (e) {
      results[i] = c.name + '@' + c.domain + '：' + (e && e.message ? e.message : e);
      return;
    }
    const expectDomain = (hostOnly ? new URL(url).hostname : String(c.domain || '')).toLowerCase();
    written.push({ i, label: c.name + '@' + c.domain, key: c.name + '|' + expectDomain + '|' + path, wantValue, expectDomain });
  }));
  // 写进 jar ≠ 写对了：Chrome 会静默拒收（同名域 cookie 覆盖、过期值等同删除），set 却照常成功。
  // 唯一可靠的判据是回读 —— 全部写完后按写入项的根域整读统一比对，逐条 get 与客服域补抓都省掉。
  if (written.length) {
    const rootOf = function (d) {
      const x = String(d || '').toLowerCase().replace(/^\./, '');
      if (x === 'steampowered.com' || x.endsWith('.steampowered.com')) return 'steampowered.com';
      if (x === 'steamcommunity.com' || x.endsWith('.steamcommunity.com')) return 'steamcommunity.com';
      if (x === 'steam.tv' || x.endsWith('.steam.tv')) return 'steam.tv';
      return x;
    };
    const roots = Array.from(new Set(written.map(function (w) { return rootOf(w.expectDomain); }).filter(Boolean)));
    let jar = [];
    try {
      const parts = await Promise.all(roots.map(function (root) {
        return chrome.cookies.getAll({ domain: root }).catch(function () { return []; });
      }));
      for (const part of parts) jar = jar.concat(part || []);
    } catch (e) { jar = []; }
    const byKey = new Map();
    for (const j of jar) byKey.set(String(j.name) + '|' + String(j.domain) + '|' + String(j.path || '/'), j);
    for (const w of written) {
      const back = byKey.get(w.key);
      if (!back) { results[w.i] = w.label + '：写后回读为空'; continue; }
      if (String(back.value == null ? '' : back.value) !== w.wantValue) results[w.i] = w.label + '：写后回读的值对不上';
    }
  }
  return results.filter(Boolean);
}

async function restoreAuthCookies(snap) {
  // 回滚 = 撤销这次「清空 → 写入」的意图，但**快照写回去之前不能撤事务标记**：
  // 标记一旦提前消失，「jar 已清空、快照还没写回」这段窗口里被回收就再没有任何自动恢复，
  // 而回滚恰恰是最不该再出意外的路径（旧代码先 clearCookieTx 再写，正是这个洞）。
  await clearAuthCookies();
  const failed = await writeAuthCookies(snap || [], 0);
  // 回滚失败意味着浏览器停在半切换状态：绝不能静默（但也不能抛，会盖掉原始错误）
  if (failed.length) await warn('回滚登录 cookie 失败 ' + failed.length + ' 项：' + failed.join('; '));
  // 快照已写回（或已尽力写回）→ 这才撤销标记；写失败时保留标记，下次启动按缓存继续补写
  if (!failed.length) await clearCookieTx();
  return failed;
}

// 写入登录态 cookie：
//  - .steampowered.com 域 cookie（覆盖 store/help/partner/checkout）
//  - steamcommunity.com host-only（Steam 自己的 community sessionid 也是 host-only）
//  - 带 expirationDate，避免浏览器重启后掉线
// 从浏览器 cookie jar 里把登录态 cookie 抓出来缓存（网页登录由 transfer 写入，扩展只负责回读）
// 从浏览器 cookie jar 里把登录态 cookie 抓出来缓存（网页登录由 transfer 写入，扩展只负责回读）。
// 关键：store/help/checkout/community 各自拿到的是**不同的 token**，必须逐域保存、逐域写回；
// 之前没有 help 权限，客服页那份抓不到 → 切换后 help 会停在旧账户（已修）。
async function captureAuthCookiesDetailed(targetSid) {
  const want = String(targetSid || '').trim();
  // 整读一次 jar；这份清单同时返回给调用方（探测已列过的清单可直接交给重放清空，不再重复列取）。
  const raw = await listAuthCookies();
  const out = [];
  let droppedForeign = 0;
  const foreignLabels = [];
  for (const c of raw) {
    // 只收属于目标账户的 steamLoginSecure：jar 里残留的旧账户条目一旦写进缓存，
    // 下次启动补写就会把浏览器顶回旧账户（混合身份是 2026-11 事故的一部分）。
    if (want && c.name === 'steamLoginSecure' && authCookieSid(c) !== want) {
      droppedForeign++;
      if (foreignLabels.length < 20) foreignLabels.push(c.name + '@' + c.domain + '=' + (authCookieSid(c) || '空'));
      continue;
    }
    out.push({
      name: c.name, value: c.value, domain: c.domain, path: c.path,
      secure: !!c.secure, httpOnly: !!c.httpOnly, sameSite: c.sameSite,
      // host-only 必须原样记住：写回时带 domain 会被 Chrome 升格成域 cookie（见 writeAuthCookies）
      hostOnly: c.hostOnly === true || !/^\./.test(String(c.domain || '')),
      ...(c.expirationDate ? { expirationDate: c.expirationDate } : {})
    });
  }
  // 按域配对：某域没有属于目标账户的 steamLoginSecure，该域的 sessionid / steamRefresh_steam 一律不要。
  // 否则缓存会出现「B 的 steamLoginSecure + A 的 sessionid」，启动补写把它落回 jar 就是半套别人的会话。
  const ownSls = out.filter((c) => c.name === 'steamLoginSecure').map((c) => c.domain);
  // 续期凭据在 login.steampowered.com，按域配对会被当「没有对应身份的条目」丢掉。
  // 它是令牌链不断的关键：丢了只能等旧令牌被 Steam 作废后重新密码登录，也就是多一条已授权设备。
  // 放行三道门：本账户登录 cookie 已在 store 域落地、want 非空、这条 JWT 未过期。
  const ownStore = out.some((c) => c.name === 'steamLoginSecure' && domainCoversCookie(c.domain, 'store.steampowered.com'));
  const keepRefresh = (c) => !!want && ownStore
    && c.name === 'steamRefresh_steam'
    && /(^|\.)login\.steampowered\.com$/.test(String(c.domain || '').replace(/^\./, ''))
    && Number(cookieExpFromValue(c)) > nowSec();
  const keep = (c) => c.name === 'steamLoginSecure' || keepRefresh(c) || ownSls.some((d) => domainCoversCookie(d, c.domain));
  const paired = want ? out.filter(keep) : out;
  const unpaired = want ? out.filter((c) => !keep(c)).map((c) => c.name + '@' + c.domain) : [];
  if (droppedForeign) await warn('抓取登录 cookie 时丢弃了 ' + droppedForeign + ' 条不属于 ' + want + ' 的条目（' + foreignLabels.join(',') + '）');
  if (unpaired.length) await warn('抓取登录 cookie 时丢弃了 ' + unpaired.length + ' 条没有对应登录身份的会话条目（' + unpaired.join(',') + '）');
  return { paired, jar: raw };
}
async function captureAuthCookies(targetSid) {
  const d = await captureAuthCookiesDetailed(targetSid);
  return d.paired;
}
// 缓存有效期取「steamLoginSecure 的最早过期时间」
function sessionExpiryFrom(cookies) {
  let min = 0;
  for (const c of cookies || []) {
    if (!c || typeof c === 'string' || c.name !== 'steamLoginSecure') continue;
    const e = Number(c.expirationDate || 0);
    if (e > 0 && (!min || e < min)) min = e;
  }
  return min;
}

// 写入登录态 cookie（切换/自愈/续期都走这里）。
//  - 缓存里是对象（网页登录抓下来的）→ 按 domain/path/httpOnly/sameSite 原样写回，
//    写入 URL 由 writeUrlForCookie 统一映射（父域 cookie 必须借道有权限的子域，见上面的说明）。
//    注意：Steam 的 transfer 给每个子域发的是**不同的 token**（实测 store/help/checkout/community
//    四份值互不相同），所以不能合并成一个 .steampowered.com 域 cookie —— 那样 help 会不认。
//  - 缓存里是旧格式字符串（name=value）→ 兼容处理，写 .steampowered.com 域 + community host-only
// 返回值：写失败的条目说明数组（空数组 = 全部成功）。调用方不该忽略它。
async function applyCookies(cookiesArr, expiresAtSec) {
  const exp = Number(expiresAtSec || 0) > nowSec() ? Number(expiresAtSec) : nowSec() + DEFAULT_COOKIE_TTL_SEC;
  const arr = Array.isArray(cookiesArr) ? cookiesArr : [];
  const jobs = [];
  for (const item of arr) {
    if (item && typeof item === 'object') {
      if (COOKIE_NAMES.indexOf(item.name) < 0) continue;
      jobs.push(writeAuthCookies([item], exp).then((f) => f[0] || null));
      continue;
    }
    const first = String(item).split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq < 0) continue;
    const name = first.slice(0, eq).trim();
    let value = first.slice(eq + 1).trim();
    try { value = decodeURIComponent(value); } catch (e) { /* keep as-is */ }
    if (COOKIE_NAMES.indexOf(name) < 0) continue;
    const targets = [
      { url: 'https://store.steampowered.com/', domain: '.steampowered.com' },
      { url: 'https://steamcommunity.com/' }
    ];
    for (const t of targets) {
      jobs.push(chrome.cookies.set({
        url: t.url, name, value, path: '/', secure: true, sameSite: 'no_restriction',
        expirationDate: exp,
        ...(t.domain ? { domain: t.domain } : {})
      }).then(() => null, (e) => name + '（旧格式缓存）@' + (t.domain || t.url) + '：' + (e && e.message ? e.message : e)));
    }
  }
  const failed = (await Promise.all(jobs)).filter(Boolean); // 并行写，减少切换延迟
  if (failed.length) await warn('写入登录 cookie 失败 ' + failed.length + ' 项：' + failed.join('; '));
  return failed;
}

// ---------- 写 cookie 事务（1.0.2）----------
// 「清空全部登录 cookie → 写入目标账户」中间有一个真实存在（虽然很窄）的窗口：
// 如果 SW 恰好在这两步之间被回收/浏览器崩溃，浏览器就停在「已登出」，而 activeAccount
// 还记着某个账户 —— 用户下次打开 Steam 会是未登录状态，且没有任何提示。
// 做法：动手前在 chrome.storage.session 留一个标记（session 会在浏览器关闭时自动清空，
// 正好匹配「同一次浏览器会话内」的语义），写完就删。SW 每次启动检查残留标记 → 补写。
//
// 这个窗口**真正存在**的地方是「清空之后要走一整轮网络」的两条路径：
//   完整登录（switchAccount 里 webLogin 之前）与输码登录（SUBMIT_CODE）。
// 这两处用 setCookieTx(name) 开、clearCookieTx() 关；所有回滚路径由 restoreAuthCookies 负责关。
// （历史上这个事务只挂在「临期自动续期」上，而那个组件已被整体移除 —— 见 Tools/autoRefreshExpiringTokens/。
//   结果就是：标记永远没人写、recoverInterruptedCookieWrite 每次启动都空转、真正需要的登录路径反而没保护。）
const COOKIE_TX_KEY = 'cookieWriteTx';
const COOKIE_TX_MAX_AGE_MS = 5 * 60 * 1000;
async function setCookieTx(name) {
  try { await chrome.storage.session.set({ [COOKIE_TX_KEY]: { name: String(name || ''), at: Date.now() } }); } catch (e) { /* ignore */ }
}
async function clearCookieTx() {
  try { await chrome.storage.session.remove(COOKIE_TX_KEY); } catch (e) { /* ignore */ }
}
// SW 启动时的自愈：只处理「残留标记 + 缓存里有该账户 + 浏览器现在确实没有登录态」三个条件同时成立的情形，
// 因此不会顶掉用户的手动登录，也不会在很久以后突然改登录态。
async function recoverInterruptedCookieWrite() {
  let tx = null;
  try { tx = (await chrome.storage.session.get([COOKIE_TX_KEY]))[COOKIE_TX_KEY]; } catch (e) { return false; }
  if (!tx || !tx.name) return false;
  await clearCookieTx();   // 一次性：无论采信与否都先清掉，避免每次 SW 启动都重复触发
  if (Date.now() - Number(tx.at || 0) > COOKIE_TX_MAX_AGE_MS) return false;
  return await withCookieLock(async () => {
    try {
      const { sessions } = await chrome.storage.local.get(['sessions']);
      const s = (sessions || {})[tx.name];
      if (!s || !Array.isArray(s.cookies) || !s.cookies.length) {
        await warn('检测到中断的 cookie 写入（' + tx.name + '），但缓存里没有可恢复的会话');
        return false;
      }
      if (await extractSteamIdFromCookies()) return false;   // 已经有登录态（可能是用户自己登的）→ 不动
      const expSec = Number(s.expiresAt || 0);
      if (expSec && expSec <= nowSec()) {
        await warn('检测到中断的 cookie 写入（' + tx.name + '），但缓存会话已过期，不再补写');
        return false;
      }
      const failed = await applyCookies(s.cookies, s.expiresAt);
      await warn('检测到上一次登录 cookie 写入被中断（' + tx.name + '），已按缓存自动恢复登录态' +
        (failed.length ? '，但有 ' + failed.length + ' 项写入失败' : ''));
      return true;
    } catch (e) {
      await warn('恢复中断的 cookie 写入失败：' + (e && e.message ? e.message : e));
      return false;
    }
  });
}

// ---------- 标签页工具 ----------
function newReqId() {
  try { return (crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2); }
  catch (e) { return String(Date.now()) + Math.random().toString(16).slice(2); }
}
// 页面里「可能长时间在途」的请求类型：超时放弃时要通知页面 abort 掉在途 fetch
// 只列真的还会通过 sendToTab 发出去的类型（登录三条已改为在 SW 内直接执行，不再经页面）
const ABORTABLE_TYPES = { CONFIRM: 1 };
function sendToTab(tabId, message, timeoutMs) {
  const reqId = newReqId();
  const msg = Object.assign({ reqId }, message);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // 后台已经放弃这次请求，但内容脚本里的登录还在跑：发一条 CANCEL_LOGIN 让它 abort。
      // 否则会出现「弹窗已报超时，后台却悄悄完成了登录」，造成账户与 cookie 不一致。
      if (ABORTABLE_TYPES[msg.type]) {
        try {
          chrome.tabs.sendMessage(tabId, { type: 'CANCEL_LOGIN', targetReqId: reqId }, () => { void chrome.runtime.lastError; });
        } catch (e) { /* ignore */ }
      }
      reject(new Error(tr('contentNoResponse')));
    }, timeoutMs || 25000);
    chrome.tabs.sendMessage(tabId, msg, (resp) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(resp);
    });
  });
}
// 单次 PING：拿不到就返回 null —— 用来区分「页面还没就绪」和「页面在、但缺能力」。
async function pingTab(tabId) {
  try { return await sendToTab(tabId, { type: 'PING' }, 2000); } catch (e) { return null; }
}
// 等待某标签页的内容脚本就绪（比等整页 complete 更快更稳）。
// needAuthJs=true 时还要求页面具备登录能力：auth.js 是按需注入的，
// 只看到 PING 有响应就返回 true 会退化成「静默登录组件未就绪」。
async function waitContentScript(tabId, timeoutMs, needAuthJs) {
  timeoutMs = timeoutMs || 25000;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await pingTab(tabId);
    if (r && r.ok && (!needAuthJs || (r.hasAuth && r.hasCrypto))) return true;
    await sleep(400);
  }
  return false;
}
// 刷新一个已打开的页面：用「导航到同一个 URL」而不是 chrome.tabs.reload()。
// reload() 在**当前文档是 POST 的结果**时，会弹出 Chrome 的
// 「您所查找的网页要使用已输入的信息…是否要继续操作?」对话框 —— 而「退出登录」本身就是一次 POST，
// 所以「退出后再刷新其它 Steam 页面」几乎必然踩中。导航到同一 URL 是干净的 GET，
// 页面同样会带上新的登录 cookie，效果一致但不会重发表单。
async function reloadTabAsGet(tabId, url) {
  if (!url) return;
  try { await chrome.tabs.update(tabId, { url }); } catch (e) { /* ignore */ }
}

// 目标地址与标签页当前地址一致时必须用 tabs.reload：tabs.update 传同一个地址是空操作，
// 页面根本不会重新请求（带 # 锚点的地址更是一定不重载），「切换后自动刷新」就是这样静默失效的。
// 停在 /logout 的标签是 POST 结果页，reload 会弹重提交确认框，改为导航到站点首页。
const LOGOUT_PATH_RE = /\/(logout|actions\/logout)(\/|$)/i;
function steamHomeOf(url) {
  const m = /^https?:\/\/(store\.steampowered\.com|steamcommunity\.com|help\.steampowered\.com)\//i.exec(String(url || ''));
  return m ? 'https://' + m[1] + '/' : '';
}
async function reloadTabFresh(tab, target) {
  const cur = String((tab && tab.url) || '');
  const want = String(target || cur);
  if (!want) return '';
  const path = want.replace(/^https?:\/\/[^/]+/i, '').split('?')[0];
  if (LOGOUT_PATH_RE.test(path)) {
    const home = steamHomeOf(want);
    if (home && home !== cur) { await reloadTabAsGet(tab.id, home); return ''; }
  }
  if (want !== cur) { await reloadTabAsGet(tab.id, want); return ''; }
  try { await chrome.tabs.reload(tab.id, { bypassCache: true }); return ''; }
  catch (e) { return (e && e.message) || String(e); }
}

// 刷新已打开的 Steam 页面，让它们反映当前登录账户；返回 Steam 标签列表。
// 只由「确实改了 cookie」的地方调用（切换、续期、自愈成功），不会重复刷。
// 只跳过 login.steampowered.com 自己的登录页：登录流程正在那里跑，刷新会把它打断。
// help.steampowered.com 也有 /login/ 路径，但那只是普通页面，必须照常刷新。
function isLoginPageUrl(url) {
  return /^https?:\/\/login\.steampowered\.com(\/|$)/i.test(String(url || ''));
}
function isHelpPageUrl(url) {
  return /^https?:\/\/help\.steampowered\.com(\/|$)/i.test(String(url || ''));
}
// 停在 /login 的标签页刷新后仍是登录页（登录流程不会自己续上），导航到站点首页才有意义。
function loginRedirectFor(url) {
  const m = /^https?:\/\/(store\.steampowered\.com|steamcommunity\.com)(\/.*)?$/i.exec(String(url || ''));
  if (!m) return '';
  const path = m[2] || '/';
  return /^\/login(\/|\?|$)/i.test(path) ? 'https://' + m[1] + '/' : '';
}
function hostPathOf(url) {
  return String(url || '').replace(/^https?:\/\//i, '');
}
// help 站把「导航到自身地址」当成同文档跳转，页面不会重新请求（带 # 锚点的地址尤其如此）。
// 这些页面改用强制重载并跳过缓存，失败时把原因回给调用方记日志。
async function reloadTabHard(tabId) {
  try { await chrome.tabs.reload(tabId, { bypassCache: true }); return ''; }
  catch (e) { return (e && e.message) || String(e); }
}
async function refreshSteamTabs(force) {
  const { settings } = await getState();
  if (!force && settings.reloadSteamTabsOnSwitch === false) return [];
  const tabs = await chrome.tabs.query({});
  const steamTabs = tabs.filter((t) => t.url && STEAM_ANY_RE.test(t.url) && !isLoginPageUrl(t.url));
  for (const t of steamTabs) {
    const help = isHelpPageUrl(t.url);
    const bad = help ? await reloadTabHard(t.id) : await reloadTabFresh(t, loginRedirectFor(t.url) || t.url);
    if (bad) await warn('刷新 ' + hostPathOf(t.url) + ' 失败：' + bad);
  }
  if (steamTabs.length) await warn('已刷新 ' + steamTabs.length + ' 个 Steam 页面：' + steamTabs.map((t) => hostPathOf(t.url)).join('、'));
  return steamTabs;
}

async function persistSteamId(name, steamId64, opts) {
  if (!steamId64) return;
  const { accounts } = await getState();
  let changed = false;
  const updated = accounts.map((a) => {
    if (accountNameFor(a) === name && String(a.steamId64 || '').trim() !== steamId64) {
      changed = true;
      return Object.assign({}, a, { steamId64 });
    }
    return a;
  });
  if (!changed) return;
  await chrome.storage.local.set({ accounts: updated });
  // 拉资料要打外网（steamcommunity），失败/慢的时候不该拖住登录流程：只写 ID 的调用点传 profile:false
  if (opts && opts.profile === false) return;
  const prof = await fetchProfileCached(steamId64);
  if (prof.personaName || prof.avatar) {
    const { accounts: accs } = await getState();
    const upd2 = accs.map((a) => accountNameFor(a) === name
      ? Object.assign({}, a, { personaName: prof.personaName || a.personaName || '', avatar: prof.avatar || a.avatar || '' })
      : a);
    await chrome.storage.local.set({ accounts: upd2 });
  }
}

// BeginAuthSession 一返回，账户 ID 就已经确定；等到完整登录成功才记，会漏掉所有失败路径
// （令牌码被拒、需要手输、页面换取失败），这些账户的 steamId64 会一直是空，弹窗按 ID 对账只能报「未收录账户」。
async function persistLoginSid(name, cands) {
  const sid = (cands || []).map((v) => String(v || '').trim()).find(Boolean) || '';
  if (!sid) return;
  try { await persistSteamId(name, sid, { profile: false }); } catch (e) { /* 记 ID 失败不该盖掉这次登录本身的结论 */ }
}

// ---------- 静默登录的底层错误翻译 ----------
function classifyLoginError(msg) {
  const m = String(msg || '');
  // 这两条必须排在通用的 /HTTP \d+/ 与 /error \d+/ 之前，否则会被误分类。
  // 真实教训：cookie 身份冲突导致的 403 被说成「网络不通或 Steam++ 未开」，
  // token 被吊销的 error 15 被说成「密码错误」—— 两条都把排查方向带偏了。
  if (/finalizelogin HTTP 403/i.test(m)) return tr('errFinalize403');
  if (/finalizelogin error 15|Access is denied \(15\)/i.test(m)) return tr('errFinalize15', m);
  // 令牌码被拒是终态：shared_secret 与账户当前令牌不一致时，重试与等待都不会让它变对。
  // 这条必须排在限流规则之前 —— 等待令牌窗口超预算时，后来的错误里可能同时带上限流字样。
  // 令牌真的被拒（error 88）优先：这类消息里常同时带「超出预算」的字样，处置仍是重导 maFile
  if (/令牌码被拒|导入的手机令牌码|手机令牌码已被 Steam 拒绝|TwoFactorCodeMismatch|imported (?:mobile )?authenticator/i.test(m)) return tr('errTotpMismatch');
  // 纯令牌窗口 / 预算：正确处置是手输，不是让人去重导 maFile
  if (/令牌窗口|令牌码要等|authenticator window|switch budget ran out/i.test(m)) return tr('errTotpWindow');
  if (/等待上限|wait limit/i.test(m)) return tr('errWaitLimit');
  if (/HTTP 429|RateLimit|eresult 84|error 84|too many sign-in attempts|rate limit reached/i.test(m)) return tr('errRateLimited');
  if (/error 88/i.test(m)) return tr('errError88');
  if (/error 65|InvalidLoginAuthCode/i.test(m)) return tr('errEmailCode');
  if (/HTTP \d+|拦截|protobuf/i.test(m)) return tr('errHttp', m);
  if (/Failed to fetch|NetworkError|网络|fetch failed|ERR_|network unavailable|Cannot reach Steam/i.test(m)) return tr('errNetwork');
  if (/邮箱验证码|email verification code|verification code was sent/i.test(m)) return m;
  if (/手机端确认|手机确认|DeviceConfirmation|mobile confirmation/i.test(m)) return m;
  if (/换取不完整|没有覆盖全部登录域|page-context exchange|background exchange|did not cover all login domains/i.test(m)) return tr('errIncomplete', m);
  if (/缺少 shared_secret|未导入令牌|shared_secret|shared secret|no authenticator/i.test(m)) return tr('errNoSecret');
  if (/密码过长|password is too long|too long for the Steam/i.test(m)) return tr('errPasswordTooLong');
  if (/未获得访问令牌|轮询未获得|登录轮询|GenerateAccessTokenForApp|Login polling did not obtain|did not obtain a token/i.test(m)) return tr('errAccessToken', m);
  if (/error \d+|eresult/i.test(m)) return tr('errLoginApi', m);
  if (/RSA 公钥|公钥|RSA public key|RSA key|public key/i.test(m)) return tr('errRsa');
  return m || tr('errLoginDefault');
}

// ---------- 令牌码拒绝标记与登录限流冷却 ----------
// 一次 error 88 说明令牌本身不对：继续自动提交只会重复同一个错误，还给账户多留一条设备记录。
// 限流同理：Steam 已经明确拒绝，继续发密码登录只会把限流窗口拖长。
const LOGIN_COOLDOWN_MS = 120000;

// 标记只能从 storage 里读：切换入口传进来的账户对象可能是弹窗里的旧副本
async function accountTotpRejected(name) {
  try {
    const { accounts: accs } = await getState();
    const acc = (accs || []).find((a) => accountNameFor(a) === name);
    return !!(acc && Number(acc.totpRejectedAt) > 0);
  } catch (e) {
    return false;
  }
}

async function setAccountFields(name, patch) {
  const { accounts: accs } = await getState();
  const upd = (accs || []).map((a) => (accountNameFor(a) === name ? Object.assign({}, a, patch) : a));
  await chrome.storage.local.set({ accounts: upd });
}

async function clearAccountFields(name, fields) {
  const { accounts: accs } = await getState();
  const upd = (accs || []).map((a) => {
    if (accountNameFor(a) !== name) return a;
    const copy = Object.assign({}, a);
    for (const f of fields) delete copy[f];
    return copy;
  });
  await chrome.storage.local.set({ accounts: upd });
}

async function loginCooldownLeftMs() {
  try {
    const st = await chrome.storage.local.get(['loginCooldownUntil']);
    return Math.max(0, Number((st && st.loginCooldownUntil) || 0) - Date.now());
  } catch (e) {
    return 0;
  }
}

// 只有真正的限流才进冷却；其它失败留给 classifyLoginError 说明
async function noteLoginRateLimit(msg) {
  const m = String(msg || '');
  if (!/HTTP 429|RateLimit|eresult 84|error 84/i.test(m)) return 0;
  const until = Date.now() + LOGIN_COOLDOWN_MS;
  await chrome.storage.local.set({ loginCooldownUntil: until });
  await warn('Steam 限流：进入 ' + Math.round(LOGIN_COOLDOWN_MS / 1000) + ' 秒登录冷却，期间不再发起密码登录');
  return until;
}

async function clearLoginCooldown() {
  await chrome.storage.local.set({ loginCooldownUntil: 0 });
}

// 确保页面里能跑静默登录；必要时补注入（content.js 自带幂等守卫）
// steam.js 必须最先注入：content.js 的交易确认依赖它暴露的 self.SteamCrypto。
// 1.0.2：auth.js（登录全实现，~25KB）不再随每个 Steam 页面常驻注入 —— 只在真要登录时才补进来。
// 代价是「注入成功」不能只看 PING 有没有回，必须看它有没有报出需要的能力，否则会退化成
// 「页面在，但 SteamAuth 未就绪」的静默失败。
async function ensureContentScript(tabId, needAuthJs) {
  const files = needAuthJs === false ? ['steam.js', 'content.js'] : ['steam.js', 'auth.js', 'content.js'];
  const satisfied = (r) => !!(r && r.ok && (!needAuthJs || (r.hasAuth && r.hasCrypto)));

  // 1) 先**立刻**问一次，不要有任何固定等待。
  const first = await pingTab(tabId);
  if (satisfied(first)) return true;

  if (first && first.ok) {
    // 2a) 页面已就绪、只是缺能力 → 马上注入。
    //     auth.js 是**按需注入**的，它不会自己出现；在这里等多久都没用。
    //     踩过的坑：这里先后固定空等过 12 秒和 1.5 秒，直接落在每次切换的关键路径上。
  } else {
    // 2b) 页面还没就绪（content.js 由 manifest 在 document_idle 注入）→ 等它起来再注入，
    //     太早注入会被随后的页面导航覆盖掉。
    const t0 = Date.now();
    while (Date.now() - t0 < 12000) {
      if (await pingTab(tabId)) break;
      await sleep(300);
    }
  }

  try { await chrome.scripting.executeScript({ target: { tabId }, files, world: 'ISOLATED' }); } catch (e) { /* ignore */ }
  let ok = await waitContentScript(tabId, 8000, needAuthJs);
  if (!ok) {
    // 注入撞上导航被丢弃时兜一次，避免直接报「页面未就绪」
    try { await chrome.scripting.executeScript({ target: { tabId }, files, world: 'ISOLATED' }); } catch (e) { /* ignore */ }
    ok = await waitContentScript(tabId, 4000, needAuthJs);
  }
  return ok;
}

// 切换账户（有令牌才走静默登录）。同一时间只允许一个切换在跑：
// 并发切换会交错写同一套 cookie，导致 activeAccount 与实际登录账户不一致。
let switchInFlight = null;
async function switchToAccount(name, force) {
  if (switchInFlight) return { ok: false, msg: tr('switchingAnother') };
  switchInFlight = withCookieLock(async () => {
    try { return await doSwitchToAccount(name, force); }
    finally { switchInFlight = null; }
  });
  return switchInFlight;
}

async function doSwitchToAccount(name, force) {
  const { accounts } = await getState();
  const acc = accounts.find((a) => accountNameFor(a) === name);
  if (!acc) return { ok: false, msg: tr('accountNotFound', name) };
  const hasPassword = !!String(acc.password || '').trim();
  const hasToken = !!String(acc.sharedSecret || '').trim();
  if (!hasPassword && !hasToken) {
    return { ok: false, msg: tr('accountNoLogin') };
  }
  // 只导入了令牌、没有密码：只有「已有可用缓存/refresh_token」时才能切换
  if (!hasPassword) {
    const st = await chrome.storage.local.get(['sessions']);
    const s = ((st && st.sessions) || {})[name];
    // 1.0.3：不再靠「把缓存 cookie 写回去」登录，所以没有密码时唯一的路就是用 refresh_token 续期。
    if (!(s && s.refreshToken)) {
      return { ok: false, msg: tr('accountNoPasswordToken') };
    }
  }
  // 没有令牌也能登：按 Steam 实际要求的验证方式处理（无验证码/手机确认直接过，
  // 手机令牌码/邮箱码则让用户在弹窗里手输）
  // 资料刷新与切换并行：公开接口、不依赖登录态，用来把改过的显示名带出来。
  // 不再等它：Steam 公开接口慢的时候，旧实现让「切换成功」白等最多 1.5 秒 ——
  // 切换本身的耗时只有 0.2~0.3 秒，被这一等放大成 1.5 秒。刷新完成后推消息给弹窗重绘。
  const profileRefresh = acc.steamId64
    ? refreshAccountProfile(name, acc.steamId64).catch(function () { return false; })
    : Promise.resolve(false);
  const r = await silentSwitchViaContentScript(name, acc, force);
  if (r && r.ok) {
    profileRefresh.then(function (changed) {
      if (!changed) return;
      try {
        chrome.runtime.sendMessage({ type: 'PROFILE_UPDATED', name: name }, function () { void chrome.runtime.lastError; });
      } catch (e) { /* 弹窗没开着，忽略 */ }
    }).catch(function () { /* 资料刷新失败不影响切换 */ });
  }
  // 任何一次切换成功都清掉上一次残留的「待输验证码」状态，
  // 否则弹窗里会重新弹出别的账户的验证码输入框
  if (r && r.ok) clearPendingCode().catch(function () {});
  return r;
}

// ---------- 待输入验证码的登录会话 ----------
const PENDING_CODE_TTL_MS = 12 * 60 * 1000;   // 邮箱验证码 10 分钟内有效，留点余量
async function setPendingCode(name, resp) {
  await chrome.storage.local.set({
    pendingCode: {
      name, codeType: Number(resp.codeType || 3), hint: resp.hint || '',
      session: resp.session || null, at: Date.now()
    }
  });
}
async function getPendingCode(name) {
  const st = await chrome.storage.local.get(['pendingCode']);
  const p = st && st.pendingCode;
  if (!p || !p.session) return null;
  if (Date.now() - Number(p.at || 0) > PENDING_CODE_TTL_MS) {
    await chrome.storage.local.remove('pendingCode');
    return null;
  }
  if (name && p.name !== name) return null;
  return p;
}
async function clearPendingCode() {
  await chrome.storage.local.remove('pendingCode');
}

// ---------- 通过 Steam 登录添加/迁移令牌的会话 ----------
// 手机端登录只换访问令牌（access_token），不写网页 cookie，不动当前浏览器登录态。
// 会话存 storage，Service Worker 休眠或设置页刷新后仍能继续；pending 阶段的密钥只暂存到激活完成或取消。
const TOKEN_LINK_TTL_MS = 15 * 60 * 1000;
async function getTokenLink() {
  const st = await chrome.storage.local.get(['tokenLink']);
  const s = st && st.tokenLink;
  if (!s || !s.name) return null;
  if (Date.now() - Number(s.at || 0) > TOKEN_LINK_TTL_MS) {
    await chrome.storage.local.remove('tokenLink');
    return null;
  }
  return s;
}
async function setTokenLink(state) {
  const next = Object.assign({}, state, { at: Date.now() });
  await chrome.storage.local.set({ tokenLink: next });
  return next;
}
async function clearTokenLink() {
  await chrome.storage.local.remove('tokenLink');
}
function tokenLinkError(e) {
  const er = e && e.eresult;
  if (er === 73) return new Error(tr('linkAccountLocked'));
  if (er === 84) return new Error(tr('linkRateLimited'));
  if (er === 29) return new Error(tr('linkAuthenticatorExists'));
  return e;
}
async function tokenLinkEnterMigrate(state) {
  await authWithTimeout(20000, (signal) => self.SteamAuth.removeAuthenticatorStart(state.accessToken, signal));
  const hint = tr('linkMigrateSent');
  await setTokenLink(Object.assign({}, state, { stage: 'migrateCode', hint, pending: null }));
  return { ok: true, stage: 'migrateCode', hint };
}
async function tokenLinkAdd(state) {
  if (!state.steamid || !state.accessToken) throw new Error(tr('linkSessionExpired'));
  const deviceId = await self.SteamCrypto.deviceId(String(state.steamid)).catch(() => 'android:' + state.steamid);
  let resp;
  try {
    resp = await authWithTimeout(30000, (signal) => self.SteamAuth.addAuthenticator(String(state.steamid), state.accessToken, deviceId, state.clockOffset || 0, signal));
  } catch (e) {
    if (e && e.eresult === 29) return await tokenLinkEnterMigrate(state);
    throw tokenLinkError(e);
  }
  if (resp.status === 29) return await tokenLinkEnterMigrate(state);
  if (resp.status === 2) {
    await clearTokenLink();
    return { ok: false, stage: 'phone', msg: tr('linkNeedPhone') };
  }
  if (resp.status !== 1 || !resp.sharedSecret) {
    await clearTokenLink();
    return { ok: false, msg: tr('linkAddFailed', resp.status || 0) };
  }
  const phoneHint = resp.phoneNumberHint || '';
  const hint = resp.confirmType === 3 ? tr('linkEmailSent') : tr('linkSmsSent', phoneHint);
  await setTokenLink(Object.assign({}, state, {
    stage: 'finalize', steamid: String(state.steamid), deviceId,
    confirmType: resp.confirmType, phoneHint, hint,
    pending: {
      sharedSecret: resp.sharedSecret, serialNumber: resp.serialNumber, revocationCode: resp.revocationCode,
      uri: resp.uri, serverTime: resp.serverTime, accountName: resp.accountName, tokenGid: resp.tokenGid,
      identitySecret: resp.identitySecret, secret1: resp.secret1, deviceId
    }
  }));
  return { ok: true, stage: 'finalize', confirmType: resp.confirmType, phoneHint, hint };
}
async function tokenLinkSave(state, resp) {
  const { accounts } = await getState();
  const steamid = String(state.steamid || resp.steamid || '');
  const username = String(state.username || state.name || '').trim();
  let idx = accounts.findIndex((a) => accountNameFor(a) === username || loginNameFor(a) === username);
  if (idx < 0 && steamid) idx = accounts.findIndex((a) => String(a.steamId64 || '') === steamid);
  const acc = idx >= 0 ? Object.assign({}, accounts[idx]) : { name: username, loginName: username, steamId64: steamid };
  const loginName = String(resp.accountName || acc.loginName || username).trim();
  const deviceId = state.deviceId || resp.deviceId || '';
  const maFile = {
    shared_secret: resp.sharedSecret || '',
    serial_number: String(resp.serialNumber || ''),
    revocation_code: resp.revocationCode || '',
    uri: resp.uri || '',
    server_time: Number(resp.serverTime || 0),
    account_name: loginName,
    token_gid: resp.tokenGid || '',
    identity_secret: resp.identitySecret || '',
    secret_1: resp.secret1 || '',
    device_id: deviceId,
    fully_enrolled: true,
    steam_id: steamid
  };
  acc.maFile = maFile;
  acc.sharedSecret = maFile.shared_secret;
  acc.identitySecret = maFile.identity_secret;
  if (loginName) acc.loginName = loginName;
  if (steamid) acc.steamId64 = steamid;
  if (state.password) acc.password = state.password;
  delete acc.totpRejectedAt;
  if (idx >= 0) accounts[idx] = acc; else accounts.push(acc);
  await chrome.storage.local.set({ accounts });
  await clearTokenLink();
  return { steamid, loginName, revocationCode: maFile.revocation_code };
}

// ---------- 切换校验回显（切换先把结论放后台跑，这里把真实校验结果回传弹窗）----------
// switchCheck = { name, switchedAt, at, state: 'ok'|'invalid'|'unknown', msg, reloaded }
// reloaded: 这次切换到底有没有真的刷新 Steam 页面（设置关掉时为 false → 确认前要强制刷一次）
// switchCheck 的读-改-写必须串行：切换瞬间会同时有「校验中」「reloaded 回写」「校验结论」三笔写，
// 并发读同一份旧值会让后写的把先写的状态覆盖回去（实测会把 unknown 覆盖回 checking）。
let switchCheckWrite = Promise.resolve();
function setSwitchCheck(patch, onlyForName) {
  switchCheckWrite = switchCheckWrite.then(async () => {
    const st = await chrome.storage.local.get(['switchCheck']);
    const prev = (st && st.switchCheck) || {};
    if (onlyForName && prev.name !== onlyForName) return;   // 用户已经切到别的账户了，别覆盖新记录
    await chrome.storage.local.set({ switchCheck: Object.assign({}, prev, patch, { at: Date.now() }) });
  }).catch(() => {});
  return switchCheckWrite;
}
async function getSwitchCheck() {
  try {
    const st = await chrome.storage.local.get(['switchCheck']);
    const c = st && st.switchCheck;
    if (!c || !c.name) return null;
    if (Date.now() - Number(c.at || 0) > SWITCH_CHECK_TTL_MS) return null;
    return { name: c.name, state: c.state, msg: c.msg || '', switchedAt: Number(c.switchedAt || 0) };
  } catch (e) { return null; }
}
// 切换成功后记一笔；reloaded 稍后由 refreshSteamTabs 的结果补写
function markSwitch(name, state, msg) {
  const rec = { name, switchedAt: Date.now(), at: Date.now(), state, msg: msg || '', reloaded: null };
  switchCheckWrite = switchCheckWrite.then(async () => {
    await chrome.storage.local.set({ switchCheck: rec });
  }).catch(() => {});
  return switchCheckWrite;
}
// 刷新页面的结果回写（只有仍然是这次切换的账户才写）
function markSwitchReloaded(name, reloadedPromise) {
  try {
    Promise.resolve(reloadedPromise).then((tabs) => {
      setSwitchCheck({ reloaded: Array.isArray(tabs) && tabs.length > 0 }, name);
    }).catch(() => { setSwitchCheck({ reloaded: false }, name); });
  } catch (e) { /* ignore */ }
}


// 缓存重放：sessions 里存着本账户、令牌未过期的登录 cookie 时，直接写回 jar，不发任何网络请求。
// 这是整条切换链上最快的一条路（通常 200~500ms），也是 1.0.5 时代的「秒切」。
// 写回后必须逐域核对身份：被 Chrome 拒收、被别的同域 cookie 覆盖时一律判失败并退回续期。
// 缓存重放被挡住的原因（空串 = 可以重放）。诊断日志用它分清「没有缓存 / 已撤销 / 五域不全 / 令牌过期」。
function replayBlockReason(sess, want, force) {
  if (force) return '强制切换';
  if (!sess) return '无会话缓存';
  if (!want) return '缺少 SteamID';
  // 用户手动在 Steam 页面上退出时，本地令牌的过期时间还在，但 Steam 侧那条会话已经被注销。
  // 这种会话只有服务端知道已经死了：重放它只会得到「弹窗报成功、页面还是未登录」。
  if (Number((sess && sess.revokedAt) || 0) > 0) return '会话已撤销';
  const cookies = (sess && sess.cookies) || [];
  const now = nowSec();
  const sls = cookies.filter(function (c) { return c && c.name === 'steamLoginSecure' && authCookieSid(c) === want; });
  if (!sls.length) return '缓存缺少 steamLoginSecure';
  // 五域不齐或某域身份不符的缓存不算可用：重放只会得到残缺登录态，改走续期补齐。
  if (!auditFromCaptured(cookies, want).hardOk) return '五域不全';
  const fresh = sls.some(function (c) {
    const exp = steamLoginTokenExp(c.value);
    return typeof exp !== 'number' || exp > now + 300;   // 留 5 分钟余量
  });
  return fresh ? '' : '令牌已过期';
}
async function cachedSessionFresh(sess, want) {
  return replayBlockReason(sess, want, false) === '';
}

async function replayCachedSession(sess, want, mark, preListedJar) {
  const note = typeof mark === 'function' ? mark : function () {};
  // jar 清单既是快照也直接交给 clearAuthCookies 用；探测阶段已列过就直接复用，不再重复列取。
  const jarBefore = Array.isArray(preListedJar) ? preListedJar : await listAuthCookies();
  const snap = jarBefore;
  note('列');
  await clearAuthCookies(jarBefore);
  note('清空');
  const list = (sess && sess.cookies) || [];
  const failed = await writeAuthCookies(list, sess && sess.expiresAt);
  note('写入');
  // writeAuthCookies 已经逐条回读比对过值，所以这里可以直接用写回清单核对身份与域覆盖，
  // 不必再把 jar 读两遍（缓存重放的 200ms 里有相当一部分就是这些重复读）。
  const audit = auditFromCaptured(list, want);
  const stores = list.filter(function (c) {
    return c && c.name === 'steamLoginSecure' && domainCoversCookie(c.domain, 'store.steampowered.com');
  })[0];
  const sid = stores ? authCookieSid(stores) : '';
  note('核对');
  if (failed.length || sid !== want || !audit.hardOk) {
    const realAudit = await auditAuthCookies(want);
    await restoreAuthCookies(snap);
    return { ok: false, msg: tr('replayFailedMsg', failed.length ? tr('replayFailItems', failed.length) : tr('replayDone'), sid || tr('identityEmpty'), auditSummary(realAudit)) };
  }
  return { ok: true };
}

// 切换失败的原因以前只出现在弹窗那一次文案里：SW 一被回收，设置页的诊断日志就是空白，
// 事后无法判断卡在续期、密码、回读还是逐域核对。统一走这里，让每次失败都留一条痕迹。
async function switchFailed(name, msg) {
  await warn('切换 ' + name + ' 失败：' + msg);
  return { ok: false, msg };
}

// 切换硬预算：从进入切换流程到给出结果，最多 10 秒。
// 每一步（页面就绪、换取、续期、密码登录）都受这个预算约束：到点就停手、回滚、说明卡在哪一步。
// 长尾不再是「等 Steam」这种无法解释的几十秒，最坏情况也是一个明确的失败结论。
const SWITCH_BUDGET_MS = 10000;
let switchDeadline = 0;   // 毫秒时间戳；0 = 当前没有进行中的切换
function budgetLeft(floorMs) {
  if (!switchDeadline) return floorMs;
  return Math.max(floorMs, switchDeadline - Date.now());
}

// 网页平台的 refresh_token 不能主动轮换（Steam 的 renewRefreshToken 只对 MobileApp 生效），
// 但续期时 Steam 可能已经换了一枚并写进 jar。手里那枚被替换后就别再用了。
async function rotatedRefreshToken(oldToken) {
  const old = String(oldToken || '');
  try {
    const ck = await chrome.cookies.get({ url: 'https://login.steampowered.com/', name: 'steamRefresh_steam' });
    const v = ck && ck.value ? String(ck.value) : '';
    if (!v || v === old) return old;
    const fn = self.SteamAuth && self.SteamAuth.jwtExp;
    const exp = fn ? fn(v) : null;
    if (typeof exp === 'number' && exp > nowSec()) {
      await warn('续期后 jar 里的 refresh_token 换了，已接住新的一枚');
      return v;
    }
    return old;
  } catch (e) { return old; }
}

// sessions 是整份 JSON：切换途中把开跑时的快照整份写回，会盖掉同一时间别处（退出登录、另一个切换）刚存下的内容。
// 写前重读，只替换本账户这一条。
async function saveSessionFor(name, sess) {
  let sessions = {};
  try { sessions = (await chrome.storage.local.get(['sessions'])).sessions || {}; } catch (e) { sessions = {}; }
  sessions[name] = sess;
  await chrome.storage.local.set({ sessions, activeAccount: name, lastSwitchIssue: null });
  return sessions;
}

async function silentSwitchViaContentScript(name, acc, force) {
  const tSwitch0 = Date.now();
  switchDeadline = tSwitch0 + SWITCH_BUDGET_MS;
  // 相位计时：每到一个阶段记一次距开始的时间，只写进诊断日志，用来定位慢在哪一步。
  const ph = [];
  const mark = (label) => { ph.push(label + ' ' + (Date.now() - tSwitch0) + 'ms'); };
  try {
  // 承载页是续期与完整登录的必需品：一开始就登记（只认已经开着的页面，绝不新开），
  // 等到换取那一步才找，就是清空 cookie 之后再付一次 tabs.query。
  warmLookup = null;
  warmMintExistingSoon();
  const sidWant = String(acc.steamId64 || '').trim();
  // 探测 jar 与读取 sessions 互不依赖，同轮并发；探测失败只当没有探测结果，不影响后续路径。
  const probePromise = (sidWant && !force) ? probeJarIdentity(sidWant).catch(function () { return null; }) : null;
  const st = await chrome.storage.local.get(['sessions']);
  const sessions = (st && st.sessions) || {};
  const cached = sessions[name];
  mark('读取');
  // 没有可用缓存 → 这次注定要走网络登录，先把承载换取的页面开起来（与下面的检查、请求并行加载）。
  // 缓存可用的账户不会走到这里，所以秒切路径一点不受影响。
  {
    const want0 = String(acc.steamId64 || '').trim();
    // 强制切换（force）时缓存可用也算不可用：这条分支只为「要不要预热承载页」服务
    const usable = !force && cached && want0 && await cachedSessionFresh(cached, want0);
    if (!usable) {
      // force 且有缓存：续期多半能成，不需要新页面 → 只登记已开着的，不在用户标签栏里留后台页
      if (force && cached) warmMintExistingSoon(); else warmMintPageSoon();
      // 与页面预热并行：密码登录链第一个往返是取 RSA 公钥，预取回来就少等一个 RTT。
      // 不 await，预取失败（或慢）都只是没省下时间，不影响切换本身。
      try {
        const auth = self.SteamAuth;
        if (auth && typeof auth.prefetchRsaKey === 'function') auth.prefetchRsaKey(loginNameFor(acc));
      } catch (e) { /* 预取失败不影响切换 */ }
    }
  }
  // 1.0.3：**去掉了「秒切」**（只把缓存 cookie 写回浏览器那条路）。
  // 原因：它带来 3 个判定条件 × 4 套维护机制，本次会话的功能性缺陷几乎全部出自这里，
  // 而收益只是 28ms vs 1~2 秒。现在统一走下面两条：优先用 refresh_token 重新领取一套
  // （一次网络往返、不重发密码、不产生新设备），失败再退回密码完整登录。
  // 代价：切换需要一个 Steam 页面（没有就临时开一个后台标签，用完关掉）。

  // 已经在目标账户上 → 什么都不用做（连 cookie 都不碰），只刷新页面 + 后台校验。
  // 这不是「秒切」：它不写任何缓存 cookie，没有任何状态可以写坏，只是避免白跑一次续期。
  let probedJar = null;
  if (probePromise) {
    // 判据必须覆盖所有会写登录 cookie 的域：五域齐全且身份一致才算「已经在该账户」，
    // 只要有一个域缺席或停在旧账户，就走续期或缓存重放补齐。
    // 三项判据原先各读一次 jar（其中 allAuthCookiesMatch 内部还整读一次），合并成一次整读。
    const idn = await probePromise;
    probedJar = (idn && idn.jar) || null;
    mark('探测');
    if (idn && idn.cur && idn.cur === sidWant && idn.communityMatch && idn.allMatch && idn.filled) {
      await chrome.storage.local.set({ activeAccount: name, lastSwitchIssue: null });
      await markSwitch(name, 'ok');
      markSwitchReloaded(name, refreshSteamTabs());
      return { ok: true, account: name, silent: true, already: true, verified: null };
    }
  }

  // 2) 缓存重放：不发网络请求，把缓存里的登录 cookie 写回浏览器。
  //    令牌过期或写回核对不过就落到下面续期，不会把半套 cookie 留在 jar 里（失败即回滚）。
  if (!force && cached && sidWant && await cachedSessionFresh(cached, sidWant)) {
    const replay = await replayCachedSession(cached, sidWant, mark, probedJar);
    if (replay.ok) {
      await chrome.storage.local.set({ activeAccount: name, lastSwitchIssue: null });
      mark('保存');
      await markSwitch(name, 'ok');
      mark('提交');
      warn('切换 ' + name + ' 用时 ' + (Date.now() - tSwitch0) + 'ms（路径=缓存重放' +
        (ph.length ? '，相位 ' + ph.join(' / ') : '') + '）');
      markSwitchReloaded(name, refreshSteamTabs());
      return { ok: true, account: name, silent: true, via: 'cache_replay', verified: null };
    }
    await warn('缓存重放没有成功，改走续期：' + replay.msg +
      (ph.length ? '（相位 ' + ph.join(' / ') + '）' : ''));
  }
  if (cached && sidWant) {
    const whyReplay = replayBlockReason(cached, sidWant, force);
    if (whyReplay) warn('切换 ' + name + ' 未走缓存重放：' + whyReplay);
  }

  // 3) 再用 refresh_token 重新领取一套登录态（一次网络往返、不重发密码、不产生新设备）
  // refreshNote 记录「为什么没走成这条路」：以前这里是静默 catch，出问题时界面上只看到
  // 「慢 / 失败」，完全无法判断卡在哪一步 —— 排查成本全靠猜。
  let refreshNote = '';
  let refreshForensic = null;   // 续期被拒时的取证（error 码 / sessionid 一致性 / token 是否过期 / cookie 清单）
  // 续期清空 jar 后若提前返回（预算/冷却），要靠它把原账户 cookie 写回
  let renewSnapLeft = null;
  const sid0 = String(acc.steamId64 || '').trim();
  const canPwdLogin = !!(String(acc.password || '').trim() || String(acc.sharedSecret || '').trim());
  // Steam 已经明确拒过两次的 refresh_token：再发一次只是白等一个往返（历史上 1~2 秒）。
  // 只有「还能走密码登录」时才跳过；没有密码的账户仍必须试一次，否则就彻底没路了。
  const renewDead = !!(cached && cached.refreshTokenInvalid && canPwdLogin);
  if (!cached) refreshNote = tr('refreshNoCache');
  else if (!cached.refreshToken) refreshNote = tr('refreshNoToken');
  else if (!sid0) refreshNote = tr('refreshNoSid');
  else if (renewDead) refreshNote = tr('refreshDead');
  if (cached && cached.refreshToken && sid0 && !renewDead) {
    {
      // 续期会写 cookie：先拍照。旧代码在这个分支上失败时什么都不回滚，jar 被一次次部分覆盖，
      // 于是从「能切」一路退化到「只抓到 2 条」（2026-11-19 02:25-02:28 的日志就是递减的）。
      // 探测阶段已经整读过 jar：那份清单可直接当快照用，省一次整读。
      const snapRenew = (Array.isArray(probedJar) && probedJar.length) ? probedJar : await listAuthCookies();
      // 换取网页 cookie 现在走 steamcommunity 页面上下文（Origin/Referer 由浏览器按页面来源填）。
      // 页面里的请求会带上 jar 现有 cookie，所以先清干净：jar 里留着别的账户时 Steam 会判身份不符。
      // 事务开在清空之前：顺序反了的话，两行之间被回收就是「jar 已空、无标记」，谁也补不回来
      await setCookieTx(name);
      await clearAuthCookies(snapRenew);
      renewSnapLeft = snapRenew;
      mark('清空');
      try {
        if (Date.now() >= switchDeadline) {
          await restoreAuthCookies(snapRenew);
          renewSnapLeft = null;
          return await switchFailed(name, tr('budgetBeforeRenew'));
        }
        const rr = await authWithTimeout(Math.max(1200, budgetLeft(1200)), (signal) => self.SteamAuth.renewViaRefreshToken(cached.refreshToken, sid0, signal));
        mark('续期');
        if (rr && rr.ok) {
          refreshNote = '';   // 请求本身成功了，后面按回读结果决定
          await warnPartialTransfers('切换 ' + name, rr);
          // 网页 cookie 已由 transfer 写进浏览器 jar，这里回读缓存
          const captured = await captureAuthCookies(sid0);
          mark('抓取');
          // 快路：抓取结果已经在手上，身份与逐域覆盖直接从中算（省下 7 次 cookies.get）；
          // 只有核对不通过时才回读 jar 拿精确结论 —— 失败路径不在乎多花这几十毫秒。
          const fast = auditFromCaptured(captured, sid0);
          const audit = fast.hardOk ? fast : await auditAuthCookies(sid0);
          const sid = fast.hardOk ? sid0 : await extractSteamIdFromCookies();
          mark('核对');
          if (captured.length && sid && sid === sid0 && audit.hardOk) {
            await saveSessionFor(name, {
              cookies: captured, steamId64: sid0, updatedAt: Date.now(),
              expiresAt: sessionExpiryFrom(captured) || rr.expiresAt || '',
              refreshToken: rr.refreshToken || await rotatedRefreshToken(cached.refreshToken),
              renewFailStreak: 0, refreshTokenInvalid: null,
              ...(auditNoteworthy(audit) ? { staleDomains: auditSummary(audit) } : {})
            });
            await clearCookieTx();   // 续期落地 → 事务结束
            if (auditNoteworthy(audit)) {
              await warn('切换 ' + name + ' 续期后仍有域没跟上：' + auditSummary(audit) + '（身份硬要求域已一致，先按这套会话继续）');
            }
            const mt = (rr && rr.mintTiming) || null;
            warn('切换 ' + name + ' 用时 ' + (Date.now() - tSwitch0) + 'ms（路径=续期，换取=' + ((rr && rr.mintPath) || '?') +
              (mt ? '，后台 ' + mt.backendMs + 'ms，页面 ' + mt.pageMs + 'ms' : '') +
              (ph.length ? '，相位 ' + ph.join(' / ') : '') + '）');
            await markSwitch(name, 'ok');
            markSwitchReloaded(name, refreshSteamTabs());   // 续期换了 cookie → 立刻刷页面
            return { ok: true, account: name, silent: true, via: 'refresh_token', verified: null };
          }
          // 关键：HTTP 200 和「抓到几条 cookie」都不等于登录态落地。把这套半成品留在 jar 里，
          // 下一次只会更糟 → 回滚到续期前的快照，再走完整登录。
          await restoreAuthCookies(snapRenew);
          renewSnapLeft = null;   // 回滚已把快照写回，标记由 restoreAuthCookies 自己决定去留
          refreshNote = tr('refreshLandingFail', sid || tr('identityEmpty'), sid0, captured.length, auditSummary(audit));
          refreshForensic = { error: null, diag: (rr && rr.diag) || null };
          await markRenewFailure(name, sessions, 'landing');
        } else {
          refreshNote = tr('refreshRejected', (rr && rr.msg) || tr('refreshNoResponse'));
          refreshForensic = { error: (rr && rr.error), diag: (rr && rr.diag) };
          await markRenewFailure(name, sessions, renewFailureKind(rr && rr.msg));
        }
      } catch (e) {
        refreshNote = tr('refreshInterrupted', e && e.message ? e.message : e);
        // 异常路径同样可能已经写了一半 cookie
        await restoreAuthCookies(snapRenew);
        renewSnapLeft = null;
        await markRenewFailure(name, sessions, 'transient');
      }
    }
  }
  if (refreshNote) {
    let line = '切换 ' + name + ' 没走「重新领取」：' + refreshNote;
    if (refreshForensic) {
      const d = refreshForensic.diag || {};
      line += '｜error=' + (refreshForensic.error != null ? refreshForensic.error : '?') +
        '｜HTTP=' + (d.httpStatus != null ? d.httpStatus : '?') +
        '｜响应字段=[' + (d.responseKeys || '') + ']' +
        (d.message ? '｜Steam说=' + d.message : '') +
        (d.tokenExpired === true ? '｜token已过期' : '');
    }
    await warn(line);
  }

  // 3) 完整登录（首次切换、或续期失败）—— 同样在后台直接跑，不需要 Steam 页面
  if (Date.now() >= switchDeadline) {
    if (renewSnapLeft) { await restoreAuthCookies(renewSnapLeft); renewSnapLeft = null; }
    // 预算被谁吃掉的必须写在这条上：只让用户去翻上一条日志，等于把结论藏在两行之间。
    const why = String(refreshNote || '').replace(/^(?:续期被拒绝：|Session refresh rejected: )/, '').slice(0, 90);
    return await switchFailed(name, tr('budgetAtRenew', why ? tr('budgetReason', why) : ''));
  }
  // 冷却期内不发起密码登录：既省一次设备登记，也不把 Steam 的限流窗口拖长
  const cdLeft = await loginCooldownLeftMs();
  if (cdLeft > 0) {
    // 续期已经把 jar 清空过：这里退出去必须把原账户的 cookie 写回，否则用户从「登录中」变成「未登录」
    if (renewSnapLeft) { await restoreAuthCookies(renewSnapLeft); renewSnapLeft = null; }
    return await switchFailed(name, tr('rateLimitCooldown', Math.ceil(cdLeft / 1000)));
  }
  const machineIdHex = await getDeviceMachineId();
  const snap = await listAuthCookies();
  await setCookieTx(name);           // 事务开：从这里到 cookie 写回之间被回收 → 下次启动按缓存补写
  await clearAuthCookies(snap);      // 先清干净，避免旧账户 cookie 混在新会话里
  mark('清空');
  const steamId64 = String(acc.steamId64 || '').trim();

  // 4) 密码 + 令牌完整登录（网页端平台；cookie 由 transfer 写入浏览器）
  // 密码登录是 Steam 判定「新设备」的唯一入口（refresh_token 续期不会新增设备条目），
  // 每走一次就会在账户的已授权设备里多一条，日志留痕便于对账。
  await warn('完整登录 ' + name + '：密码登录会向 Steam 登记一条新的已授权设备');
  let resp;
  let beginSid = '';
  try {
    const lastStep = await getLastTotpStep(name);
    const skipAutoTotp = await accountTotpRejected(name);
    resp = await authWithTimeout(Math.max(1500, budgetLeft(1500)), (signal) => self.SteamAuth.webLogin({
      username: loginNameFor(acc),
      password: String(acc.password || ''),
      sharedSecret: String(acc.sharedSecret || '').trim(),
      machineId: machineIdHex,
      lastTotpStep: lastStep,
      // 等待令牌窗口也要算进这 10 秒预算：装不下就必须让位给手输，而不是等满后被掐断
      deadline: switchDeadline,
      skipAutoTotp,
      onPhase: (label) => mark(label),
      onSession: (s) => { const v = String((s && s.steamid) || '').trim(); if (v) beginSid = v; },
      signal
    }));
  } catch (e) {
    await restoreAuthCookies(snap);
    await persistLoginSid(name, [beginSid]);
    await noteLoginRateLimit(e.message);
    return await switchFailed(name, tr('silentLoginFailedPrefix', classifyLoginError(e.message)));
  }
  mark('登录');
  await persistLoginSid(name, [beginSid, resp && resp.session && resp.session.steamid]);
  // 需要用户手输验证码：先把浏览器恢复成原样，等用户输入后继续同一个会话
  // 令牌码取证（不改行为）：记下「这次用的是哪个 30 秒窗口」，并与上次提交的窗口比对。
  // 机理假设：TOTP 的码一个窗口只能用一次；短时间重复尝试会让扩展重复提交同一个码 → Steam 回 error 88。
  // 只记窗口序号与偏移量，不记码值。
  if (resp && typeof resp.totpStep === 'number') {
    const key = 'totpStep:' + name;
    let prev = null;
    try { prev = (await chrome.storage.session.get([key]))[key]; } catch (e) { /* ignore */ }
    const sameWindow = prev === resp.totpStep;
    try { await chrome.storage.session.set({ [key]: resp.totpStep }); } catch (e) { /* ignore */ }
    if (sameWindow || resp.needCode) {
      await warn('令牌码取证：账户 ' + name + '｜时间窗=' + resp.totpStep +
        (typeof resp.clockOffset === 'number' ? '｜offset=' + resp.clockOffset : '') +
        (sameWindow ? '｜与上次提交是同一个 30 秒窗口（同一个码重复提交，Steam 会判为重复使用而拒绝）' : '｜与上次不是同一个窗口') +
        (resp.needCode ? '｜结果：需要手输（码被拒）' : '｜结果：通过'));
    }
  }
  if (resp && resp.needCode) {
    await restoreAuthCookies(snap);
    if (resp.deferReason === 'budget') {
      // 没提交过码：这是预算问题，不能记成「令牌被拒」，否则下次会白白放弃自动登录
      await warn('令牌窗口预算不足：账户 ' + name + ' 需要等下一个 30 秒窗口才能提交令牌码，超出本次切换预算，已转手输');
    }
    if (resp.codeRejected && !resp.autoSkipped) {
      // 这是本轮必须先说清楚的事：码本身不对，不是网络、不是超时
      const line = '令牌码被拒（error 88 TwoFactorCodeMismatch）：账户 ' + name + ' 保存的 shared_secret 与该账户当前手机令牌不一致' +
        '。处理：重新导出 maFile 导入，或手输手机令牌码';
      await warn(line);
      await setAccountFields(name, { totpRejectedAt: Date.now() });
    } else if (resp.autoSkipped) {
      await warn('令牌码此前已被 Steam 拒绝，本次按标记直接转手输，未提交令牌码：账户 ' + name);
    }
    await setPendingCode(name, resp);
    return { ok: false, needCode: true, codeType: resp.codeType, hint: resp.hint || '', account: name, totpRejected: !!resp.codeRejected };
  }
  if (!resp || !resp.ok) {
    await restoreAuthCookies(snap);
    await noteLoginRateLimit((resp && resp.msg) || '');
    return await switchFailed(name, tr('silentLoginFailedPrefix', classifyLoginError((resp && resp.msg) || tr('sessionNoReturn'))) +
      (refreshNote ? tr('refreshNoteSuffix', refreshNote) : ''));
  }

  await warnPartialTransfers('完整登录 ' + name, resp);
  // 令牌码已被接受、限流也过去了：此前记下的两个标记都作废
  await clearAccountFields(name, ['totpRejectedAt']);
  await clearLoginCooldown();

  // 5) 回读 cookie → 缓存会话 → 校验 → 刷新
  const sidWanted = String(resp.steamID64 || '').trim();
  // 身份只能来自登录应答。退回「读 jar 里的身份」等于拿 jar 和自己比（readBack !== sid 恒假），
  // 而此刻 jar 里可能是别人的账户 —— 那条路会把别人的会话写进这个账户的缓存。
  if (!sidWanted) {
    await restoreAuthCookies(snap);
    return await switchFailed(name, tr('sidMissingAfterLogin'));
  }
  const captured = await captureAuthCookies(sidWanted);   // 只收目标账户的条目
  mark('抓取');
  const sid = sidWanted;
  if (!captured.length || !sid) {
    // 回滚会把 jar 换成切换前的快照，所以核对要在回滚之前做完。
    const audit0 = await auditAuthCookies(sidWanted);
    await warn('登录收尾后没有可用的登录 cookie：逐域核对 ' + auditSummary(audit0) +
      '｜transfer 成功 ' + (resp.transferOk === undefined ? '?' : resp.transferOk) + '/' + (resp.transferTotal === undefined ? '?' : resp.transferTotal) +
      '，失败＝(' + (((resp.failedTransfers || []).join('; ')) || '无') + ')');
    await restoreAuthCookies(snap);
    return await switchFailed(name, tr('noLoginCookiesAfter'));
  }
  // 判据必须是「回读到目标账户」，不是「读到了点什么」。旧代码 `readBack && readBack !== sid`
  // 在回读为空时整条短路（空串是 falsy），于是「只剩一条 help 域 sessionid」也被写成成功。
  const readBack = await extractSteamIdFromCookies();
  if (!readBack || readBack !== sid) {
    await restoreAuthCookies(snap);
    return await switchFailed(name, tr('readbackMismatch', sid, readBack || tr('identityEmpty')));
  }
  const audit = await auditAuthCookies(sid);
  mark('核对');
  if (!audit.hardOk) {
    await warn('登录收尾后部分域没落地：逐域核对 ' + auditSummary(audit));
    await restoreAuthCookies(snap);
    return await switchFailed(name, tr('partialDomains', auditSummary(audit)));
  }
  if (auditNoteworthy(audit)) {
    await warn('完整登录 ' + name + ' 后有域没跟上：' + auditSummary(audit));
  }
  // 登录 cookie 已经在 jar 里了 → 事务结束。此后即使被回收，浏览器也不是「已登出」状态，不需要自愈。
  await clearCookieTx();
  await saveSessionFor(name, {
    cookies: captured, steamId64: sid, updatedAt: Date.now(),
    expiresAt: sessionExpiryFrom(captured) || resp.expiresAt || '',
    refreshToken: resp.refreshToken || (cached && cached.refreshToken) || '',
    renewFailStreak: 0,
    ...(auditNoteworthy(audit) ? { staleDomains: auditSummary(audit) } : {})
  });
  {
    const mt = (resp && resp.mintTiming) || null;
    const ps = (resp && resp.pollStats) || null;
    await warn('完整登录 ' + name + ' 完成（用时 ' + (Date.now() - tSwitch0) + 'ms（换取=' + ((resp && resp.mintPath) || '?') +
      (mt ? '，后台 ' + mt.backendMs + 'ms，页面 ' + mt.pageMs + 'ms' : '') +
      (ps ? '，令牌轮询 ' + ps.polls + ' 次，' + ps.hitMs + 'ms 命中，interval=' + ps.interval + (ps.rateLimited ? '，被限流退避' : '') : '') +
      (ph.length ? '，相位 ' + ph.join(' / ') : '') + '）');
  }
  await persistSteamId(name, sid);
  if (typeof resp.clockOffset === 'number') await saveClockOffset(resp.clockOffset);
  try { await chrome.action.setBadgeText({ text: '' }); } catch (e) { /* 完整登录成功也要清掉 ! 角标 */ }
  // cookie 已逐域核对过身份（auditAuthCookies.hardOk + 回读），这里直接落 ok。
  // 不再有「后台校验登录态」这一层：页面上是不是真的登进去了，用户自己看得见。
  await markSwitch(name, 'ok');
  markSwitchReloaded(name, activateAndRefresh());
  return { ok: true, account: name, silent: true, via: 'full_login', refreshed: true, verified: null };
  } catch (e) {
    // 这个函数以前用 finally 关临时标签，现在登录在后台跑、不需要标签了
    throw e;
  } finally {
    switchDeadline = 0;
  }
}

async function activateAndRefresh() {
  // 只刷新已打开的 Steam 页面，绝不切换/聚焦标签页（避免抢走焦点、破坏用户正在做的事）
  await refreshSteamTabs();
}

// 浏览器启动后按缓存补写登录 cookie（会话 cookie 或用户清了 cookie 时用得上）。
// 只在「当前完全没有登录 cookie」时补，且只在启动时调用：
// 用户手动登出、或手动登录成别的账户时，这里一律不插手，绝不把登录态改回 activeAccount。
async function ensureActiveCookies() {
  return await withCookieLock(async () => {
  try {
    const { settings, sessions, activeAccount } = await chrome.storage.local.get(['settings', 'sessions', 'activeAccount']);
    if (!activeAccount) return false;
    const merged = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    if (merged.restoreSessionOnStartup === false) return false;
    const s = (sessions || {})[activeAccount];
    // 被手动退出作废的会话：写回只会得到「看起来已登录、实际是死会话」的 jar。
    if (s && Number(s.revokedAt || 0) > 0) {
      await warn('启动恢复跳过：' + activeAccount + ' 的登录态已被手动退出作废');
      return false;
    }
    if (!s || !Array.isArray(s.cookies) || !s.cookies.length) return false;
    // 缓存会话已过期就别写：写进去只会得到一个「看起来已登录、实际是死会话」的 jar
    // （弹窗还会把它标成「当前」，随后确认等操作全部失败）。
    const expSec = Number(s.expiresAt || 0);
    if (expSec && expSec <= nowSec()) {
      await warn('启动恢复跳过：' + activeAccount + ' 的缓存会话已过期（写回也只会是死会话）');
      return false;
    }
    const sid = await extractSteamIdFromCookies();
    // 有登录态也要分清是谁：别的账户（用户自己登的）→ 绝不插手；正是本账户但只剩部分域
    // → 继续往下补写。旧代码只要读到任意 sid 就 return true，半登录永远修不回来。
    if (sid && (sid !== String(s.steamId64 || '').trim() || await allAuthCookiesMatch(sid))) return true;
    // 缓存里没有本账户的 steamLoginSecure 时，写回 jar 只会得到「看起来已登录、实际是死会话」
    // —— 1.0.3 拖在缓存里的那条污染快照就是这种形状（只有 sessionid@help）。
    const want = String(s.steamId64 || '').trim();
    const ownLogin = (s.cookies || []).filter((c) => c && typeof c === 'object'
      && c.name === 'steamLoginSecure' && authCookieSid(c) === want);
    if (!ownLogin.length) {
      await warn('启动恢复跳过：' + activeAccount + ' 的缓存里没有本账户的登录 cookie（只有 sessionid 不足以登录）');
      return false;
    }
    const failed = await applyCookies(s.cookies, s.expiresAt);
    if (failed.length) {
      await warn('启动恢复：写回登录 cookie 有 ' + failed.length + ' 项失败：' + failed.join('; '));
      return false;
    }
    // 写完还要回读核对：写进 jar 不等于写对了身份（这是本次事故的核心教训）
    const audit = await auditAuthCookies(want);
    if (!audit.hardOk) {
      await warn('启动恢复：写回后有域没对上（' + auditSummary(audit) + '）');
      return false;
    }
    return true;
  } catch (e) { return false; }
  });
}

// ---------- 登录直接在后台执行（1.0.3）----------
// 后台本来就 importScripts 了 auth.js，`self.SteamAuth` 一直可用。以前要把登录「外包」给
// 一个 Steam 页面，是因为以为 Set-Cookie 必须由页面上下文产生 —— 真机实验证明：
// 后台 SW 自己 fetch，响应的 Set-Cookie 会被浏览器正常落盘（steamCountry 实测写入成功），
// 而且 Steam 的登录 API 也接受来自扩展 SW 的请求（x-eresult: 1）。
// 于是整条「临时开标签 + 等页面就绪 + 注入脚本 + 消息超时 + CANCEL_LOGIN」的依赖都可以去掉，
// 切换不再需要任何 Steam 页面，也省掉 1.1~1.6 秒的页面加载。

async function authWithTimeout(timeoutMs, fn) {
  const ctrl = new AbortController();
  // 到点不是用户取消：把原因挂在 signal.reason 上，底层抛错时就带着它，而不是一句「登录已取消」
  const timer = setTimeout(() => {
    try { ctrl.abort(new Error(tr('waitLimitAbort', Math.round(timeoutMs / 1000)))); } catch (e) { /* ignore */ }
  }, timeoutMs);
  try { return await fn(ctrl.signal); } finally { clearTimeout(timer); }
}

// ---------- 「当前账户」以浏览器真实登录态为准（1.0.2） ----------
// 背景：activeAccount 记的是「扩展上次切换成了谁」，但历史代码把它当成「浏览器现在登录着谁」用。
// 用户手动退出 / 手动登录成别的账户（尤其是没收录进插件的账户）之后它就是错的，后果：
//   1) 弹窗把错误的账户标成「当前」；
//   2) 「确认」前的判断认为不用切换，后台却按真实 cookie 拒绝 → 用户点确认永远失败；
//   3) 自动续期按 isActive 把旧账户的 cookie 写回浏览器，把用户手动登录的账户悄悄顶掉。
// 现在统一以 cookie 里的真实身份为准；扩展自己动 cookie 的流程里一律不插手。
const OBSERVED_SID_KEY = 'authObservedSid';

async function cookieTxInFlight() {
  try { return !!(await chrome.storage.session.get([COOKIE_TX_KEY]))[COOKIE_TX_KEY]; } catch (e) { return false; }
}
// 扩展正在自己动 cookie 的几个流程：这些期间 cookie 变化事件必须忽略，否则会和切换/续期打架。
// 以「是否持有 cookie 锁」为主判据（结构性、不会漏），switchInFlight 用于覆盖「已发起但还没拿到锁」的窗口。
function extensionOwnsCookies() {
  return cookieLockDepth > 0 || !!switchInFlight;
}
function nameForSteamId(accounts, sid) {
  if (!sid) return '';
  const hit = (accounts || []).find((a) => String(a.steamId64 || a.steamId || a.steamid || '').trim() === sid);
  return hit ? accountNameFor(hit) : '';
}
// 对账：读真实 cookie → 已收录账户就接管为当前；未收录账户 / 已登出则**不动** activeAccount
// （它是「启动时恢复登录态」的意图，不能因为用户手动登出就被清掉）。
// 所有 steamLoginSecure 都必须属于同一个账户，才算「浏览器确实登录在这个账户上」
async function allAuthCookiesMatch(sid) {
  const target = String(sid || '').trim();
  if (!target) return false;
  let cookies = [];
  try { cookies = await captureAuthCookies(); } catch (e) { return false; }
  const logins = (cookies || []).filter((c) => c && c.name === 'steamLoginSecure');
  if (!logins.length) return false;
  return logins.every((c) => {
    try { return decodeURIComponent(String(c.value || '')).split('||')[0] === target; } catch (e) { return false; }
  });
}

// 一次整读同时回答三问：当前账户是谁、社区域是否同一账户、所有域是否同一账户。
// 与 extractSteamIdFromCookies + communityHasLogin + allAuthCookiesMatch 的判据逐条对齐。
async function probeJarIdentity(sidWant) {
  const want = String(sidWant || '').trim();
  let cookies = [];
  let jar = null;
  try { const d = await captureAuthCookiesDetailed(); cookies = d.paired; jar = d.jar; } catch (e) { cookies = []; }
  const logins = (cookies || []).filter(function (c) { return c && c.name === 'steamLoginSecure'; });
  const sidOf = function (c) { return String(authCookieSid(c) || ''); };
  const hostOf = function (c) { return String((c && c.domain) || '').replace(/^\./, ''); };
  const now = nowSec();
  // 与 extractSteamIdFromCookies 同一条过期判据：只有拿到数字型 exp 且已过期才算死。
  const live = function (c) {
    const exp = steamLoginTokenExp(c.value);
    return !(typeof exp === 'number' && exp <= now);
  };
  const freshAt = function (host) {
    const hit = logins.find(function (c) { return hostOf(c) === host && live(c); });
    return hit ? sidOf(hit) : '';
  };
  const community = logins.find(function (c) { return hostOf(c) === 'steamcommunity.com'; });
  return {
    cur: freshAt('store.steampowered.com') || freshAt('steamcommunity.com'),
    communityMatch: !!community && (!want || sidOf(community) === want),
    allMatch: !!want && logins.length > 0 && logins.every(function (c) { return sidOf(c) === want; }),
    filled: auditFromCaptured(cookies, want).hardOk,
    jar
  };
}

async function reconcileFromCookies(reason) {
  if (await cookieTxInFlight()) return null;
  const sid = await extractSteamIdFromCookies();
  const { accounts, activeAccount } = await chrome.storage.local.get(['accounts', 'activeAccount']);
  const name = nameForSteamId(accounts, sid);
  const prev = String(activeAccount || '');
  let changed = false;
  if (name && name !== prev) {
    await chrome.storage.local.set({ activeAccount: name });
    changed = true;
    await warn((reason || '检测到登录账户变化') + '：浏览器实际登录的是 ' + name + '（' + sid + '），已接管为当前账户');
  }
  refreshActionIcon().catch(() => {});
  return { sid, name, prev, changed, external: !!sid && !name };
}
// cookie 变化 → 发现「用户手动登录 / 手动退出」。只认身份 cookie，且只在身份真的变了时才动页面。
let authChangeChain = Promise.resolve();
async function onAuthCookiesChanged() {
  // 扩展自己在动 cookie 时先等它忙完，而不是把这次变化丢掉 —— 丢事件意味着
  // 「刚好在自动续期窗口里手动登录」不会被接管、标签页也不会刷新。
  // 有界等待：实在等不到（比如用户正好在切换）就放弃，交给下次事件或打开弹窗时的惰性对账。
  for (let i = 0; i < 20 && extensionOwnsCookies(); i++) await sleep(200);
  if (extensionOwnsCookies()) return;
  const r = await reconcileFromCookies('检测到登录 cookie 被改动');
  if (!r) return;   // 扩展自己写的（事务进行中）
  let last = '';
  try { last = String((await chrome.storage.session.get([OBSERVED_SID_KEY]))[OBSERVED_SID_KEY] || ''); } catch (e) { /* ignore */ }
  if (r.sid === last) return;   // 同一账户换 token：身份没变，什么都不做（否则会无谓刷页面）
  try { await chrome.storage.session.set({ [OBSERVED_SID_KEY]: r.sid }); } catch (e) { /* ignore */ }
  if (!last && !r.sid) return;  // 一直是未登录
  // 手动退出：Steam 只把服务端会话作废，本地缓存的令牌过期时间还在。记下这一笔，
  // 否则下次切换会把这条死会话重放回去（弹窗报成功、页面仍是未登录）。
  if (!r.sid && last && !(await localLogoutRecent())) {
    const st = await chrome.storage.local.get(['accounts', 'sessions']);
    const nm = nameForSteamId((st && st.accounts) || [], last);
    const ss = (st && st.sessions) || {};
    if (nm && ss[nm]) {
      ss[nm] = Object.assign({}, ss[nm], { revokedAt: Date.now() });
      await chrome.storage.local.set({ sessions: ss });
      await warn(nm + ' 的登录 cookie 被手动清掉，缓存的会话已作废（下次切换会重新领取登录态）');
    }
  }
  await warn('检测到浏览器登录身份变化：' + (last || '(未登录)') + ' → ' + (r.sid || '(未登录)') + '，已刷新已打开的 Steam 页面');
  await refreshSteamTabs();     // 尊重「切换后刷新 Steam 页面」开关
}

// ---------- 交易确认 ----------
// 单条确认请求的超时（毫秒）。请求挂死时中止并记失败，不拖住整批。
let CONFIRM_REQUEST_TIMEOUT_MS = 15000;
async function backgroundConfirm(account, listOnly, items, cancel, onProgress) {
  const steamId64 = String(account.steamId64 || account.steamId || account.steamid || '').trim();
  const identity = String(account.identitySecret || '').trim();
  if (!steamId64 || !identity) return { ok: false, msg: tr('confirmMissingCreds') };
  const device = await self.SteamCrypto.deviceId(steamId64);
  let targets = null;
  if (!listOnly) {
    if (!Array.isArray(items) || !items.length) return { ok: false, msg: tr('confirmNoItems') };
    // 弹窗已经持有列表里的 id 与 nonce：直接沿用，省掉一次 getlist 往返。
    // 只要有任一条缺 nonce，仍按原路重新拉列表核对。
    const hasAllNonces = items.every((i) => i && i.id != null && String(i.id) !== '' && typeof i.key === 'string' && i.key.length > 0);
    if (hasAllNonces) targets = items.map((i) => ({ id: String(i.id), key: i.key }));
  }
  if (!targets) {
    const time = nowSec() + (await getClockOffset());
    const listKey = await self.SteamCrypto.confirmationKey(identity, time, 'list');
    const listUrl = 'https://steamcommunity.com/mobileconf/getlist?p=' + encodeURIComponent(device) +
      '&a=' + encodeURIComponent(steamId64) + '&k=' + encodeURIComponent(listKey) + '&t=' + time + '&m=react&tag=list';
    let data;
    try {
      const res = await fetch(listUrl, { credentials: 'include' });
      if (!res.ok) return { ok: false, msg: tr('confirmLoadListHttp', res.status) };
      data = await res.json();
    } catch (e) {
      return { ok: false, msg: tr('confirmLoadListFailedWith', e.message) };
    }
    if (!data || !data.success) {
      return { ok: false, needAuth: !!(data && data.needauth), msg: (data && (data.message || data.detail)) || tr('confirmLoadListFailed') };
    }
    const confs = (data.conf || []).map((c) => ({
      id: c.id, key: c.nonce, creator: c.creator_id, type: c.type, typeName: c.type_name || '',
      headline: c.headline || '', sending: (c.summary || [])[0] || '', receiving: (c.summary || [])[1] || '',
      kind: classifyConfirmation(c.type_name, c.headline)
    }));
    if (listOnly) return { ok: true, listOnly: true, count: confs.length, confirmations: confs };
    const ids = new Set(items.map((i) => String(i.id)));
    targets = confs.filter((c) => ids.has(String(c.id)));
    if (targets.length === 0) return { ok: true, count: 0, accepted: 0, results: [], msg: tr('confirmItemsGone') };
  }
  const op = cancel ? 'cancel' : 'allow';
  const tag = cancel ? 'cancel' : 'allow';
  const clockOffset = await getClockOffset();
  const startedAt = Date.now();
  const results = [];
  let lastTime = 0;
  const report = typeof onProgress === 'function' ? onProgress : null;
  let doneCount = 0;
  let acceptedCount = 0;
  let waveCount = 0;
  let slowestMs = 0;
  const sendProgress = () => {
    if (!report) return;
    try { report(doneCount, targets.length, acceptedCount); } catch (e) { /* 进度回调失败不影响确认 */ }
  };
  // 整批只导入一次 HMAC 密钥，每条只做签名。
  const signConfirm = self.SteamCrypto.confirmationKeySigner(identity);

  // 确认 key 由 (identity_secret, time, tag) 派生：同一 t/k 只能用于一次提交
  // （2026-11 真机：一次允许 5 条只成功 1 条）。每条必须用自己的 t。
  // Steam 接受时间窗口内的未来时间戳且并发提交互不干扰（2026-12-21 真机：超前 300 秒被接受、600 秒被拒，边界取 240 秒留余量），
  // 因此按秒递增为每条分配独立 t 后分波并发提交，不再逐条等整秒；单条使用当前秒。
  // 单波可用的时间戳不超过当前时间 + CONFIRM_AHEAD_MAX；超出窗口时等窗口推进。
  // 并发提交失败的条目回退到逐秒模式各重试一次。
  const CONFIRM_AHEAD_MAX = 240;
  const CONFIRM_CONCURRENCY = 16;

  async function postConfirm(c, actTime) {
    const key = await signConfirm(actTime, tag);
    const form = new URLSearchParams({ op, cid: c.id, ck: c.key, p: device, a: steamId64, k: key, t: String(actTime), m: 'react', tag });
    const started = Date.now();
    // 单条超时：请求挂住时不拖住整批。超时的请求可能已被 Steam 处理，不进入回退重试。
    const ctrl = new AbortController();
    const timeoutMs = (typeof CONFIRM_REQUEST_TIMEOUT_MS === 'number' && CONFIRM_REQUEST_TIMEOUT_MS > 0) ? CONFIRM_REQUEST_TIMEOUT_MS : 15000;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch (e) { /* ignore */ } }, timeoutMs);
    try {
      const r = await fetch('https://steamcommunity.com/mobileconf/ajaxop', {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form.toString(),
        signal: ctrl.signal
      });
      let j = null;
      try { j = await r.json(); } catch (e) { j = null; }
      return { id: c.id, ok: !!(j && j.success), message: confirmFailNote(j, r) };
    } catch (e) {
      if (timedOut) return { id: c.id, ok: false, timeout: true, message: tr('confirmTimeout') };
      return { id: c.id, ok: false, message: 'fetch: ' + e.message };
    } finally {
      clearTimeout(timer);
      const ms = Date.now() - started;
      if (ms > slowestMs) slowestMs = ms;
    }
  }

  let idx = 0;
  while (idx < targets.length) {
    let now = nowSec() + clockOffset;
    let next = Math.max(now, lastTime + 1);
    while (next > now + CONFIRM_AHEAD_MAX) {
      await sleep(Math.max(50, (next - CONFIRM_AHEAD_MAX - now) * 1000 + 20));
      now = nowSec() + clockOffset;
      next = Math.max(now, lastTime + 1);
    }
    const room = Math.max(1, now + CONFIRM_AHEAD_MAX - next + 1);
    const n = Math.min(targets.length - idx, room);
    const wave = targets.slice(idx, idx + n);
    const waveRes = new Array(wave.length);
    let cursor = 0;
    waveCount += 1;
    const worker = async () => {
      while (cursor < wave.length) {
        const j = cursor++;
        const rr = await postConfirm(wave[j], next + j);
        waveRes[j] = rr;
        doneCount += 1;
        if (rr && rr.ok) acceptedCount += 1;
        sendProgress();
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONFIRM_CONCURRENCY, wave.length) }, () => worker()));
    for (const rr of waveRes) results.push(rr);
    lastTime = next + n - 1;
    idx += n;
  }

  for (let i = 0; i < results.length; i++) {
    if (results[i].ok || results[i].timeout) continue;
    let actTime = nowSec() + clockOffset;
    for (let w = 0; w < 70 && actTime <= lastTime; w++) {
      await sleep(Math.max(50, (lastTime + 1 - actTime) * 1000 + 20));
      actTime = nowSec() + clockOffset;
    }
    if (actTime <= lastTime) actTime = lastTime + 1;
    lastTime = actTime;
    results[i] = await postConfirm(targets[i], actTime);
    if (results[i] && results[i].ok) acceptedCount += 1;
    sendProgress();
  }

  const okCount = results.filter((x) => x.ok).length;
  if (results.length > 1 || okCount !== results.length) {
    // 不等待写盘：诊断日志由 diagChain 串行落盘，不占用结果返回时间。
    warn('确认' + (cancel ? '拒绝' : '允许') + '：共 ' + targets.length + ' 条，成功 ' + okCount + ' 条，耗时 ' +
      Math.round((Date.now() - startedAt) / 1000) + ' 秒，' + waveCount + ' 波，最慢单条 ' + slowestMs + 'ms' + confirmFailSummary(results));
  }
  return { ok: okCount === targets.length, count: targets.length, accepted: okCount, results };
}

// 失败条目的可读原因：Steam 有时只回 {"success":false}（HTTP 200 且没有 message），
// 早前这种情形会把空串当原因，弹窗显示成「部分失败（成功 1/5）：；」。
function confirmFailNote(j, r) {
  const msg = (j && (j.message || j.detail)) || '';
  if (msg) return String(msg);
  if (!r || !r.ok) return 'HTTP ' + ((r && r.status) || '?');
  return tr('confirmNotAcceptedNoReason', r.status);
}

// 批量失败摘要：同样原因只列一次，避免诊断日志被重复文案淹掉。
function confirmFailSummary(results) {
  const bad = results.filter((x) => !x.ok);
  if (!bad.length) return '';
  const seen = [];
  for (const b of bad) {
    const m = b.message || tr('unknownReason');
    if (seen.indexOf(m) < 0) seen.push(m);
  }
  return tr('confirmFailSummary', bad.length, seen.join(semiSep()));
}

function classifyConfirmation(typeName, headline) {
  const t = String(typeName || '') + ' ' + String(headline || '');
  if (/trade|交易/i.test(t)) return 'trade';
  if (/market|listing|上架/i.test(t)) return 'market';
  if (/login|phone|email|account|登录|手机|邮箱|账户|密码/i.test(t)) return 'account';
  return 'other';
}

// 确认/交易前是否需要强制刷新页面：只有「最近一次切换就是这个账户」且「那次切换没有确实刷过页面」时才需要。
// reloaded 为 null（刷新还在进行中/状态丢失）时也按「需要刷」处理，宁可多刷一次，也不要拿旧账户的页面去确认。
async function needsForcedReloadBeforeConfirm(name) {
  try {
    const st = await chrome.storage.local.get(['switchCheck']);
    const c = st && st.switchCheck;
    if (!c || c.name !== name) return false;
    if (Date.now() - Number(c.switchedAt || 0) > CONFIRM_FRESH_MS) return false;
    return c.reloaded !== true;
  } catch (e) { return false; }
}

// 社区域同源确认：不劫持用户正在浏览的标签页（只在社区根页面上复用，否则另开后台标签并在用完后关闭）
async function confirmAccountTab(name, listOnly, items, cancel) {
  const { accounts } = await getState();
  const acc = accounts.find((a) => accountNameFor(a) === name);
  if (!acc) return { ok: false, msg: tr('accountNotFound', name) };
  const steamId64 = String(acc.steamId64 || acc.steamId || acc.steamid || '').trim();
  const identity = String(acc.identitySecret || '').trim();
  if (!steamId64 || !identity) return { ok: false, msg: tr('confirmMissingCreds') };

  const communityUrl = 'https://steamcommunity.com/';
  const tabs = await chrome.tabs.query({});
  const reusable = tabs.find((t) => t.url && /^https:\/\/steamcommunity\.com\/?$/i.test(t.url));
  let tabId = null;
  let opened = false;
  if (reusable) tabId = reusable.id;
  else {
    const t = await chrome.tabs.create({ url: communityUrl, active: false });
    tabId = t.id;
    opened = true;
  }
  try {
    if (!(await ensureContentScript(tabId, false))) return { ok: false, msg: tr('communityNotReadyRetrySwitch') };
    // 涉及确认/交易时，如果刚切换过、而当时按设置并没有刷新页面（页面 DOM 还停在上一个账户），
    // 就强制刷一次这一个标签页——不依赖用户的「切换后刷新 Steam 页面」开关。
    if (await needsForcedReloadBeforeConfirm(name)) {
      await reloadTabAsGet(tabId, communityUrl);
      await sleep(400);
      if (!(await ensureContentScript(tabId, false))) return { ok: false, msg: tr('communityNotReadyRetry') };
    }
    const accountPayload = { steamId64, identitySecret: identity, clockOffset: await getClockOffset() };
    const sendMsg = () => sendToTab(tabId, {
      type: 'CONFIRM', account: accountPayload, listOnly: !!listOnly,
      items: items || undefined, cancel: !!cancel
    }, 60000);
    let resp;
    try { resp = await sendMsg(); } catch (e) { return { ok: false, msg: tr('confirmFailedWith', e.message) }; }
    if (resp && resp.navigating) {
      await chrome.tabs.update(tabId, { url: communityUrl });
      if (!(await ensureContentScript(tabId, false))) return { ok: false, msg: tr('communityNotReadyRetry') };
      try { resp = await sendMsg(); } catch (e) { return { ok: false, msg: tr('confirmFailedWith', e.message) }; }
    }
    return resp || { ok: false, msg: tr('noResponse') };
  } finally {
    if (opened) { try { await chrome.tabs.remove(tabId); } catch (e) { /* ignore */ } }
  }
}

// 纯插件确认：后台直连 → 社区域内容脚本同源（后台直连 needAuth 时必须继续走兜底）
async function confirmAccount(name, listOnly, items, cancel, onProgress) {
  const { accounts } = await getState();
  const acc = accounts.find((a) => accountNameFor(a) === name);
  if (!acc) return { ok: false, msg: tr('accountNotFound', name) };

  const acctSteamId = String(acc.steamId64 || acc.steamId || acc.steamid || '').trim();
  const activeSteamId = await extractSteamIdFromCookies();
  if (!acctSteamId || !activeSteamId || acctSteamId !== activeSteamId) {
    return { ok: false, msg: tr('switchToBeforeConfirm', name) };
  }

  const r = await backgroundConfirm(acc, listOnly, items, cancel, onProgress);
  if (r.ok || r.listOnly) return r;

  // 后台直连失败（含 needAuth：SW 跨站请求可能带不上 Steam 自身写入的 cookie）→ 同源兜底
  // 兜底路径拿不到逐条进度：先复位进度显示，等整批返回后直接展示结果。
  if (typeof onProgress === 'function') { try { onProgress(-1, 0, 0); } catch (e) { /* ignore */ } }
  const fallback = await confirmAccountTab(name, listOnly, items, cancel);
  if (fallback && (fallback.ok || fallback.listOnly)) return fallback;
  return {
    ok: false,
    msg: (fallback && fallback.msg) ? tr('fallbackConfirmFailed', fallback.msg, r.msg || tr('unknown')) : (r.msg || tr('confirmFailed'))
  };
}

// ---------- 工具栏图标 ----------
// 浏览器真实登录哪个账户就显示哪个账户的头像；未登录、未收录账户、没有头像或头像拉取失败都回退 Steam 图标。
const ACTION_ICON_FALLBACK = { 16: 'icons/steam16.png', 32: 'icons/steam32.png' };
const ACTION_ICON_SIZES = [16, 32];
const ACTION_ICON_CACHE_MAX = 16;
const actionIconCache = new Map();
const actionIconInFlight = new Map();
let actionIconSeq = 0;

function actionIconTarget(acc) {
  const url = String((acc && acc.avatar) || '').trim();
  if (!/^https:\/\//i.test(url)) return { avatarUrl: '' };
  return { avatarUrl: url };
}

async function currentActionIconAccount() {
  let sid = '';
  try { sid = String(await extractSteamIdFromCookies() || '').trim(); } catch (e) { return null; }
  if (!sid) return null;
  const { accounts } = await chrome.storage.local.get(['accounts']);
  return (accounts || []).find((a) => String(a.steamId64 || a.steamId || a.steamid || '').trim() === sid) || null;
}

function actionIconBitmaps(url) {
  const cached = actionIconCache.get(url);
  if (cached) return Promise.resolve(cached);
  const running = actionIconInFlight.get(url);
  if (running) return running;
  const p = (async () => {
    const resp = await fetch(url, { cache: 'force-cache' });
    if (!resp || !resp.ok) throw new Error('HTTP ' + (resp ? resp.status : '?'));
    const bmp = await createImageBitmap(await resp.blob());
    const side = Math.min(bmp.width, bmp.height);
    const out = {};
    for (const size of ACTION_ICON_SIZES) {
      const canvas = new OffscreenCanvas(size, size);
      const g = canvas.getContext('2d');
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = 'high';
      g.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
      out[size] = g.getImageData(0, 0, size, size);
    }
    if (typeof bmp.close === 'function') bmp.close();
    if (actionIconCache.size >= ACTION_ICON_CACHE_MAX) actionIconCache.delete(actionIconCache.keys().next().value);
    actionIconCache.set(url, out);
    return out;
  })();
  actionIconInFlight.set(url, p);
  p.then(() => actionIconInFlight.delete(url), () => actionIconInFlight.delete(url));
  return p;
}

async function refreshActionIcon() {
  const seq = ++actionIconSeq;
  const stale = () => seq !== actionIconSeq;
  let target = { avatarUrl: '' };
  try {
    target = actionIconTarget(await currentActionIconAccount());
    if (target.avatarUrl) {
      const data = await actionIconBitmaps(target.avatarUrl);
      if (stale()) return { ok: false, stale: true };
      await chrome.action.setIcon({ imageData: data });
      return { ok: true, avatar: true };
    }
  } catch (e) { /* 头像拉取或解码失败 → 回退 Steam 图标 */ }
  if (stale()) return { ok: false, stale: true };
  try { await chrome.action.setIcon({ path: ACTION_ICON_FALLBACK }); } catch (e) { /* ignore */ }
  return { ok: true, avatar: false };
}
// ---------- 生命周期 ----------
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') await seedDefaults();
  await syncLogoutRules();
  refreshActionIcon().catch(() => {});
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureActiveCookies();   // 浏览器重启后 cookie 可能没了，先从缓存补回来
  await syncLogoutRules();
  refreshActionIcon().catch(() => {});
});

// 切换成功、退出登录、清空数据、头像回填都会改动 activeAccount 或 accounts，图标跟着重算。
if (chrome.storage && chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes) return;
    if (!changes.activeAccount && !changes.accounts) return;
    refreshActionIcon().catch(() => {});
  });
}

// 用户手动登录 / 手动退出：Steam 会改写 steamLoginSecure，靠它把「当前账户」对上。
// cookies 权限本来就有，onChanged 不需要额外权限。
// 部分移动端浏览器只提供 cookies 读写，不提供 onChanged：此时跳过这项监听，不能让整个后台启动失败。
if (chrome.cookies && chrome.cookies.onChanged && typeof chrome.cookies.onChanged.addListener === 'function') {
  chrome.cookies.onChanged.addListener((info) => {
    const c = info && info.cookie;
    if (!c || c.name !== 'steamLoginSecure') return;
    const dom = String(c.domain || '').replace(/^\./, '').toLowerCase();
    if (!/(^|\.)steampowered\.com$/.test(dom) && !/(^|\.)steamcommunity\.com$/.test(dom)) return;
    authChangeChain = authChangeChain.then(() => onAuthCookiesChanged()).catch(() => {});
  });
}

// ---------- 确认进度 ----------
// 弹窗等待整批结果期间用长连接接收已完成条数；端口断开（弹窗关闭）即从集合移除。
const confirmProgressPorts = new Set();
if (chrome.runtime && chrome.runtime.onConnect && typeof chrome.runtime.onConnect.addListener === 'function') {
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== 'confirm-progress') return;
    confirmProgressPorts.add(port);
    try {
      port.onDisconnect.addListener(() => { confirmProgressPorts.delete(port); });
    } catch (e) { confirmProgressPorts.delete(port); }
  });
}
function broadcastConfirmProgress(cancel, done, total, accepted) {
  if (!confirmProgressPorts.size) return;
  const msg = { type: 'CONFIRM_PROGRESS', cancel: !!cancel, done: Number(done) || 0, total: Number(total) || 0, accepted: Number(accepted) || 0 };
  for (const port of Array.from(confirmProgressPorts)) {
    try { port.postMessage(msg); } catch (e) { confirmProgressPorts.delete(port); }
  }
}

// ---------- 消息路由 ----------
function senderAllowed(sender) {
  try { return !!sender && sender.id === chrome.runtime.id; } catch (e) { return false; }
}
function isExtensionPage(sender) {
  // url 是扩展页面/扩展 SW 的地址；origin 作为兜底信号（内容脚本的 origin 是页面源，不会命中）
  if (!sender) return false;
  const url = typeof sender.url === 'string' ? sender.url : '';
  const origin = typeof sender.origin === 'string' ? sender.origin : '';
  return url.indexOf('chrome-extension://') === 0 || origin.indexOf('chrome-extension://') === 0;
}

// 内容脚本注入全部 Steam 域；其余 URL 一律不认，免得别的页面借内容脚本名义触发清空。
function isSteamPageSender(sender) {
  if (!sender || !sender.tab) return false;
  return /^https:\/\/([a-z0-9-]+\.)*(steampowered\.com|steamcommunity\.com|steam\.tv)\//.test(String(sender.url || ''));
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!senderAllowed(sender)) return false; // 只接受本扩展的消息
  if (!msg || typeof msg.type !== 'string') return false;
  (async () => {
    if (msg.type === 'GET_STATE') {
      // 和别的入口一致：只认扩展页面。内容脚本的 sender.id 也等于本扩展 id，
      // senderAllowed 拦不住它 —— 少了这一行，页面上任意脚本都能读到账户清单与诊断日志。
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      // 打开弹窗时顺手对账一次：cookie 事件理论上可能漏（例如父域 cookie 没权限读），
      // 这条惰性路径保证「当前」永远是打开弹窗那一刻的真实状态。
      await reconcileFromCookies('打开弹窗时对账');
      const state = await getState();
      const st = await chrome.storage.local.get(['activeAccount', 'lastSwitchIssue', 'diagLog', 'sessions']);
      const pending = await getPendingCode();
      const diag = (st && st.diagLog) || [];
      const observedSteamId = await extractSteamIdFromCookies();
      const sess = st.sessions;
      warmMintExisting();   // 不 await：只是把已打开的 Steam 页面登记为承载页
      sendResponse({
        settings: state.settings,
        activeAccount: st.activeAccount || '',
        // 浏览器真实登录的是谁（'' = 未登录）；observedAccount 为空但有 ID = 未收录账户
        observedSteamId,
        observedAccount: nameForSteamId(state.accounts, observedSteamId),
        // 登录令牌已过期且没有续期凭据的账户名 → 弹窗行内标注
        expiredSessions: expiredSessionNames(sess),
        lastSwitchIssue: st.lastSwitchIssue || null,
        switchCheck: await getSwitchCheck(),
        pendingCode: pending ? { name: pending.name, codeType: pending.codeType, hint: pending.hint } : null,
        // 诊断日志也一并回传（最近 10 条），出问题时不必去翻 SW 控制台
        diagLog: diag.slice(-10),
        accounts: state.accounts.map(publicAccount)
      });
    } else if (msg.type === 'GET_ACCOUNTS_EDIT') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const state = await getState();
      const st = await chrome.storage.local.get(['sessions', 'activeAccount']);
      sendResponse({
        ok: true,
        accounts: state.accounts.map((a) => editableAccount(a, (st && st.sessions) || {})),
        settings: state.settings,
        activeAccount: (st && st.activeAccount) || ''
      });
    } else if (msg.type === 'SAVE_ACCOUNTS') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const { accounts: old } = await getState();
      const byName = {};
      for (const a of old) byName[accountNameFor(a)] = a;
      const next = [];
      const renames = [];
      const dropSession = new Set();   // 换了账户（steamId64 变了）→ 旧会话缓存必须丢
      for (const row of (Array.isArray(msg.accounts) ? msg.accounts : [])) {
        const nm = String(row.name || '').trim();
        if (!nm) continue;
        const orig = String(row.origName || '').trim();
        // 优先按「改名前的名字」找回原记录，改名不丢令牌/密码
        const prev = byName[orig] || byName[nm] || {};
        if (orig && orig !== nm && byName[orig]) renames.push({ from: orig, to: nm });
        const incomingSid = String(row.steamId64 || '').trim();
        const prevSid = String(prev.steamId64 || '').trim();
        const sidChanged = !!incomingSid && !!prevSid && incomingSid !== prevSid;
        if (sidChanged) dropSession.add(nm);
        next.push({
          name: nm,
          // 登录名：改名时保持原样；新账户默认等于名字
          loginName: String(row.loginName || '').trim() || prev.loginName || (prev.name ? accountNameFor(prev) : nm),
          // 设置页没有 ID 输入框，旧快照里的空值不代表用户要清空 → 回落存储里的值
          steamId64: incomingSid || prevSid,
          // 整份 .maFile 原样留底（清除令牌时连它一起清，否则密钥还躺在里面）
          maFile: row.clearToken ? undefined : ((row.maFile && typeof row.maFile === 'object') ? row.maFile : (prev.maFile || undefined)),
          personaName: prev.personaName || '',
          avatar: prev.avatar || '',
          // 行内带了新令牌（上传 .maFile 后点保存）就用新令牌，否则保留原来的
          sharedSecret: row.clearToken ? '' : (String(row.sharedSecret || '').trim() || prev.sharedSecret || ''),
          identitySecret: row.clearToken ? '' : (String(row.identitySecret || '').trim() || prev.identitySecret || ''),
          refreshToken: (row.clearToken || sidChanged) ? '' : (prev.refreshToken || ''),
          // 只有真的重新输入了密码才覆盖，否则保留原密码
          password: (typeof row.password === 'string' && row.password.length) ? row.password : (prev.password || ''),
          // 令牌标记与资料时间戳不是可编辑字段：整份覆盖会把它们丢掉。
          // 只有真换了令牌（粘贴了新密钥或点了清除令牌）才清掉旧标记。
          totpRejectedAt: (row.clearToken || (String(row.sharedSecret || '').trim() && String(row.sharedSecret || '').trim() !== String(prev.sharedSecret || '').trim())) ? undefined : (prev.totpRejectedAt || undefined),
          profileAt: prev.profileAt || undefined
        });
      }
      const keep = new Set(next.map((a) => a.name));
      // 服务端也要拦重名：UI 校验可以被绕过（导入备份/直接写 storage），
      // 重名会让 accounts.find(name) 只认第一个 → 切换可能切到错账户。
      const dupName = next.map((a) => a.name).find((n, i, arr) => arr.indexOf(n) !== i);
      if (dupName) return sendResponse({ ok: false, msg: tr('dupAccountServer', dupName) });
      const st = await chrome.storage.local.get(['sessions', 'activeAccount']);
      const sessions = (st && st.sessions) || {};
      let sessionsChanged = false;
      // 改名：把会话缓存迁移到新名字，保留「秒登」缓存
      for (const { from, to } of renames) {
        if (sessions[from] && !sessions[to]) { sessions[to] = sessions[from]; sessionsChanged = true; }
      }
      for (const nm of Object.keys(sessions)) {
        if (!keep.has(nm)) { delete sessions[nm]; sessionsChanged = true; }
      }
      // 换了账户（steamId64 变了）→ 丢掉旧会话缓存，避免拿上一个账户的凭据去续期
      for (const nm of dropSession) {
        if (sessions[nm]) { delete sessions[nm]; sessionsChanged = true; }
      }
      const patch = { accounts: next };
      if (sessionsChanged) patch.sessions = sessions;
      if (st.activeAccount && !keep.has(st.activeAccount)) {
        const renamed = renames.find((r) => r.from === st.activeAccount);
        patch.activeAccount = renamed ? renamed.to : '';
      }
      await chrome.storage.local.set(patch);
      sendResponse({ ok: true, accounts: next.map(publicAccount) });
    } else if (msg.type === 'SUBMIT_CODE') {
      // 用户手输了手机令牌码 / 邮箱验证码 → 继续同一个登录会话（写 cookie，要拿串行锁）
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const out = await withCookieLock(async () => {
        const pending = await getPendingCode(msg.name);
        if (!pending) return await switchFailed(msg.name, tr('codeSessionExpired'));
        {
        const snap = await listAuthCookies();
        await setCookieTx(msg.name);   // 事务开：输码登录同样要「清空 → 走一轮网络」
        await clearAuthCookies(snap);
        let resp;
        try {
                    resp = await authWithTimeout(15000, (signal) => self.SteamAuth.submitGuardCode(pending.session, msg.code, pending.codeType, signal));
        } catch (e) {
          await restoreAuthCookies(snap);
          return await switchFailed(msg.name, tr('submitCodeFailed', e.message));
        }
        if (!resp || !resp.ok) {
          await restoreAuthCookies(snap);
          // 码错了可以继续在同一个会话里重试，所以不清 pending
          // 码错了可以继续在同一个会话里重试，所以不清 pending；但失败原因必须留痕
          // 输码失败同样可能是限流，别只报错不记冷却
          await noteLoginRateLimit((resp && resp.msg) || '');
          return Object.assign(await switchFailed(msg.name, classifyLoginError((resp && resp.msg) || tr('codeVerifyFailed'))), { retryable: true });
        }
        await warnPartialTransfers('输码登录 ' + msg.name, resp);
        const sidWanted2 = String(resp.steamID64 || '').trim();
        if (!sidWanted2) {
          await restoreAuthCookies(snap);
          return await switchFailed(msg.name, tr('codeLoginSidMissing'));
        }
        const captured = await captureAuthCookies(sidWanted2);
        const sid = sidWanted2;
        if (!captured.length) {
          await restoreAuthCookies(snap);
          return await switchFailed(msg.name, tr('noLoginCookiesAfterCode'));
        }
        // 与 silentSwitch 同款收尾校验：声称成功但 jar 里其实是别人的账户（或压根是空的），绝不能置为当前
        const readBack = await extractSteamIdFromCookies();
        if (!readBack || readBack !== sid) {
          await restoreAuthCookies(snap);
          return await switchFailed(msg.name, tr('readbackMismatch', sid, readBack || tr('identityEmpty')));
        }
        const audit2 = await auditAuthCookies(sid);
        if (!audit2.hardOk) {
          await restoreAuthCookies(snap);
          return await switchFailed(msg.name, tr('partialDomains', auditSummary(audit2)));
        }
        await clearCookieTx();   // cookie 已写进 jar → 事务结束
        const st2 = await chrome.storage.local.get(['sessions']);
        const sessions2 = (st2 && st2.sessions) || {};
        sessions2[msg.name] = {
          cookies: captured, steamId64: sid, updatedAt: Date.now(),
          expiresAt: sessionExpiryFrom(captured) || resp.expiresAt || '',
          refreshToken: resp.refreshToken || '',
          renewFailStreak: 0,
          ...(auditNoteworthy(audit2) ? { staleDomains: auditSummary(audit2) } : {})
        };
        await chrome.storage.local.set({ activeAccount: msg.name, sessions: sessions2, lastSwitchIssue: null });
      await persistSteamId(msg.name, sid);
      if (typeof resp.clockOffset === 'number') await saveClockOffset(resp.clockOffset);
      // 手输的码被接受了：说明该账户当前令牌已对，清掉拒绝标记与冷却
      await clearAccountFields(msg.name, ['totpRejectedAt']);
      await clearLoginCooldown();
      await clearPendingCode();
      try { await chrome.action.setBadgeText({ text: '' }); } catch (e) { /* ignore */ }
      await markSwitch(msg.name, 'ok');
      markSwitchReloaded(msg.name, refreshSteamTabs());
        return { ok: true, account: msg.name, silent: true, verified: null };
        }
      });
      sendResponse(out);
    } else if (msg.type === 'CANCEL_CODE') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      await clearPendingCode();
      sendResponse({ ok: true });
    } else if (msg.type === 'SAVE_SETTINGS') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const { settings } = await getState();
      const incoming = msg.settings || {};
      const merged = Object.assign({}, settings);
      if (typeof incoming.reloadSteamTabsOnSwitch === 'boolean') merged.reloadSteamTabsOnSwitch = incoming.reloadSteamTabsOnSwitch;
      if (typeof incoming.restoreSessionOnStartup === 'boolean') merged.restoreSessionOnStartup = incoming.restoreSessionOnStartup;
      if (typeof incoming.keepSessionOnLogout === 'boolean') merged.keepSessionOnLogout = incoming.keepSessionOnLogout;
      await chrome.storage.local.set({ settings: merged });
      await syncLogoutRules(merged);
      sendResponse({ ok: true, settings: merged });
    } else if (msg.type === 'LOGOUT_GUARD_READY') {
      if (!isSteamPageSender(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const key = String((sender.tab && sender.tab.id) || '?') + '|' + String(sender.url || '');
      const seenAt = logoutGuardSeen.get(key) || 0;
      if (Date.now() - seenAt > LOGOUT_GUARD_LOG_MS) {
        if (logoutGuardSeen.size > 200) logoutGuardSeen.clear();
        logoutGuardSeen.set(key, Date.now());
        await warn('退出拦截已装：' + String(sender.url || ''));
      }
      sendResponse({ ok: true });
    } else if (msg.type === 'STEAM_PAGE_URL') {
      if (!isSteamPageSender(sender)) return sendResponse({ ok: false, msg: 'denied' });
      await rememberSteamTabPage(sender.tab && sender.tab.id, msg.url || sender.url);
      sendResponse({ ok: true });
    } else if (msg.type === 'LOCAL_LOGOUT') {
      if (!isExtensionPage(sender) && !isSteamPageSender(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const { settings } = await getState();
      await warn('退出拦截：命中 ' + String(msg.url || '') + (msg.via ? '（识别方式=' + msg.via + '）' : ''));
      if (settings.keepSessionOnLogout === false) {
        await warn('退出登录：按设置走 Steam 注销（服务端会话会作废）');
        return sendResponse({ ok: true, local: false });
      }
      if (await cookieTxInFlight()) await warn('退出登录：正有一次切换在写 cookie，退出会等它收尾后再执行');
      const r = await localLogout();
      const tabId = sender.tab && sender.tab.id;
      let backUrl = await lastSteamTabPage(tabId);
      if (!backUrl) backUrl = steamBackUrl(msg.url);
      if (isExtensionPage(sender)) await warn('退出页返回地址：' + (backUrl || '无记录，回退商店首页'));
      sendResponse({ ok: true, local: true, cleared: r.cleared, backUrl: backUrl });
    } else if (msg.type === 'CLEAR_DIAG') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      await chrome.storage.local.remove('diagLog');
      sendResponse({ ok: true });
    } else if (msg.type === 'GET_DIAG') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const st = await chrome.storage.local.get(['diagLog']);
      sendResponse({ ok: true, diagLog: (st && st.diagLog) || [] });
    } else if (msg.type === 'CLEAR_ALL_DATA') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      // 必须拿 cookie 锁：否则切换/输码登录在途时（最长 120 秒）清空，
      // 在途流程随后会把 cookie 又写回来，而 storage 已经空了 → 状态彻底脱节。
      await withCookieLock(async () => {
        await clearCookieTx();      // 残留的写事务标记要撤掉，否则下次启动会按缓存补写
        await clearPendingCode();   // 待输码会话一并清掉
        await clearTokenLink();     // 登录添加令牌的临时会话与密钥
        await chrome.storage.local.set({
          accounts: [], sessions: {}, activeAccount: '', profileCache: {}, clockOffset: null,
          settings: Object.assign({}, DEFAULT_SETTINGS)
        });
        await clearAuthCookies();
      });
      sendResponse({ ok: true });
    } else if (msg.type === 'FETCH_PROFILE') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      sendResponse(await fetchProfileCached(msg.steamId64, { force: !!msg.force }));
    } else if (msg.type === 'SAVE_AVATAR') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const { accounts } = await getState();
      const updated = accounts.map((a) => accountNameFor(a) === msg.name
        ? Object.assign({}, a, {
          avatar: msg.avatar || a.avatar || '',
          personaName: msg.personaName != null ? msg.personaName : (a.personaName || ''),
          profileAt: Date.now()
        })
        : a);
      await chrome.storage.local.set({ accounts: updated });
      sendResponse({ ok: true });
    } else if (msg.type === 'SWITCH') {
      // 这些请求只可能来自弹窗/设置页；内容脚本从来不发，所以一律要求扩展页 sender。
      // 代价为零，收益是将来万一有人加了 externally_connectable / 页面转发，这里不会变成越权面。
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const r = await switchToAccount(msg.name, !!msg.force);
      sendResponse(r);
    } else if (msg.type === 'CONFIRM') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      sendResponse(await confirmAccount(msg.name, false, msg.items, msg.cancel, (done, total, accepted) => {
        broadcastConfirmProgress(msg.cancel, done, total, accepted);
      }));
    } else if (msg.type === 'CONFIRM_LIST') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      sendResponse(await confirmAccount(msg.name, true));
    } else if (msg.type === 'GET_CODE') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const { accounts } = await getState();
      const acc = accounts.find((a) => accountNameFor(a) === msg.name);
      if (!acc || !String(acc.sharedSecret || '').trim()) return sendResponse({ ok: false, code: '' });
      const offset = await getClockOffset();   // 读一次就够：两次读之间可能跨过 30 秒边界
      const code = await self.SteamCrypto.totp(String(acc.sharedSecret), offset);
      const left = 30 - ((nowSec() + offset) % 30);
      sendResponse({ ok: !!code, code, secondsLeft: left });
    } else if (msg.type === 'GET_REVOCATION_CODE') {
      // 恢复代码是凭据：只在用户点按钮时取一次，不随编辑接口下发
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const acRev = (await getState()).accounts.find((a) => accountNameFor(a) === msg.name);
      const rev = String(((acRev && acRev.maFile && acRev.maFile.revocation_code) || '')).trim();
      sendResponse(rev ? { ok: true, code: rev } : { ok: false, code: '' });
    } else if (msg.type === 'GET_MAFILE') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const acMf = (await getState()).accounts.find((a) => accountNameFor(a) === msg.name);
      const mf = acMf && acMf.maFile;
      sendResponse(mf && typeof mf === 'object' ? { ok: true, maFile: mf } : { ok: false, msg: tr('noSavedMaFile') });
    } else if (msg.type === 'TOKEN_LINK_START') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const username = String(msg.username || msg.name || '').trim();
      if (!username) return sendResponse({ ok: false, msg: tr('linkNeedUsername') });
      const password = typeof msg.password === 'string' ? msg.password : '';
      if (!password) return sendResponse({ ok: false, msg: tr('linkNeedPassword') });
      const { accounts } = await getState();
      const acc = accounts.find((a) => accountNameFor(a) === username || loginNameFor(a) === username);
      const name = username;
      await clearTokenLink();
      let resp;
      try {
        resp = await authWithTimeout(120000, (signal) => self.SteamAuth.mobileLogin({
          username, password, sharedSecret: String((acc && acc.sharedSecret) || '').trim(), signal
        }));
      } catch (e) {
        return sendResponse({ ok: false, msg: (e && e.message) || tr('linkLoginFailed') });
      }
      if (!resp.ok && resp.needCode) {
        const hint = resp.hint || '';
        await setTokenLink({ name, username, password, stage: 'code', codeType: resp.codeType || 3, hint, session: resp.session });
        return sendResponse({ ok: true, stage: 'code', codeType: resp.codeType || 3, hint });
      }
      if (!resp.ok) return sendResponse({ ok: false, msg: resp.msg || tr('linkLoginFailed') });
      const state = { name, username, password, stage: 'add', steamid: String(resp.steamid || (acc && acc.steamId64) || ''), accessToken: resp.accessToken || '', clockOffset: resp.clockOffset || 0, loginName: String(resp.accountName || (acc && acc.loginName) || username) };
      if (!state.steamid) return sendResponse({ ok: false, msg: tr('linkMissingSteamId') });
      await setTokenLink(state);
      try {
        sendResponse(await tokenLinkAdd(state));
      } catch (e) {
        await clearTokenLink();
        sendResponse({ ok: false, msg: (e && e.message) || tr('linkLoginFailed') });
      }
    } else if (msg.type === 'TOKEN_LINK_CODE') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const state = await getTokenLink();
      if (!state || state.stage !== 'code' || !state.session) return sendResponse({ ok: false, msg: tr('linkSessionExpired') });
      const code = String(msg.code || '').trim();
      if (!code) return sendResponse({ ok: false, stage: 'code', msg: tr('linkNeedCode') });
      let resp;
      try {
        resp = await authWithTimeout(70000, (signal) => self.SteamAuth.submitMobileCode(state.session, code, state.codeType || 3, signal));
      } catch (e) {
        return sendResponse({ ok: false, stage: 'code', msg: (e && e.message) || tr('linkLoginFailed') });
      }
      if (!resp.ok) return sendResponse({ ok: false, stage: 'code', msg: resp.msg || tr('linkLoginFailed') });
      const next = { name: state.name, username: state.username || state.name, password: state.password || '', stage: 'add', steamid: String(resp.steamid || state.steamid || ''), accessToken: resp.accessToken || '', clockOffset: resp.clockOffset || state.clockOffset || 0 };
      await setTokenLink(next);
      try {
        sendResponse(await tokenLinkAdd(next));
      } catch (e) {
        await clearTokenLink();
        sendResponse({ ok: false, msg: (e && e.message) || tr('linkLoginFailed') });
      }
    } else if (msg.type === 'TOKEN_LINK_FINALIZE') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const state = await getTokenLink();
      if (!state || state.stage !== 'finalize' || !state.pending || !state.pending.sharedSecret) {
        return sendResponse({ ok: false, msg: tr('linkSessionExpired') });
      }
      const code = String(msg.code || '').trim();
      if (!code) return sendResponse({ ok: false, stage: 'finalize', msg: tr('linkNeedCode') });
      const validateSms = Number(state.confirmType || 0) !== 3;
      let fin;
      try {
        fin = await authWithTimeout(200000, (signal) => self.SteamAuth.finalizeAddAuthenticator(
          String(state.steamid), state.accessToken, state.pending.sharedSecret, code, validateSms,
          state.clockOffset || 0, { maxTries: 5 }, signal));
      } catch (e) {
        const msg = e && e.eresult === 89 ? tr('linkBadActivationCode') : ((e && e.message) || tr('linkFinalizeFailed'));
        return sendResponse({ ok: false, stage: 'finalize', msg });
      }
      if (!fin.ok) {
        return sendResponse({ ok: false, stage: 'finalize', msg: fin.reason === 'bad_code' ? tr('linkBadActivationCode') : tr('linkFinalizeFailed') });
      }
      try {
        const saved = await tokenLinkSave(state, state.pending);
        sendResponse({ ok: true, stage: 'done', revocationCode: saved.revocationCode, steamid: saved.steamid, loginName: saved.loginName });
      } catch (e) {
        sendResponse({ ok: false, stage: 'done', revocationCode: state.pending.revocationCode || '', msg: (e && e.message) || tr('linkAddFailed', 1) });
      }
    } else if (msg.type === 'TOKEN_LINK_MIGRATE_CONTINUE') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const state = await getTokenLink();
      if (!state || state.stage !== 'migrateCode' || !state.accessToken) return sendResponse({ ok: false, msg: tr('linkSessionExpired') });
      const code = String(msg.code || '').trim();
      if (!code) return sendResponse({ ok: false, stage: 'migrateCode', msg: tr('linkNeedCode') });
      let out;
      try {
        out = await authWithTimeout(40000, (signal) => self.SteamAuth.removeAuthenticatorContinue(state.accessToken, code, signal));
      } catch (e) {
        return sendResponse({ ok: false, stage: 'migrateCode', msg: (e && e.message) || tr('linkMigrateFailed') });
      }
      if (!out.ok) {
        return sendResponse({ ok: false, stage: 'migrateCode', msg: out.reason === 'bad_code' ? tr('linkBadActivationCode') : tr('linkMigrateFailed') });
      }
      const resp = out.response;
      resp.deviceId = await self.SteamCrypto.deviceId(String(state.steamid)).catch(() => 'android:' + state.steamid);
      try {
        const saved = await tokenLinkSave(state, resp);
        sendResponse({ ok: true, stage: 'done', revocationCode: saved.revocationCode, steamid: saved.steamid, loginName: saved.loginName });
      } catch (e) {
        sendResponse({ ok: false, stage: 'done', revocationCode: resp.revocationCode || '', msg: (e && e.message) || tr('linkMigrateFailed') });
      }
    } else if (msg.type === 'TOKEN_LINK_CANCEL') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      await clearTokenLink();
      sendResponse({ ok: true });
    } else if (msg.type === 'TOKEN_LINK_STATUS') {
      if (!isExtensionPage(sender)) return sendResponse({ ok: false, msg: 'denied' });
      const state = await getTokenLink();
      if (!state) return sendResponse({ ok: true, active: false });
      sendResponse({ ok: true, active: true, name: state.name, stage: state.stage, codeType: state.codeType || 3, hint: state.hint || '', confirmType: state.confirmType || 0, phoneHint: state.phoneHint || '' });
    } else {
      sendResponse({ ok: false, msg: 'unknown message' });
    }
  })().catch((e) => { try { sendResponse({ ok: false, msg: e.message }); } catch (err) { /* ignore */ } });
  return true; // async
});

// SW 启动自愈（放在所有监听器注册之后：即使自愈本身出错，也不能影响事件路由）。
// background.js 每次被唤醒都会执行到这里；只有在上一次「清 cookie → 写 cookie」中途被回收时才会真的动手。
recoverInterruptedCookieWrite().catch(() => {});
// 启动时以 jar 为准对一次账：SW 可能在「transfer 已写 cookie、storage 还没更新」时被回收，
// 不主动对账就会出现「浏览器登录着 X，扩展以为还是 Y」的错位（弹窗标错、确认被拒）。
reconcileFromCookies('SW 启动时对账').catch(() => {});
refreshActionIcon().catch(() => {});
