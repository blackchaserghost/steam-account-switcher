// 回归测试：跑 node tests/run-tests.mjs（package.json 的 npm test）。
// 覆盖 1.0.3 修掉的四个缺陷 + 承重不变式：
//   F1 完整登录回读为空时被短路判成功；
//   F2 收尾直接 markSwitch('ok')（假成功）；
//   F3 续期「HTTP 200 但没有 cookie 落地」不回滚，jar 被逐步抽干；
//   F4 host-only cookie 被写成域 cookie / 抓取时混入他人条目。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createChrome } from './mock-chrome.mjs';
import { loadExtension } from './harness.mjs';

const EXT_DIR = process.env.STEAM_EXT_DIR
  ? path.resolve(process.env.STEAM_EXT_DIR)
  : path.resolve(fileURLToPath(new URL('../extension/', import.meta.url)));

const TEST_LOCALES = {};
for (const loc of ['zh_CN', 'en']) {
  TEST_LOCALES[loc] = JSON.parse(fs.readFileSync(path.join(EXT_DIR, '_locales', loc, 'messages.json'), 'utf8'));
}

const SID = '76561190000000001';
const SID_OLD = '76561190000000002';
const ACC = 'test_account';

function setup(opts) {
  const o = opts || {};
  const env = createChrome({
    local: Object.assign({
      settings: { reloadSteamTabsOnSwitch: true, restoreSessionOnStartup: true },
      accounts: [{ name: ACC, steamId64: SID, password: 'pw' }],
      sessions: {}
    }, o.local || {})
    , locale: o.locale
  });
  for (const c of o.cookies || []) env.seedCookie(c);
  const ext = loadExtension({ chrome: env.chrome, fetch: o.fetch });
  return { env, ext, chrome: env.chrome };
}

// vm 里造出来的数组/对象属于另一个 realm，深比较前先过一遍 JSON
function plain(value) { return JSON.parse(JSON.stringify(value)); }

function diagText(env) {
  const log = env.stored('diagLog') || [];
  return log.map((e) => e.msg).join('\n');
}
async function flushDiag(ext) { await ext.evalIn('diagChain'); }

function sendMsg(env, msg, sender) {
  const listener = env.messageListeners[0];
  const from = sender || { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/options.html' };
  return new Promise((resolve) => { listener(msg, from, resolve); });
}

const LOGIN_HOSTS = ['store.steampowered.com', 'help.steampowered.com', 'checkout.steampowered.com', 'steamcommunity.com', 'steam.tv'];
function loginCookies(sid, token) {
  return LOGIN_HOSTS.map((domain) => ({ name: 'steamLoginSecure', value: sid + '||' + token, domain, path: '/', hostOnly: true, secure: true, httpOnly: true }));
}
async function seedLoginCookies(chrome, sid, token) {
  for (const host of LOGIN_HOSTS) {
    await chrome.cookies.set({ url: 'https://' + host + '/', name: 'steamLoginSecure', value: sid + '||' + token, path: '/', secure: true, httpOnly: true });
    await chrome.cookies.set({ url: 'https://' + host + '/', name: 'sessionid', value: 's-' + host, path: '/', secure: true });
  }
}

const CASES = [];
function test(name, fn) { CASES.push({ name, fn }); }

// ---------- A. 逐域回读核对 ----------
test('A1 authCookieSid 取 || 前的 SteamID64，并解 URL 编码', () => {
  const { ext } = setup();
  assert.equal(ext.call('authCookieSid', { value: SID + '||token' }), SID);
  assert.equal(ext.call('authCookieSid', { value: encodeURIComponent(SID + '||tok en') }), SID);
  assert.equal(ext.call('authCookieSid', { value: '' }), '');
  assert.equal(ext.call('authCookieSid', null), '');
});

test('A2 仅 steam.tv 缺席 → 判不完整并列出缺域', async () => {
  const { env, ext } = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID + '||a', hostOnly: true },
      { name: 'steamLoginSecure', domain: 'steamcommunity.com', value: SID + '||b', hostOnly: true },
      { name: 'steamLoginSecure', domain: 'help.steampowered.com', value: SID + '||c', hostOnly: true },
      { name: 'steamLoginSecure', domain: 'checkout.steampowered.com', value: SID + '||d', hostOnly: true }
    ]
  });
  const audit = await ext.call('auditAuthCookies', SID);
  assert.equal(audit.hardOk, false);
  assert.deepEqual(plain(audit.hardBad), ['steam.tv']);
  assert.deepEqual(plain(audit.missing), ['steam.tv']);
  assert.equal(ext.call('auditNoteworthy', audit), true);
});

test('A3 store 身份不符且其余域缺席 → 硬失败并逐域列出', async () => {
  const { env, ext } = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID_OLD + '||old', hostOnly: true },
      { name: 'steamLoginSecure', domain: 'steamcommunity.com', value: SID + '||b', hostOnly: true }
    ]
  });
  const audit = await ext.call('auditAuthCookies', SID);
  assert.equal(audit.hardOk, false);
  assert.deepEqual(plain(audit.hardBad), ['store.steampowered.com', 'help.steampowered.com', 'checkout.steampowered.com', 'steam.tv']);
  assert.equal(audit.bad.length, 1);
  assert.equal(audit.bad[0].sid, SID_OLD);
  assert.equal(ext.call('auditNoteworthy', audit), true);
  assert.match(ext.call('auditSummary', audit), /身份不符 store\.steampowered\.com/);
});

// ---------- B. 抓取 / 写回 ----------
test('B1 captureAuthCookies 丢弃他人 steamLoginSecure，保留 hostOnly 标记', async () => {
  const { ext } = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID + '||mine', hostOnly: true },
      { name: 'steamLoginSecure', domain: '.steampowered.com', value: SID_OLD + '||theirs', hostOnly: false },
      { name: 'sessionid', domain: 'help.steampowered.com', value: 'sid-help', hostOnly: true }
    ]
  });
  const list = await ext.call('captureAuthCookies', SID);
  const mine = list.filter((c) => c.name === 'steamLoginSecure');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].value, SID + '||mine');
  assert.equal(mine[0].hostOnly, true);
  // 本账户的登录 cookie 是 store 上的 host-only，覆盖不到 help 域 →
  // help 那条 sessionid 属于别人的会话，必须一起丢弃（否则缓存里是「我的 SLS + 别人的 sessionid」）
  assert.equal(list.filter((c) => c.name === 'sessionid').length, 0);
});

test('B1b 域级登录 cookie 覆盖到的域，sessionid 必须保留', async () => {
  const { ext } = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: '.steampowered.com', value: SID + '||mine', hostOnly: false },
      { name: 'sessionid', domain: 'help.steampowered.com', value: 'sid-help', hostOnly: true }
    ]
  });
  const list = await ext.call('captureAuthCookies', SID);
  assert.equal(list.filter((c) => c.name === 'sessionid').length, 1, '覆盖到的域不能被误丢');
});

test('B2 writeAuthCookies 对 host-only 条目不带 domain', async () => {
  const { env, ext } = setup();
  await ext.call('writeAuthCookies', [
    { name: 'steamLoginSecure', value: SID + '||h', domain: 'store.steampowered.com', path: '/', hostOnly: true },
    { name: 'steamLoginSecure', value: SID + '||d', domain: '.steampowered.com', path: '/', hostOnly: false }
  ], 0);
  assert.equal(env.setCalls.length, 2);
  assert.equal('domain' in env.setCalls[0], false);
  assert.equal(env.setCalls[1].domain, '.steampowered.com');
});

// ---------- C. F1：回读为空不得判成功 ----------
test('C1 只落地 help 域 sessionid → 判失败并回滚到切换前', async () => {
  const { env, ext, chrome } = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: '.steampowered.com', value: SID_OLD + '||oldtoken', hostOnly: false },
      { name: 'sessionid', domain: '.steampowered.com', value: 'old-session', hostOnly: false }
    ]
  });
  ext.global.SteamAuth.webLogin = async () => {
    await chrome.cookies.set({ url: 'https://help.steampowered.com/zh-cn/', name: 'sessionid', value: 'help-only', path: '/', secure: true, httpOnly: true });
    return { ok: true, steamID64: SID, refreshToken: 'rt-new' };
  };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, false);
  // 按域配对后，help 域那条 sessionid 因为该域没有本账户 steamLoginSecure 被丢弃 → 抓到 0 条
  assert.match(res.msg, /没能读到登录 cookie|回读校验不一致/);
  assert.equal(env.jarValue('steamLoginSecure', 'https://store.steampowered.com/'), SID_OLD + '||oldtoken');
  assert.equal((env.stored('sessions') || {})[ACC], undefined);
  assert.match(diagText(env), /没走「重新领取」/);
});

test('C2 只有 community 落地 → 逐域核对判失败并回滚', async () => {
  const { env, ext, chrome } = setup({
    cookies: [{ name: 'steamLoginSecure', domain: '.steampowered.com', value: SID_OLD + '||oldtoken', hostOnly: false }]
  });
  ext.global.SteamAuth.webLogin = async () => {
    await chrome.cookies.set({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure', value: SID + '||tok', path: '/', secure: true, httpOnly: true });
    await chrome.cookies.set({ url: 'https://steamcommunity.com/', name: 'sessionid', value: 'cs', path: '/', secure: true, httpOnly: true });
    return { ok: true, steamID64: SID };
  };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, false);
  assert.match(res.msg, /只在部分域落地/);
  assert.equal(env.jarValue('steamLoginSecure', 'https://store.steampowered.com/'), SID_OLD + '||oldtoken');
  assert.equal((env.stored('sessions') || {})[ACC], undefined);
});

// ---------- D. F3：续期假成功必须回滚并记账 ----------
test('D1 续期 200 但没有 cookie 落地 → 回滚、记 renewFailStreak、退回密码登录', async () => {
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt-dead', cookies: [] } } },
    cookies: [{ name: 'steamLoginSecure', domain: '.steampowered.com', value: SID_OLD + '||oldtoken', hostOnly: false }]
  });
  ext.global.SteamAuth.renewViaRefreshToken = async () => ({ ok: true, refreshToken: 'rt-next' });
  ext.global.SteamAuth.webLogin = async () => { throw new Error('boom'); };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, false);
  assert.match(res.msg, /静默登录失败/);
  const sessions = env.stored('sessions') || {};
  // 「请求成功但没落地」是 landing 类：记次数，但绝不能因此销毁免密凭据
  assert.equal(sessions[ACC].landingFailStreak, 1);
  assert.equal(sessions[ACC].renewFailStreak, undefined);
  assert.equal(sessions[ACC].refreshToken, 'rt-dead');
  assert.equal(env.jarValue('steamLoginSecure', 'https://store.steampowered.com/'), SID_OLD + '||oldtoken');
  assert.match(diagText(env), /续期请求返回成功，但登录 cookie 没有真正落地/);
});

test('D2 连续 2 次被拒 → 标记 refresh_token 失效但保留凭据', async () => {
  const { env, ext } = setup();
  const sessions = { [ACC]: { steamId64: SID, refreshToken: 'rt-dead' } };
  await ext.call('markRenewFailure', ACC, sessions, 'token');
  assert.equal(sessions[ACC].refreshToken, 'rt-dead');
  await ext.call('markRenewFailure', ACC, sessions, 'token');
  assert.equal(sessions[ACC].refreshToken, 'rt-dead', '清空不可逆，扩展不得自行删除凭据');
  assert.equal(sessions[ACC].renewFailStreak, 2);
  assert.ok(sessions[ACC].refreshTokenInvalid, '必须留下失效标记');
  assert.match(diagText(env), /已标记失效（凭据保留/);
});


test('U1 refresh_token 已被标记失效 → 跳过续期，直接密码登录', async () => {
  const { env, ext, chrome } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt-dead', refreshTokenInvalid: { at: Date.now(), reason: 'x' }, cookies: [] } } }
  });
  let renewCalled = 0;
  let loginCalled = 0;
  ext.global.SteamAuth.renewViaRefreshToken = async () => { renewCalled += 1; return { ok: false, msg: '不该走到续期' }; };
  ext.global.SteamAuth.webLogin = async () => {
    loginCalled += 1;
    await seedLoginCookies(chrome, SID, 't');
    return { ok: true, steamID64: SID, refreshToken: 'rt-new', expiresAt: Math.floor(Date.now() / 1000) + 86400 };
  };
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(renewCalled, 0, 'Steam 已经拒过的 token 不该再发一次');
  assert.equal(loginCalled, 1, '必须直接走密码登录');
  assert.match(diagText(env), /跳过续期直接密码登录/);
});

test('U3 续期成功：日志带相位计时，且判定为成功', async () => {
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt-live', cookies: [] } } }
  });
  ext.global.SteamAuth.renewViaRefreshToken = async () => {
    for (const host of LOGIN_HOSTS) {
      await env.chrome.cookies.set({ url: 'https://' + host + '/', name: 'steamLoginSecure', value: SID + '||tok', path: '/', secure: true, httpOnly: true });
      await env.chrome.cookies.set({ url: 'https://' + host + '/', name: 'sessionid', value: 's-' + host, path: '/', secure: true });
    }
    return { ok: true, refreshToken: 'rt-next', mintPath: '页面上下文', mintTiming: { backendMs: 0, pageMs: 210 } };
  };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, true, JSON.stringify(plain(res)));
  assert.equal(res.via, 'refresh_token');
  await flushDiag(ext);
  const text = diagText(env);
  assert.match(text, /路径=续期/);
  assert.match(text, /相位 (?:读取 \d+ms \/ 探测 \d+ms \/ )?清空 \d+ms \/ 续期 \d+ms \/ 抓取 \d+ms \/ 核对 \d+ms/);
  assert.match(text, /页面 210ms/);
});
test('U2 页面通道已记可用 → 完全不发后台换取请求（不再白等 3~7 秒）', async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(String(url)); return { ok: true, status: 200, text: async () => '{"success":true}', json: async () => ({}) }; };
  const { env, ext } = setup({ fetch: fetchImpl, local: { pageMintOk: { at: 1 } } });
  stubPageMint(env);
  env.chrome.scripting = {
    executeScript: async () => [{ result: { ok: true, count: 1, transfers: [{ url: 'https://store.steampowered.com/login/settoken', status: 200, body: '{"result":1}' }] } }]
  };
  const fin = await ext.global.SteamAuth.mintCookies('sid-1', 'rt-1', SID);
  assert.equal(fin.ok, true);
  assert.equal(fin.mintPath, '页面上下文');
  assert.deepEqual(urls, [], '后台链路已知不可用，不得再发 finalizelogin');
  assert.equal(fin.mintTiming.backendMs, 0, '后台耗时必须是 0');
});
// ---------- E. 成功路径必须靠 cookie 核对成立，不再有「后台校验登录态」这一层 ----------
test('E1 完整登录成功 → 写缓存、switchCheck 直接为 ok（cookie 已逐域核对）', async () => {
  const { env, ext, chrome } = setup();
  ext.global.SteamAuth.webLogin = async () => {
    await seedLoginCookies(chrome, SID, 'tok');
    return { ok: true, steamID64: SID, refreshToken: 'rt-new', expiresAt: Math.floor(Date.now() / 1000) + 86400 };
  };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.via, 'full_login');
  const sessions = env.stored('sessions') || {};
  assert.equal(sessions[ACC].steamId64, SID);
  assert.ok(sessions[ACC].cookies.length >= 4, 'cookies=' + sessions[ACC].cookies.length);
  assert.equal(sessions[ACC].renewFailStreak, 0);
  assert.equal(env.stored('activeAccount'), ACC);
  await new Promise((r) => setTimeout(r, 50));
  const check = env.stored('switchCheck') || {};
  assert.equal(check.name, ACC);
  assert.equal(check.state, 'ok', 'state=' + check.state);
  const states = env.writesOf('switchCheck').map((v) => v && v.state).filter(Boolean);
  assert.ok(states.length >= 1 && states.every((s) => s === 'ok'), '不得再出现 checking/invalid（旧代码先 checking 再异步校验），实际=' + JSON.stringify(states));
});

// ---------- F. 判据前提：只剩 help 域时身份读为空 ----------
test('F1 只有 help 域 sessionid 时 extractSteamIdFromCookies 返回空', async () => {
  const { env, ext } = setup({
    cookies: [{ name: 'sessionid', domain: 'help.steampowered.com', value: 'h', hostOnly: true }]
  });
  assert.equal(await ext.call('extractSteamIdFromCookies'), '');
  assert.equal(await ext.call('communityHasLogin', SID), false);
});

// ---------- G. 切换失败的原因必须留在诊断日志里 ----------
// 现场：弹窗只闪一次失败文案，SW 被回收后设置页的诊断日志里一行都没有，
// 事后完全无法判断卡在哪一步（2026-11-19 02:58 那次切换就是这样无声结束的）。
test('G1 密码登录抛错 → 失败原因写进诊断日志', async () => {
  const { env, ext } = setup();
  ext.global.SteamAuth.webLogin = async () => { throw new Error('boom'); };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, false);
  assert.match(res.msg, /静默登录失败/);
  assert.match(diagText(env), /切换 test_account 失败：静默登录失败/);
});

test('G2 逐域核对拦下部分落地 → 失败原因写进诊断日志', async () => {
  const { env, ext, chrome } = setup();
  ext.global.SteamAuth.webLogin = async () => {
    await chrome.cookies.set({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure', value: SID + '||tok', path: '/', secure: true, httpOnly: true });
    return { ok: true, steamID64: SID };
  };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, false);
  assert.match(diagText(env), /切换 test_account 失败：登录 cookie 只在部分域落地/);
});

// ---------- H. 半落地、身份混合与凭据安全（对抗审查 rev-tests/rev-code 提出的盲区）----------
// 这些用例的共同断言对象不是返回值，而是「jar 里到底剩了什么」「缓存里到底存了谁」。
function jarSnapshot(env) {
  return env.jar.map((c) => c.name + '|' + c.domain + '|' + (c.path || '/') + '|' + c.value).sort();
}

test('H1 续期 200 但只落地社区 cookie → jar 全量回滚、缓存不被替换、token 不被销毁', async () => {
  const pre = [
    { name: 'steamLoginSecure', domain: '.steampowered.com', value: SID_OLD + '||old', path: '/', secure: true, httpOnly: true },
    { name: 'sessionid', domain: 'store.steampowered.com', value: 'old-store', path: '/', hostOnly: true },
    { name: 'steamLoginSecure', domain: 'steamcommunity.com', value: SID_OLD + '||old', path: '/', hostOnly: true }
  ];
  const cached = { steamId64: SID, cookies: [{ name: 'steamLoginSecure', domain: '.steampowered.com', value: SID + '||c0', path: '/' }], refreshToken: 'rt-live' };
  const { env, ext, chrome } = setup({ cookies: pre, local: { sessions: { [ACC]: cached } } });
  const before = jarSnapshot(env);
  ext.global.SteamAuth.renewViaRefreshToken = async () => {
    await chrome.cookies.set({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure', value: SID + '||new', path: '/', secure: true, httpOnly: true });
    await chrome.cookies.set({ url: 'https://steamcommunity.com/', name: 'sessionid', value: 'cs-new', path: '/', secure: true, httpOnly: true });
    return { ok: true, refreshToken: 'rt-new' };
  };
  ext.global.SteamAuth.webLogin = async () => { throw new Error('后续完整登录不在本用例范围内'); };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, false);
  assert.deepEqual(jarSnapshot(env), before, 'jar 必须完全回到切换前，半成品一条都不许留');
  const s = env.stored('sessions')[ACC];
  assert.deepEqual(plain(s.cookies), plain(cached.cookies), '半成品不能进缓存');
  assert.equal(s.refreshToken, 'rt-live', '没落地不代表 token 失效');
});

test('H2 输码登录只在帮助域落地 → 回滚且失败原因进诊断', async () => {
  const { env, ext, chrome } = setup({ local: { pendingCode: { name: ACC, codeType: 3, session: { s: 1 }, at: Date.now() } } });
  ext.global.SteamAuth.submitGuardCode = async () => {
    await chrome.cookies.set({ url: 'https://help.steampowered.com/', name: 'sessionid', value: 'h', path: '/', secure: true, httpOnly: true });
    return { ok: true, steamID64: SID };
  };
  const listener = env.messageListeners[0];
  const resp = await new Promise((resolve) => {
    listener({ type: 'SUBMIT_CODE', name: ACC, code: '12345' },
      { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup.html' }, resolve);
  });
  assert.equal(resp.ok, false);
  assert.equal(env.jarValue('sessionid', 'https://help.steampowered.com/'), null, '回滚必须清掉半成品');
  assert.match(diagText(env), new RegExp('切换 ' + ACC + ' 失败'), '输码登录的失败必须留痕（弹窗只闪一次）');
});


test('H4 启动补写：缓存里没有本账户登录 cookie 时不写 jar', async () => {
  const { env, ext } = setup({
    local: {
      activeAccount: ACC,
      sessions: { [ACC]: { steamId64: SID, expiresAt: 0, cookies: [{ name: 'sessionid', domain: 'help.steampowered.com', value: 'h', path: '/' }] } }
    }
  });
  const wrote = await ext.call('ensureActiveCookies');
  assert.equal(wrote, false, '缓存里没有本账户的 steamLoginSecure，不能宣称恢复成功');
  assert.equal(env.setCalls.length, 0, '不该往 jar 里写任何东西');
  assert.match(diagText(env) + ext.warnLog.join('\n'), /缓存/, '跳过必须说明原因');
});

test('H5 steam.tv 的 cookie 能写回（host_permissions 里有 https://steam.tv/*）', async () => {
  const { env, ext } = setup();
  const failed = await ext.call('applyCookies', [{ name: 'sessionid', value: 'tv', domain: 'steam.tv', path: '/', secure: true, httpOnly: false }], 0);
  assert.deepEqual(plain(failed), [], 'steam.tv 不该写失败');
  assert.equal(env.jarValue('sessionid', 'https://steam.tv/'), 'tv');
  assert.ok(!/不在 host 权限内/.test(diagText(env) + ext.warnLog.join('\n')), '日志不能报错误的原因');
});

test('H6 抓取缓存时按域配对丢弃他人身份（sessionid 不得跨账户混入）', async () => {
  const { env, ext } = setup({ cookies: [
    { name: 'steamLoginSecure', domain: '.steampowered.com', value: SID_OLD + '||old', secure: true, httpOnly: true },
    { name: 'sessionid', domain: 'store.steampowered.com', value: 'old-store', hostOnly: true },
    { name: 'steamLoginSecure', domain: 'steamcommunity.com', value: SID_OLD + '||old', hostOnly: true },
    { name: 'sessionid', domain: 'steamcommunity.com', value: 'old-cs', hostOnly: true }
  ] });
  const captured = plain(await ext.call('captureAuthCookies', SID));
  assert.deepEqual(captured.map((c) => c.name + '@' + c.domain), [], 'jar 里全是别人的条目，一条都不该进缓存');
});

test('H7 登录应答不带账户身份 → 判失败，不能拿 jar 里的身份凑数', async () => {
  const { env, ext, chrome } = setup();
  ext.global.SteamAuth.webLogin = async () => {
    await chrome.cookies.set({ url: 'https://store.steampowered.com/', name: 'steamLoginSecure', value: SID_OLD + '||x', path: '/', secure: true, httpOnly: true });
    await chrome.cookies.set({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure', value: SID_OLD + '||x', path: '/', secure: true, httpOnly: true });
    return { ok: true, steamID64: '' };
  };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, false, '没有身份就不许判成功');
  assert.match(res.msg, /身份/, '失败原因要说清是「没有拿到账户身份」');
  assert.equal(env.stored('sessions')[ACC], undefined, '别人的会话不能写进这个账户的缓存');
});

test('H9 超时/取消不算 token 失效：连试两次也不销毁 refresh_token', async () => {
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, cookies: [{ name: 'steamLoginSecure', domain: '.steampowered.com', value: SID + '||c0', path: '/' }], refreshToken: 'rt-live' } } }
  });
  ext.global.SteamAuth.renewViaRefreshToken = async () => ({ ok: false, msg: '登录已取消' });
  ext.global.SteamAuth.webLogin = async () => { throw new Error('无密码账户不应走完整登录'); };
  const acc = { name: ACC, steamId64: SID };
  await ext.call('silentSwitchViaContentScript', ACC, acc);
  await ext.call('silentSwitchViaContentScript', ACC, acc);
  assert.equal(env.stored('sessions')[ACC].refreshToken, 'rt-live', '网络类失败会自愈，销毁凭据等于把可恢复变成不可恢复');
});


test('H10 登录成功但回读到空身份 → 必须判失败（不得因为"抓到了 cookie"就放行）', async () => {
  const { env, ext, chrome } = setup();
  ext.global.SteamAuth.webLogin = async () => {
    await chrome.cookies.set({ url: 'https://store.steampowered.com/', name: 'steamLoginSecure', value: SID + '||tok', path: '/', secure: true, httpOnly: true });
    await chrome.cookies.set({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure', value: SID + '||tok', path: '/', secure: true, httpOnly: true });
    return { ok: true, steamID64: SID };
  };
  // 回读通道坏掉（例如权限抖动）时，绝不能把"什么都没读到"当成"没发现问题"
  ext.global.extractSteamIdFromCookies = async () => '';
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, false);
  assert.match(res.msg, /回读校验不一致/);
  assert.equal(env.jarValue('steamLoginSecure', 'https://store.steampowered.com/'), null, '必须回滚');
  assert.equal((env.stored('sessions') || {})[ACC], undefined);
});

test('H11 输码登录回读到空身份 → 同样判失败并留痕', async () => {
  const { env, ext, chrome } = setup({ local: { pendingCode: { name: ACC, codeType: 3, session: { s: 1 }, at: Date.now() } } });
  ext.global.SteamAuth.submitGuardCode = async () => {
    await chrome.cookies.set({ url: 'https://store.steampowered.com/', name: 'steamLoginSecure', value: SID + '||tok', path: '/', secure: true, httpOnly: true });
    await chrome.cookies.set({ url: 'https://steamcommunity.com/', name: 'steamLoginSecure', value: SID + '||tok', path: '/', secure: true, httpOnly: true });
    return { ok: true, steamID64: SID };
  };
  ext.global.extractSteamIdFromCookies = async () => '';
  const listener = env.messageListeners[0];
  const resp = await new Promise((resolve) => {
    listener({ type: 'SUBMIT_CODE', name: ACC, code: '12345' },
      { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/popup.html' }, resolve);
  });
  assert.equal(resp.ok, false);
  assert.match(resp.msg, /回读校验不一致/);
  assert.match(diagText(env), new RegExp('切换 ' + ACC + ' 失败'));
});


test('H12 缓存里的 cookie 已过期 → 写回等于没写，必须判失败', async () => {
  const past = Math.floor(Date.now() / 1000) - 3600;
  const { env, ext } = setup({
    local: {
      activeAccount: ACC,
      sessions: {
        [ACC]: {
          steamId64: SID,
          refreshToken: '',
          expiresAt: past,
          cookies: [
            { name: 'steamLoginSecure', value: SID + '||tok', domain: '.steampowered.com', path: '/', hostOnly: false, expirationDate: past },
            { name: 'sessionid', value: 's', domain: '.steampowered.com', path: '/', hostOnly: false, expirationDate: past }
          ]
        }
      }
    }
  });
  const ok = await ext.call('ensureActiveCookies');
  assert.equal(ok, false, '写进 jar 的是过期 cookie，不能宣称恢复成功');
  assert.equal(env.jarValue('steamLoginSecure', 'https://store.steampowered.com/'), null);
  assert.match(diagText(env), /启动恢复/);
});

// ---------- I. 确认提交与登录态有效期 ----------
// JWT 只用于造 noop 载荷（exp 是唯一被读的字段）
function jwt(payload) {
  return 'h.' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url') + '.s';
}

function confList(ids) {
  return { ok: true, status: 200, json: async () => ({ success: true, conf: ids.map((id) => ({
    id: id, nonce: 'n' + id, creator_id: SID, type: 2, type_name: 'Trade', headline: 'h'
  })) }) };
}

test('I1 批量确认每条各用自己的 t，不复用同一时间戳', async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    if (String(url).indexOf('/mobileconf/getlist') >= 0) return confList(['11', '22']);
    seen.push(new URLSearchParams(String((init && init.body) || '')));
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };
  const { ext } = setup({ fetch: fetchImpl });
  const acc = { name: ACC, steamId64: SID, identitySecret: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
  const resp = await ext.call('backgroundConfirm', acc, false, [{ id: '11' }, { id: '22' }], false);
  assert.equal(resp.ok, true, JSON.stringify(plain(resp)));
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].get('t'), seen[1].get('t'), '两条确认不能共用同一个 t');
  assert.notEqual(seen[0].get('k'), seen[1].get('k'), 'k 由 (identity_secret, t, tag) 派生，t 不同 k 必须不同');
});

test('I2 Steam 只回 success:false 时失败原因不能是空串，并要留诊断', async () => {
  const fetchImpl = async (url) => {
    if (String(url).indexOf('/mobileconf/getlist') >= 0) return confList(['11']);
    return { ok: true, status: 200, json: async () => ({ success: false }) };
  };
  const { env, ext } = setup({ fetch: fetchImpl });
  const acc = { name: ACC, steamId64: SID, identitySecret: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
  const resp = await ext.call('backgroundConfirm', acc, false, [{ id: '11' }], false);
  assert.equal(resp.ok, false);
  assert.match(String(resp.results[0].message), /Steam 未接受这一条/);
  assert.match(diagText(env), /失败 1 条/);
});

test('I5 批量确认同波并发提交，每条 t 递增且不超前于当前时间 240 秒', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const tAtSend = [];
  const fetchImpl = async (url, init) => {
    if (String(url).indexOf('/mobileconf/getlist') >= 0) return confList(['31', '32', '33']);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const form = new URLSearchParams(String((init && init.body) || ''));
    tAtSend.push({ id: form.get('cid'), t: Number(form.get('t')), at: Date.now() / 1000 });
    await new Promise((res) => setTimeout(res, 15));
    inFlight--;
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };
  const { ext } = setup({ fetch: fetchImpl });
  const acc = { name: ACC, steamId64: SID, identitySecret: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
  const resp = await ext.call('backgroundConfirm', acc, false, [{ id: '31' }, { id: '32' }, { id: '33' }], false);
  assert.equal(resp.ok, true, JSON.stringify(plain(resp)));
  assert.equal(tAtSend.length, 3);
  assert.equal(maxInFlight, 3, '同波三条应并发提交');
  const ts = tAtSend.map((x) => x.t);
  assert.equal(new Set(ts).size, 3, '每条 t 必须不同');
  for (let i = 0; i < ts.length; i++) {
    if (i > 0) assert.ok(ts[i] > ts[i - 1], 't 应递增');
    assert.ok(ts[i] - tAtSend[i].at <= 240, 't 不能超前当前时间 240 秒以上');
  }
});

test('I6 超过时间窗口的批量确认分波提交，任一条 t 不超前当前时间 240 秒', async () => {
  const ids = Array.from({ length: 300 }, (_, i) => String(100 + i));
  const posts = [];
  const clock = { now: 1000000 };
  const fetchImpl = async (url, init) => {
    if (String(url).indexOf('/mobileconf/getlist') >= 0) return confList(ids);
    const form = new URLSearchParams(String((init && init.body) || ''));
    posts.push({ id: form.get('cid'), t: Number(form.get('t')), now: clock.now });
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };
  const { ext } = setup({ fetch: fetchImpl });
  ext.global.nowSec = () => clock.now;
  ext.global.sleep = async (ms) => { clock.now = Math.floor(clock.now + ms / 1000); };
  const acc = { name: ACC, steamId64: SID, identitySecret: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
  const resp = await ext.call('backgroundConfirm', acc, false, ids.map((id) => ({ id })), false);
  assert.equal(resp.ok, true, JSON.stringify(plain(resp)));
  assert.equal(posts.length, 300);
  assert.equal(new Set(posts.map((x) => x.t)).size, 300, '300 条各自使用不同的 t');
  assert.ok(clock.now > 1000000, '超出超前上限后应等待窗口推进再分波');
  const sorted = posts.slice().sort((a, b) => a.t - b.t);
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0) assert.ok(sorted[i].t > sorted[i - 1].t);
    assert.ok(sorted[i].t - sorted[i].now <= 240, 't 超前当前时间不得超过 240 秒');
  }
});

test('I7 并发提交失败的条目回退逐秒重试一次', async () => {
  const calls = [];
  let failOnce = true;
  const tAtSend = [];
  const fetchImpl = async (url, init) => {
    if (String(url).indexOf('/mobileconf/getlist') >= 0) return confList(['41', '42', '43']);
    const form = new URLSearchParams(String((init && init.body) || ''));
    calls.push(form.get('cid'));
    if (form.get('cid') === '41') {
      tAtSend.push(Number(form.get('t')));
      if (failOnce) { failOnce = false; return { ok: true, status: 200, json: async () => ({ success: false }) }; }
    }
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };
  const { ext } = setup({ fetch: fetchImpl });
  let fakeNow = 2000000;
  ext.global.nowSec = () => fakeNow;
  ext.global.sleep = async (ms) => { fakeNow = Math.floor(fakeNow + ms / 1000); };
  const acc = { name: ACC, steamId64: SID, identitySecret: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
  const resp = await ext.call('backgroundConfirm', acc, false, [{ id: '41' }, { id: '42' }, { id: '43' }], false);
  assert.equal(resp.ok, true, JSON.stringify(plain(resp)));
  assert.equal(calls.filter((x) => x === '41').length, 2, '失败条目只重试一次');
  assert.equal(calls.filter((x) => x === '42').length, 1, '成功条目不得重发');
  assert.equal(calls.filter((x) => x === '43').length, 1, '成功条目不得重发');
  assert.ok(tAtSend[1] > tAtSend[0], '重试使用更大的 t');
});

test('I8 携带 nonce 的确认直接提交，不再请求 getlist', async () => {
  const urls = [];
  const cks = [];
  const fetchImpl = async (url, init) => {
    urls.push(String(url));
    if (String(url).indexOf('/mobileconf/getlist') >= 0) return confList(['51', '52']);
    const form = new URLSearchParams(String((init && init.body) || ''));
    cks.push(form.get('ck'));
    return { ok: true, status: 200, json: async () => ({ success: true }) };
  };
  const { ext } = setup({ fetch: fetchImpl });
  const acc = { name: ACC, steamId64: SID, identitySecret: 'AAAAAAAAAAAAAAAAAAAAAAAAAAA=' };
  const resp = await ext.call('backgroundConfirm', acc, false, [{ id: '51', key: 'nk51' }, { id: '52', key: 'nk52' }], false);
  assert.equal(resp.ok, true, JSON.stringify(plain(resp)));
  assert.equal(urls.filter((u) => u.indexOf('/mobileconf/getlist') >= 0).length, 0, '带 nonce 时不应再拉列表');
  assert.deepEqual(cks.slice().sort(), ['nk51', 'nk52'], '提交使用弹窗传来的 nonce');
});

test('I3 令牌已过期的 steamLoginSecure 不算已登录', async () => {
  const past = Math.floor(Date.now() / 1000) - 3600;
  const dead = setup({
    cookies: [{ name: 'steamLoginSecure', domain: 'store.steampowered.com', hostOnly: true, value: encodeURIComponent(SID + '||' + jwt({ exp: past })) }]
  });
  assert.equal(await dead.ext.call('extractSteamIdFromCookies'), '', '过期令牌不能算已登录');
  const alive = setup({
    cookies: [{ name: 'steamLoginSecure', domain: 'store.steampowered.com', hostOnly: true, value: encodeURIComponent(SID + '||' + jwt({ exp: past + 7200 })) }]
  });
  assert.equal(await alive.ext.call('extractSteamIdFromCookies'), SID);
});

test('I4 过期且没有续期凭据的会话要能被界面点名', async () => {
  const past = Math.floor(Date.now() / 1000) - 3600;
  const dead = encodeURIComponent(SID + '||' + jwt({ exp: past }));
  const live = encodeURIComponent(SID + '||' + jwt({ exp: past + 7200 }));
  const { ext } = setup();
  const names = await ext.call('expiredSessionNames', {
    dead: { cookies: [{ name: 'steamLoginSecure', value: dead }] },
    revivable: { refreshToken: 'rt', cookies: [{ name: 'steamLoginSecure', value: dead }] },
    alive: { cookies: [{ name: 'steamLoginSecure', value: live }] }
  });
  assert.deepEqual(plain(names), ['dead']);
});

// ---------- J. 手动切换永不被限流拦截 ----------
test('J2 用户手动切换每次都照常发续期请求', async () => {
  const { ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [] } } }
  });
  let renewCalled = 0;
  ext.global.SteamAuth.renewViaRefreshToken = async () => { renewCalled++; return { ok: false, msg: 'stub' }; };
  ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(renewCalled, 1, '手动切换必须照常发续期请求');
});

test('I5 浏览器静默拒收写入时必须由回读发现', async () => {
  const { env, ext } = setup();
  const realSet = env.chrome.cookies.set;
  env.chrome.cookies.set = async (d) => {
    if (String(d.url || '').indexOf('steam.tv') >= 0) return null;   // 模拟 Chrome 拒收
    return realSet(d);
  };
  const failed = await ext.call('writeAuthCookies', [
    { name: 'steamLoginSecure', value: SID + '||t1', domain: 'store.steampowered.com', path: '/', hostOnly: true },
    { name: 'steamLoginSecure', value: SID + '||t2', domain: 'steam.tv', path: '/', hostOnly: true }
  ], 0);
  assert.equal(failed.length, 1, JSON.stringify(plain(failed)));
  assert.match(String(failed[0]), /steam.tv.*写后回读为空/);
});

// ---------- L. 页面上下文：有 Steam 页面就复用，没有就打开商店页并保留 ----------
function stubPageMint(env, opts) {
  const o = opts || {};
  const seen = { injected: [], created: [], removed: [], createOpts: [] };
  env.chrome.tabs.get = async (id) => ({ id: id, status: 'complete', url: o.urlOf || 'https://store.steampowered.com/' });
  env.chrome.tabs.query = o.query || (async () => []);
  env.chrome.tabs.create = async (op) => { seen.created.push(op.url); seen.createOpts.push(op); return { id: 77 }; };
  env.chrome.tabs.remove = async (id) => { seen.removed.push(id); };
  env.chrome.scripting = {
    executeScript: async (op) => { seen.injected.push(op.target.tabId); return [{ result: { ok: true, transfers: 1, transferDiag: [] } }]; }
  };
  return seen;
}

test('L1 没有 Steam 页面时打开 store.steampowered.com 标签页换取，且不关闭它', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env);
  const out = await ext.call('pageMintWebCookies', 'sid-x', 'rt-x', SID);
  assert.equal(out.ok, true);
  assert.deepEqual(seen.created, ['https://store.steampowered.com/'], '必须打开商店页面');
  assert.equal(seen.createOpts[0].active, false, '不得抢焦点');
  assert.deepEqual(seen.injected, [77], '必须在自己打开的页面里换取');
  assert.deepEqual(seen.removed, [], '这个页面保留，不得关闭');
  assert.match(diagText(env), /打开 store\.steampowered\.com 页面承载换取/);
});

test('L2 已有 Steam 页面时直接复用，不再新开页面', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env, {
    urlOf: 'https://steamcommunity.com/',
    query: async (q) => (q && q.url ? [{ id: 12, status: 'complete', url: 'https://steamcommunity.com/' }] : [])
  });
  const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  assert.equal(out.ok, true);
  assert.deepEqual(seen.created, [], '已有 Steam 页面时不得新开');
  assert.deepEqual(seen.injected, [12], '必须复用已打开的页面');
  assert.deepEqual(seen.removed, [], '复用的页面不得关闭');
  assert.match(diagText(env), /借用已打开的 https:\/\/steamcommunity\.com 标签页/);
});
test('L3 页面通道可用 → 不试后台链路（不白等 3~7 秒）', async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(String(url)); return { ok: true, status: 200, text: async () => '{"success":true}', json: async () => ({}) }; };
  const { env, ext } = setup({ fetch: fetchImpl });
  await env.chrome.storage.session.set({ backendMint: { failAt: Date.now() } });
  stubPageMint(env);
  env.chrome.scripting = {
    executeScript: async () => [{ result: { ok: true, count: 1, transfers: [{ url: 'https://store.steampowered.com/login/settoken', status: 200, body: '{"result":1}' }] } }]
  };
  const out = await ext.global.SteamAuth.renewViaRefreshToken('rt-1', SID);
  assert.equal(out.ok, true, JSON.stringify(plain(out)));
  assert.deepEqual(urls.filter((u) => u.indexOf('finalizelogin') >= 0), [], '最近失败过就不该再试后台');
  assert.equal(out.mintPath, '页面上下文');
});

test('L3b 页面通道失败时后台兜底仍受「最近失败过」门闸约束', async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(String(url)); return { ok: true, status: 200, text: async () => '{"success":true}', json: async () => ({}) }; };
  const { env, ext } = setup({ fetch: fetchImpl });
  await env.chrome.storage.session.set({ backendMint: { failAt: Date.now() } });
  stubPageMint(env);
  env.chrome.scripting = { executeScript: async () => { throw new Error('执行失败'); } };
  const out = await ext.global.SteamAuth.renewViaRefreshToken('rt-1', SID);
  assert.equal(out.ok, false, '两条通道都不可用时必须判失败');
  assert.deepEqual(urls.filter((u) => u.indexOf('finalizelogin') >= 0), [], '最近失败过就不该再试后台');
});

test('L4 注入不等整页加载：页面还没 complete 也照样换取成功', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env);
  let injects = 0;
  env.chrome.tabs.get = async (id) => ({ id: id, status: 'loading' });   // 一直是 loading
  env.chrome.scripting = {
    executeScript: async (op) => {
      injects++;
      if (injects < 3) throw new Error('Cannot access contents of the page');   // 文档还没建立
      seen.injected.push(op.target.tabId);
      return [{ result: { ok: true, transfers: 5, transferDiag: [] } }];
    }
  };
  const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  assert.equal(out.ok, true, JSON.stringify(plain(out)));
  assert.equal(injects, 3, '应当在文档可用时立刻注入，而不是等 status=complete');
  assert.deepEqual(seen.injected, [77]);
  assert.match(diagText(env), /就绪 \d+ms，换取结束/);
});

// 2026-11-21 21:04 真机：5 个域里只有 steamcommunity.com 的 settoken 失败，整轮续期被判失败回滚，
// 退回 30 秒级的密码登录。settoken 幂等，失败的域值得单独再试一次。
test('L5 单个域整轮失败后单独重试一次，不让一次抖动作废整条会话', async () => {
  let communityCalls = 0;
  const jsonResp = (obj, status) => ({
    ok: (status || 200) < 400,
    status: status || 200,
    url: '',
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(obj),
    json: async () => obj
  });
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.indexOf('/jwt/finalizelogin') >= 0) {
      return jsonResp({ transfer_info: [
        { url: 'https://store.steampowered.com/login/settoken', params: { nonce: 'a', auth: 'b' } },
        { url: 'https://steamcommunity.com/login/settoken', params: { nonce: 'c', auth: 'd' } }
      ], steamID: SID });
    }
    if (u.indexOf('steamcommunity.com/login/settoken') >= 0) {
      communityCalls++;
      // 第一轮：3 次重试 + 2 个变体全部失败；第二轮（单域重试）成功
      if (communityCalls <= 5) return jsonResp({ result: 8 }, 500);
      return jsonResp({ result: 1 });
    }
    if (u.indexOf('/login/settoken') >= 0) return jsonResp({ result: 1 });
    return jsonResp({});
  };
  const { ext } = setup({ fetch: fetchImpl });
  const resp = await ext.global.SteamAuth.finalizeLogin('rt', 'sid', SID, undefined, { withCookies: true });
  assert.equal(resp.ok, true, JSON.stringify(plain(resp)));
  assert.equal(resp.transfers, 2);
  assert.deepEqual(plain(resp.failed || []), []);
  assert.equal(communityCalls, 6, '社区域应当被单独重试一次（首轮 5 次 + 重试 1 次），实际=' + communityCalls);
});

test('M1 缓存里有未过期的本账户登录 cookie → 直接写回，不发网络请求', async () => {
  const urls = [];
  const fetchImpl = async (u) => { urls.push(String(u)); return { ok: true, status: 200, json: async () => ({}) }; };
  const future = Math.floor(Date.now() / 1000) + 3600;
  const token = 'h.' + Buffer.from(JSON.stringify({ exp: future }), 'utf8').toString('base64url') + '.s';
  const { env, ext } = setup({
    fetch: fetchImpl,
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [
      ...loginCookies(SID, token)
    ] } } },
    cookies: [{ name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID_OLD + '||old', hostOnly: true }]
  });
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, true, JSON.stringify(plain(res)));
  assert.equal(res.via, 'cache_replay');
  assert.deepEqual(urls, [], '缓存重放不得发网络请求');
  assert.equal(env.jarValue('steamLoginSecure', 'https://store.steampowered.com/'), SID + '||' + token);
  await flushDiag(ext);
  assert.match(diagText(env), /路径=缓存重放/);
  assert.match(diagText(env), /相位 读取 \d+ms \/ 探测 \d+ms \/ 列 \d+ms \/ 清空 \d+ms \/ 写入 \d+ms \/ 核对 \d+ms \/ 保存 \d+ms \/ 提交 \d+ms/);
  assert.equal((env.stored('sessions') || {})[ACC].updatedAt, undefined, '缓存重放不改写 sessions');
});

test('M2 缓存里的令牌已过期 → 不走重放，落到续期', async () => {
  const past = Math.floor(Date.now() / 1000) - 3600;
  const dead = 'h.' + Buffer.from(JSON.stringify({ exp: past }), 'utf8').toString('base64url') + '.s';
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [
      { name: 'steamLoginSecure', value: SID + '||' + dead, domain: 'store.steampowered.com', path: '/', hostOnly: true }
    ] } } }
  });
  let renewCalled = 0;
  ext.global.SteamAuth.renewViaRefreshToken = async () => { renewCalled++; return { ok: false, msg: 'stub' }; };
  ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(renewCalled, 1, '过期令牌必须落到续期');
  assert.doesNotMatch(diagText(env), /路径=缓存重放/);
});

test('M3 缓存重放被挡的原因可逐项区分', () => {
  const { ext } = setup();
  const past = Math.floor(Date.now() / 1000) - 3600;
  const dead = 'h.' + Buffer.from(JSON.stringify({ exp: past }), 'utf8').toString('base64url') + '.s';
  const future = Math.floor(Date.now() / 1000) + 3600;
  const live = 'h.' + Buffer.from(JSON.stringify({ exp: future }), 'utf8').toString('base64url') + '.s';
  const R = (...a) => ext.call('replayBlockReason', ...a);
  assert.equal(R({ cookies: loginCookies(SID, live) }, SID, true), '强制切换');
  assert.equal(R(null, SID, false), '无会话缓存');
  assert.equal(R({ cookies: [] }, '', false), '缺少 SteamID');
  assert.equal(R({ cookies: loginCookies(SID, live), revokedAt: Date.now() }, SID, false), '会话已撤销');
  assert.equal(R({ cookies: [{ name: 'steamLoginSecure', value: SID_OLD + '||' + live, domain: 'store.steampowered.com', path: '/', hostOnly: true }] }, SID, false), '缓存缺少 steamLoginSecure');
  assert.equal(R({ cookies: [{ name: 'steamLoginSecure', value: SID + '||' + live, domain: 'store.steampowered.com', path: '/', hostOnly: true }] }, SID, false), '五域不全');
  assert.equal(R({ cookies: loginCookies(SID, dead) }, SID, false), '令牌已过期');
  assert.equal(R({ cookies: loginCookies(SID, live) }, SID, false), '');
});

test('M4 续期复用探测阶段列过的 jar 清单当快照，并记录未走重放的原因', async () => {
  const past = Math.floor(Date.now() / 1000) - 3600;
  const dead = 'h.' + Buffer.from(JSON.stringify({ exp: past }), 'utf8').toString('base64url') + '.s';
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt-live', cookies: loginCookies(SID, dead) } } },
    cookies: loginCookies(SID, dead)
  });
  let getAll = 0;
  const origGetAll = env.chrome.cookies.getAll;
  env.chrome.cookies.getAll = function (f) { getAll++; return origGetAll.call(env.chrome.cookies, f); };
  ext.global.SteamAuth.renewViaRefreshToken = async () => {
    await seedLoginCookies(env.chrome, SID, 'tok-fresh');
    return { ok: true, refreshToken: 'rt-next', mintPath: '页面上下文', mintTiming: { backendMs: 0, pageMs: 120 } };
  };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, true, JSON.stringify(plain(res)));
  assert.equal(res.via, 'refresh_token');
  assert.equal(getAll, 6, '整读只应有探测与续期后的抓取各一轮（每轮 3 个域过滤），快照必须复用探测清单');
  await flushDiag(ext);
  assert.match(diagText(env), /未走缓存重放：令牌已过期/);
});

// ---------- T. 凭据保护与判定码 ----------
test('T1 页面注入失败（借到的标签页是错误页）不得销毁 refresh_token', async () => {
  const { env, ext } = setup({ local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt-keep', cookies: [] } } } });
  ext.global.SteamAuth.renewViaRefreshToken = async () => ({ ok: false, msg: '页面上下文执行失败：Frame with ID 0 is showing error page' });
  ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  for (let i = 0; i < 3; i++) await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  const stored = (await env.chrome.storage.local.get(['sessions'])).sessions;
  assert.equal(stored[ACC].refreshToken, 'rt-keep', '扩展侧失败绝不能清掉凭据');
  assert.doesNotMatch(diagText(env), /已停用/);
});

test('T2 settoken 回 HTTP 200 但 result=8 → 判失败并写明结果码', async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.indexOf('/jwt/finalizelogin') >= 0) {
      return {
        ok: true, status: 200,
        headers: { get: () => 'application/json' },
        text: async () => '',
        json: async () => ({ transfer_info: [{ url: 'https://store.steampowered.com/login/settoken', params: { nonce: 'a', auth: 'b' } }], steamID: SID })
      };
    }
    return { ok: true, status: 200, url: u, redirected: false, headers: { get: () => 'application/json' }, text: async () => '{"result":8}' };
  };
  const { ext } = setup({ fetch: fetchImpl });
  const resp = await ext.global.SteamAuth.finalizeLogin('rt', 'sid', SID, undefined, { withCookies: true });
  assert.equal(resp.ok, false, JSON.stringify(plain(resp)));
  assert.match(String(resp.msg), /result=8/);
});

test('T3 借到的标签页是错误页 → 改开一张 store 页面重试，不把内部错误抛给用户', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env, {
    urlOf: 'chrome-error://chromewebdata/',
    query: async (q) => (q && q.url ? [{ id: 12, status: 'complete', url: 'chrome-error://chromewebdata/' }] : [])
  });
  env.chrome.scripting = {
    executeScript: async (op) => {
      if (op.target.tabId === 12) throw new Error('Frame with ID 0 is showing error page');
      seen.injected.push(op.target.tabId);
      return [{ result: { ok: true, count: 1, transfers: [{ url: 'https://store.steampowered.com/login/settoken', status: 200, body: '{"result":1}' }] } }];
    }
  };
  const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  assert.equal(out.ok, true, JSON.stringify(plain(out)));
  assert.deepEqual(seen.created, ['https://store.steampowered.com/'], '错误页不能复用，必须换一张新页面');
  assert.deepEqual(seen.injected, [77]);
});

test('T4 Steam 明确拒绝 refresh_token → 标记失效但不清空凭据', async () => {
  const { env, ext } = setup({ local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt-x', cookies: [] } } } });
  const sessions = (await env.chrome.storage.local.get(['sessions'])).sessions;
  await ext.call('markRenewFailure', ACC, sessions, 'token');
  await ext.call('markRenewFailure', ACC, sessions, 'token');
  assert.equal(sessions[ACC].refreshToken, 'rt-x', '凭据只能标记，不能由扩展自行删除');
  assert.ok(sessions[ACC].refreshTokenInvalid, '必须留下失效标记');
});

// ---------- Q. 10 秒硬预算：坏页立刻换、单页等待有上限 ----------
test('Q1 借到的页面是错误页时立刻换页，不再把同一张坏页重试满 20 秒', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env, {
    urlOf: 'https://steamcommunity.com/',
    query: async (q) => (q && q.url ? [{ id: 12, status: 'complete', url: 'https://steamcommunity.com/' }] : [])
  });
  let tries = 0;
  env.chrome.scripting = {
    executeScript: async () => { tries++; throw new Error('Frame with ID 0 is showing error page'); }
  };
  const t0 = Date.now();
  const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  const ms = Date.now() - t0;
  assert.equal(out.ok, false);
  assert.deepEqual(seen.created, ['https://store.steampowered.com/'], '坏页要换成自己开的 store 页面');
  assert.ok(ms < 2000, '坏页必须立刻放弃，实际耗时 ' + ms + 'ms');
  assert.ok(tries <= 3, '每张坏页最多试一次，实际尝试 ' + tries + ' 次');
});

test('Q2 单张页面注入最多等 3 秒，不会把切换拖成 20 秒以上', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env, {
    urlOf: 'https://steamcommunity.com/',
    query: async (q) => (q && q.url ? [{ id: 12, status: 'complete', url: 'https://steamcommunity.com/' }] : [])
  });
  let tries = 0;
  env.chrome.scripting = {
    executeScript: async () => { tries++; throw new Error('Cannot access contents of the page'); }
  };
  const t0 = Date.now();
  const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  const ms = Date.now() - t0;
  assert.equal(out.ok, false);
  assert.deepEqual(seen.created, ['https://store.steampowered.com/']);
  assert.ok(ms < 9000, '两张页面的等待总和必须有上限，实际耗时 ' + ms + 'ms');
  assert.ok(tries <= 70, '重试次数必须有上限，实际尝试 ' + tries + ' 次');
});

// ---------- N. 没有缓存时：承载换取的页面与登录请求并行准备 ----------
test('N1 没有可用缓存 → 页面在续期请求之前就开始准备，全程只开一次', async () => {
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [] } } }
  });
  const seen = stubPageMint(env);
  let createdWhenRenewStarted = -1;
  ext.global.SteamAuth.renewViaRefreshToken = async () => {
    createdWhenRenewStarted = seen.created.length;
    const r = await env.chrome.scripting.executeScript({ target: { tabId: seen.injected[0] || 0 } });
    return { ok: false, msg: 'stub', pageResult: r };
  };
  ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(createdWhenRenewStarted, 1, '续期请求发出时承载页面应该已经在开（预热）');
  assert.equal(seen.created.length, 1, '全程只开一个页面，实际=' + JSON.stringify(seen.created));
  assert.equal(seen.createOpts[0].active, false, '不得抢焦点');
  assert.match(diagText(env), /预热 store\.steampowered\.com 页面/);
});

// ---------- O. cookie IPC 并发化 + RSA 公钥预取 ----------
// 记录最大在途数：串行实现恒为 1，并发实现大于 1（比计时断言稳，不受机器负载影响）
function trackConcurrency(env, delayMs) {
  const stat = { get: 0, getAll: 0, maxGet: 0, maxGetAll: 0 };
  const cookies = env.chrome.cookies;
  const wrap = (kind, maxKey, fn) => async function (details) {
    stat[kind]++;
    if (stat[kind] > stat[maxKey]) stat[maxKey] = stat[kind];
    try {
      await new Promise((r) => setTimeout(r, delayMs || 5));
      return await fn(details);
    } finally { stat[kind]--; }
  };
  const origGet = cookies.get.bind(cookies);
  const origGetAll = cookies.getAll.bind(cookies);
  cookies.get = wrap('get', 'maxGet', origGet);
  cookies.getAll = wrap('getAll', 'maxGetAll', origGetAll);
  return stat;
}

function apiResp(bytes, headers) {
  const h = headers || {};
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (h[String(k).toLowerCase()] == null ? null : h[String(k).toLowerCase()]) },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    text: async () => ''
  };
}
function pbLen(field, str) {
  const raw = Buffer.from(String(str), 'utf8');
  const head = [(field << 3) | 2];
  let n = raw.length;
  while (n > 127) { head.push((n & 127) | 128); n >>= 7; }
  head.push(n);
  return Buffer.concat([Buffer.from(head), raw]);
}
function pbVarint(field, value) {
  const out = [(field << 3) | 0];
  let v = Number(value);
  do { let b = v & 127; v = Math.floor(v / 128); if (v) b |= 128; out.push(b); } while (v);
  return Buffer.from(out);
}
const RSA_MOD = 'A'.repeat(172);
function fakeApi(counter, opts) {
  const o = opts || {};
  return async (url) => {
    const u = String(url);
    if (u.indexOf('GetPasswordRSAPublicKey') >= 0) {
      counter.rsa++;
      const body = Buffer.concat([pbLen(1, RSA_MOD), pbLen(2, '010001'), pbVarint(3, 99)]);
      return apiResp(body, { 'x-eresult': '1', date: new Date().toUTCString() });
    }
    counter.begin++;
    if (o.failFirstBegin && counter.begin === 1) {
      return apiResp(Buffer.alloc(0), { 'x-eresult': '8', 'x-error_message': 'InvalidParam' });
    }
    return apiResp(pbVarint(1, 12345), { 'x-eresult': '1' });
  };
}

test('O1 auditAuthCookies 五域并发回读，结果顺序不变', async () => {
  const { env, ext } = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID + '||a', hostOnly: true },
      { name: 'steamLoginSecure', domain: 'help.steampowered.com', value: SID + '||b', hostOnly: true },
      { name: 'steamLoginSecure', domain: 'checkout.steampowered.com', value: SID + '||c', hostOnly: true },
      { name: 'steamLoginSecure', domain: 'steamcommunity.com', value: SID + '||d', hostOnly: true },
      { name: 'steamLoginSecure', domain: 'steam.tv', value: SID + '||e', hostOnly: true }
    ]
  });
  const stat = trackConcurrency(env);
  const audit = await ext.call('auditAuthCookies', SID);
  assert.equal(audit.hardOk, true, JSON.stringify(plain(audit)));
  assert.deepEqual(plain(audit.ok), ['store.steampowered.com', 'help.steampowered.com', 'checkout.steampowered.com', 'steamcommunity.com', 'steam.tv']);
  assert.ok(stat.maxGet >= 3, '五个域必须并发回读，最大在途=' + stat.maxGet);
});

test('O2 captureAuthCookies 三个域过滤与客服域并发抓取', async () => {
  const { env, ext } = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID + '||a', hostOnly: true },
      { name: 'steamLoginSecure', domain: 'steamcommunity.com', value: SID + '||b', hostOnly: true },
      { name: 'sessionid', domain: 'steamcommunity.com', value: 's', hostOnly: true }
    ]
  });
  const stat = trackConcurrency(env);
  const out = await ext.call('captureAuthCookies', SID);
  assert.ok(Array.isArray(out) && out.length >= 3, JSON.stringify(plain(out)));
  assert.ok(stat.maxGetAll >= 3, '三个 getAll 必须并发，最大在途=' + stat.maxGetAll);
  assert.ok(stat.maxGet >= 3, '客服域三条 get 必须并发，最大在途=' + stat.maxGet);
});

test('O3 clearAuthCookies 清空 jar，残留探测只发往删过的宿主且并发', async () => {
  const { env, ext } = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: '.steampowered.com', value: SID + '||a' },
      { name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID + '||b', hostOnly: true }
    ]
  });
  const stat = trackConcurrency(env);
  await ext.call('clearAuthCookies');
  assert.equal(env.jar.length, 0, '清理后 jar 必须为空，实际=' + JSON.stringify(plain(env.jar)));
  assert.ok(stat.maxGet >= 2, '残留探测必须并发，最大在途=' + stat.maxGet);
  assert.ok(stat.get <= 4, '探测只发往删过的宿主与两个硬要求域，实际 ' + stat.get + ' 次');
});

test('O7 jar 本来就干净时，清空不发残留探测', async () => {
  const { env, ext } = setup({ cookies: [] });
  // SW 启动时会对账一次（reconcileFromCookies 读 store/community 两个域），先让它跑完再计次
  await new Promise((r) => setTimeout(r, 30));
  const stat = trackConcurrency(env);
  await ext.call('clearAuthCookies');
  assert.equal(stat.get, 0, '没有删过东西就不该探测，实际 ' + stat.get + ' 次');
  assert.equal(env.jar.length, 0);
});

test('O4 预取 RSA 公钥后 webLogin 不再重复请求公钥', async () => {
  const counter = { rsa: 0, begin: 0 };
  const { ext } = setup({ fetch: fakeApi(counter) });
  const auth = ext.global.SteamAuth;
  await auth.prefetchRsaKey('u1');
  assert.equal(counter.rsa, 1, '预取应当发出一次公钥请求');
  await auth.prefetchRsaKey('u1');
  assert.equal(counter.rsa, 1, '缓存期内不得重复请求公钥');
  try { await auth.webLogin({ username: 'u1', password: 'pw' }); } catch (e) { /* 后续步骤不在用例范围 */ }
  assert.equal(counter.rsa, 1, 'webLogin 应直接复用预取到的公钥');
});

test('O5 缓存的公钥被 Steam 拒时重取一次再试，不把失败留给用户', async () => {
  const counter = { rsa: 0, begin: 0 };
  const { ext } = setup({ fetch: fakeApi(counter, { failFirstBegin: true }) });
  const auth = ext.global.SteamAuth;
  await auth.prefetchRsaKey('u2');
  assert.equal(counter.rsa, 1);
  try { await auth.webLogin({ username: 'u2', password: 'pw' }); } catch (e) { /* 换新公钥后仍会停在后续步骤，这里只看重取次数 */ }
  assert.equal(counter.rsa, 2, '缓存公钥失败后必须重取公钥');
  assert.equal(counter.begin, 2, '必须用新公钥重试一次 BeginAuthSession');
});

test('O6 公钥预取不阻塞切换：预取悬停时切换照常走完', async () => {
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [] } } }
  });
  stubPageMint(env);
  const prefetched = [];
  ext.global.SteamAuth.prefetchRsaKey = (name) => { prefetched.push(name); return new Promise(() => {}); };
  ext.global.SteamAuth.renewViaRefreshToken = async () => ({ ok: false, msg: 'stub' });
  ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.deepEqual(prefetched, [ACC], '切换一开始就要预取本账户的公钥');
});

test('P1 资料刷新：force 绕过 6 小时缓存，改过的显示名写回并记 profileAt', async () => {
  const XML = '<profile><steamID64>' + SID + '</steamID64><steamID><![CDATA[NewName]]></steamID>'
    + '<avatarFull><![CDATA[https://cdn.example/new.jpg]]></avatarFull></profile>';
  let calls = 0;
  const env = setup({
    local: {
      accounts: [{ name: ACC, steamId64: SID, password: 'pw', personaName: 'OldName', avatar: 'https://cdn.example/old.jpg' }],
      profileCache: { [SID]: { avatar: 'https://cdn.example/old.jpg', personaName: 'OldName', at: Date.now(), failed: false } }
    },
    fetch: async () => { calls++; return { ok: true, status: 200, text: async () => XML }; }
  });
  const cached = await env.ext.call('fetchProfileCached', SID);
  assert.equal(cached.personaName, 'OldName', '缓存期内应返回缓存值');
  assert.equal(calls, 0, '未 force 时不得发请求');
  const ok = await env.ext.call('refreshAccountProfile', ACC, SID);
  assert.equal(ok, true);
  assert.equal(calls, 1, 'force 必须绕过 6 小时缓存');
  const accs = (await env.chrome.storage.local.get(['accounts'])).accounts;
  assert.equal(accs[0].personaName, 'NewName');
  assert.equal(accs[0].avatar, 'https://cdn.example/new.jpg');
  assert.ok(Number(accs[0].profileAt) > 0, '必须记 profileAt，供弹窗判断是否补刷');
});

test('P2 强制刷新绕开浏览器缓存：URL 带时间戳且声明 no-store', async () => {
  const seen = [];
  const env = setup({
    fetch: async (url, init) => {
      seen.push({ url: String(url), cache: init && init.cache });
      return { ok: true, status: 200, text: async () => '<profile><steamID><![CDATA[X]]></steamID></profile>' };
    }
  });
  await env.ext.call('refreshAccountProfile', ACC, SID);
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /[?&]cb=\d+/, '强制刷新必须带时间戳，否则会命中 HTTP 缓存');
  assert.equal(seen[0].cache, 'no-store');
});

test('P3 资料刷新卡住也不拖住切换：切换一拿到结果就返回', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const token = 'h.' + Buffer.from(JSON.stringify({ exp: future }), 'utf8').toString('base64url') + '.s';
  let profiles = 0;
  const { ext } = setup({
    fetch: async (u) => {
      if (String(u).indexOf('?xml=1') >= 0) { profiles++; return new Promise(() => {}); }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [
      ...loginCookies(SID, token)
    ] } } }
  });
  const t0 = Date.now();
  const r = await ext.call('doSwitchToAccount', ACC);
  const ms = Date.now() - t0;
  assert.equal(r.ok, true, JSON.stringify(plain(r)));
  assert.equal(profiles, 1, '切换时应当发起一次资料刷新');
  assert.ok(ms < 500, '切换不得等待资料刷新，实际 ' + ms + 'ms');
});

// ---------- V. 弹窗绘制 ----------
// 真机故障：切换成功后 switchAccount 的 render() 与后台 PROFILE_UPDATED 触发的 render() 并发，
// 两次都先清空、都追加，4 个账户就显示成 8 行。这里用最小假 DOM 复现同一条时序。
function popupFixture(accounts, locale) {
  const loc = locale === 'en' ? 'en' : 'zh_CN';
  const makeEl = () => {
    const cls = new Set();
    const e = {
      children: [], className: '', textContent: '', value: '', src: '', alt: '', title: '',
      disabled: false, onclick: null, onchange: null, dataset: {}, style: {},
      classList: {
        add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c),
        toggle: (c, on) => (on === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : (on ? cls.add(c) : cls.delete(c)))
      },
      appendChild: (c) => { e.children.push(c); return c; },
      querySelectorAll: () => [], querySelector: () => null,
      addEventListener: () => {}, focus: () => {}, select: () => {}, remove: () => {}
    };
    Object.defineProperty(e, 'innerHTML', { get: () => '', set: () => { e.children.length = 0; } });
    return e;
  };
  const cache = new Map();
  const document = {
    querySelector(sel) { if (!cache.has(sel)) cache.set(sel, makeEl()); return cache.get(sel); },
    createElement: () => makeEl(),
    addEventListener: () => {}
  };
  const chrome = {
    i18n: {
      getUILanguage: () => (loc === 'en' ? 'en-US' : 'zh-CN'),
      getMessage: (key) => {
        const m = TEST_LOCALES[loc][key];
        return m ? String(m.message || '') : '';
      }
    },
    runtime: {
      lastError: undefined,
      getURL: (p) => p,
      onMessage: { addListener: () => {} },
      sendMessage(msg, cb) {
        setTimeout(() => {
          if (msg.type === 'GET_STATE') cb({ accounts: accounts, observedSteamId: '', expiredSessions: [] });
          else if (msg.type === 'FETCH_PROFILE') cb({ avatar: '', personaName: '' });
          else cb({ ok: true });
        }, 15);
      }
    }
  };
  const ctx = vm.createContext({ document, chrome, setTimeout, clearTimeout, setInterval, clearInterval, console, Date, Math, JSON, Promise, RegExp, String, Number, Array, Object, Error });
  const file = path.resolve(EXT_DIR, 'popup', 'popup.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return { document, ctx };
}

test('V1 并发两次 render 不得把账户列表画两遍', async () => {
  const accounts = ['a', 'b', 'c', 'd'].map((n) => ({ name: n, steamId64: '765' + n, personaName: n.toUpperCase(), avatar: 'x', hasSharedSecret: true, hasIdentitySecret: true }));
  const fx = popupFixture(accounts);
  const listEl = fx.document.querySelector('#list');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(listEl.children.length, accounts.length, '首次绘制行数不对');
  await Promise.all([fx.ctx.render(), fx.ctx.render()]);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(listEl.children.length, accounts.length, '并发绘制把列表画了两遍');
});

// ---------- W. 页面内分级等待：核心两域必等，次要域不拖住切换 ----------
function pageFetchStub(opts) {
  const o = opts || {};
  const slow = o.slow || [];
  const delay = o.delay || {};
  const list = [
    'https://store.steampowered.com/login/settoken',
    'https://steamcommunity.com/login/settoken',
    'https://help.steampowered.com/login/settoken',
    'https://checkout.steampowered.com/login/settoken',
    'https://steam.tv/login/settoken'
  ];
  const okBody = { ok: true, status: 200, text: async () => '{"result":1}' };
  return async (url) => {
    const u = String(url);
    if (u.indexOf('finalizelogin') >= 0) {
      return { ok: true, status: 200, json: async () => ({ steamID: SID, transfer_info: list.map((x) => ({ url: x, params: { nonce: 'n', auth: 'a' } })) }) };
    }
    const host = new URL(u).host;
    if (delay[host]) return new Promise((res) => setTimeout(() => res(okBody), delay[host]));
    if (slow.indexOf(host) >= 0) return new Promise((res) => setTimeout(() => res(okBody), o.slowMs || 3000));
    return okBody;
  };
}

test('W1 次要域挂住且预算到点 → 判未完成并列出缺域', async () => {
  const fetchImpl = pageFetchStub({ slow: ['help.steampowered.com', 'checkout.steampowered.com', 'steam.tv'], slowMs: 3000 });
  const { ext } = setup({ fetch: fetchImpl });
  const t0 = Date.now();
  const out = await ext.call('pageMint', { refreshToken: 'rt', sessionId: 's', steamid: SID, deadline: Date.now() + 900 });
  const ms = Date.now() - t0;
  assert.equal(out.ok, false, JSON.stringify(plain(out)));
  assert.ok(ms < 2000, '预算到点必须收手，实际 ' + ms + 'ms');
  assert.equal(out.transfers.length, 2, JSON.stringify(plain(out.transfers)));
  assert.equal(out.pending.length, 3, JSON.stringify(out.pending));
  assert.equal(out.aborted, true);
  assert.ok(out.pending.join(' ').indexOf('steam.tv') >= 0);
});

test('W2 核心域慢时仍然等它，不提前返回', async () => {
  const fetchImpl = pageFetchStub({ delay: { 'steamcommunity.com': 700 }, slow: ['help.steampowered.com'] });
  const { ext } = setup({ fetch: fetchImpl });
  const t0 = Date.now();
  const out = await ext.call('pageMint', { refreshToken: 'rt', sessionId: 's', steamid: SID });
  const ms = Date.now() - t0;
  assert.ok(ms >= 650, '核心域 700ms 才回来，必须等到它，实际 ' + ms + 'ms');
  const urls = out.transfers.map((t) => String(t.url)).join(' ');
  assert.match(urls, /steamcommunity\.com/);
  assert.equal(out.pending.indexOf('https://steamcommunity.com/login/settoken') >= 0, false, '核心域不得算在途');
});

test('W3 缺域换取判失败：留痕并带出到切换结果', async () => {
  const { env, ext } = setup({ fetch: async () => ({ ok: true, status: 200, text: async () => '{"result":1}', json: async () => ({}) }) });
  stubPageMint(env);
  env.chrome.scripting = {
    executeScript: async () => [{ result: { ok: false, count: 5, pageMs: 20, transfers: [
      { url: 'https://store.steampowered.com/login/settoken', status: 200, body: '{"result":1}' },
      { url: 'https://steamcommunity.com/login/settoken', status: 200, body: '{"result":1}' }
    ], pending: ['https://help.steampowered.com/login/settoken', 'https://checkout.steampowered.com/login/settoken', 'https://steam.tv/login/settoken'] } }]
  };
  const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  assert.equal(out.ok, false, JSON.stringify(plain(out)));
  assert.match(diagText(env), /未落地 3 个域仍在途：help\.steampowered\.com \/ checkout\.steampowered\.com \/ steam\.tv/);
  const fin = await ext.global.SteamAuth.renewViaRefreshToken('rt', SID);
  assert.equal(fin.ok, false, JSON.stringify(plain(fin)));
  assert.match(String(fin.msg), /页面上下文换取不完整：缺 /);
  assert.match(String(fin.msg), /help\.steampowered\.com/);
  await ext.call('warnPartialTransfers', '切换 X', { failedTransfers: [], pendingTransfers: ['https://help.steampowered.com/login/settoken'] });
  assert.match(diagText(env), /切换 X：1 个域未落地/);
});
// ---------- Y. 会话寿命与令牌接续 ----------
test('Y1 缓存没有有效期时，按 cookie 内 JWT 的 exp 写回', async () => {
  const { env, ext } = setup();
  const exp = Math.floor(Date.now() / 1000) + 7200;
  await ext.call('writeAuthCookies', [
    { name: 'steamLoginSecure', value: encodeURIComponent(SID + '||' + jwt({ exp })), domain: 'store.steampowered.com', path: '/', hostOnly: true }
  ], 0);
  assert.equal(env.setCalls.length, 1);
  assert.equal(env.setCalls[0].expirationDate, exp, '长寿命令牌不能被写成会话 cookie');
});

test('Y2 续期后 jar 里的 refresh_token 换了 → 接住新的', async () => {
  const newRt = jwt({ exp: Math.floor(Date.now() / 1000) + 86400 });
  const { env, ext } = setup({ local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt-old', cookies: [] } } } });
  ext.global.SteamAuth.renewViaRefreshToken = async () => {
    for (const host of LOGIN_HOSTS) {
      await env.chrome.cookies.set({ url: 'https://' + host + '/', name: 'steamLoginSecure', value: SID + '||tok', path: '/', secure: true, httpOnly: true });
      await env.chrome.cookies.set({ url: 'https://' + host + '/', name: 'sessionid', value: 's-' + host, path: '/', secure: true });
    }
    await env.chrome.cookies.set({ url: 'https://login.steampowered.com/', name: 'steamRefresh_steam', value: newRt, path: '/', secure: true, httpOnly: true });
    return { ok: true };
  };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, true, JSON.stringify(plain(res)));
  assert.equal((env.stored('sessions') || {})[ACC].refreshToken, newRt);
  assert.match(diagText(env), /已接住新的一枚/);
});


test('Y3 抓取保留本账户的 steamRefresh_steam（令牌链不断）', async () => {
  const { ext } = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID + '||' + jwt({ exp: Math.floor(Date.now() / 1000) + 7200 }), hostOnly: true },
      { name: 'steamRefresh_steam', domain: 'login.steampowered.com', value: jwt({ exp: Math.floor(Date.now() / 1000) + 86400 }), hostOnly: true }
    ]
  });
  const list = await ext.call('captureAuthCookies', SID);
  assert.equal(list.filter((c) => c.name === 'steamRefresh_steam').length, 1, '续期凭据必须跟会话一起存下来');
});

test('Y4 别人的或已过期的 steamRefresh_steam 不得收进缓存', async () => {
  const dead = jwt({ exp: Math.floor(Date.now() / 1000) - 60 });
  const { ext } = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID + '||' + jwt({ exp: Math.floor(Date.now() / 1000) + 7200 }), hostOnly: true },
      { name: 'steamRefresh_steam', domain: 'login.steampowered.com', value: dead, hostOnly: true }
    ]
  });
  assert.equal((await ext.call('captureAuthCookies', SID)).filter((c) => c.name === 'steamRefresh_steam').length, 0, '过期令牌不能留');
  const other = setup({
    cookies: [
      { name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID_OLD + '||' + jwt({ exp: Math.floor(Date.now() / 1000) + 7200 }), hostOnly: true },
      { name: 'steamRefresh_steam', domain: 'login.steampowered.com', value: jwt({ exp: Math.floor(Date.now() / 1000) + 86400 }), hostOnly: true }
    ]
  });
  assert.equal((await other.ext.call('captureAuthCookies', SID)).filter((c) => c.name === 'steamRefresh_steam').length, 0, '没有本账户登录 cookie 时不能收');
});

// ---------- Z. Steam 页面刷新范围 ----------
test('Z1 help 页强制重载、login 页跳过、刷新清单留日志', async () => {
  const env = createChrome({
    tabs: [
      { id: 1, url: 'https://store.steampowered.com/' },
      { id: 2, url: 'https://help.steampowered.com/zh-cn/faqs/view/abc#top' },
      { id: 3, url: 'https://help.steampowered.com/zh-cn/login/?redir=%2F' },
      { id: 4, url: 'https://login.steampowered.com/jwt/checktoken' }
    ],
    local: { settings: { reloadSteamTabsOnSwitch: true, restoreSessionOnStartup: true }, accounts: [], sessions: {} }
  });
  const hard = [];
  const nav = [];
  env.chrome.tabs.reload = async (id, info) => { hard.push({ id: id, info: info }); };
  env.chrome.tabs.update = async (id) => { nav.push(id); };
  const ext = loadExtension({ chrome: env.chrome });
  const tabs = await ext.call('refreshSteamTabs');
  assert.deepEqual(plain(tabs.map((t) => t.id)), [1, 2, 3]);
  // 1 号是地址没变的 store 页：必须 reload，tabs.update 传同地址是空操作
  assert.deepEqual(hard.map((h) => h.id), [1, 2, 3]);
  assert.equal(hard.every((h) => h.info && h.info.bypassCache === true), true);
  assert.deepEqual(nav, []);
  const log = diagText(env);
  assert.match(log, /已刷新 3 个 Steam 页面：/);
  assert.match(log, /help\.steampowered\.com\/zh-cn\/login\//);
  assert.doesNotMatch(log, /login\.steampowered\.com/);
});

test('Z2 help 页强制重载失败要留痕', async () => {
  const env = createChrome({
    tabs: [{ id: 5, url: 'https://help.steampowered.com/zh-cn/' }],
    local: { settings: { reloadSteamTabsOnSwitch: true, restoreSessionOnStartup: true }, accounts: [], sessions: {} }
  });
  env.chrome.tabs.reload = async () => { throw new Error('No tab with id: 5'); };
  const ext = loadExtension({ chrome: env.chrome });
  await ext.call('refreshSteamTabs');
  assert.match(diagText(env), /刷新 help\.steampowered\.com\/zh-cn\/ 失败：No tab with id: 5/);
});

// ---------- Z3. 设置页旧快照保存不得抹掉登录写入的 ID ----------
test('Z3 SAVE_ACCOUNTS 里 steamId64 为空时保留存储里的 ID', async () => {
  const { env, ext } = setup({ local: { accounts: [{ name: ACC, steamId64: '', password: 'pw' }], sessions: {} } });
  await ext.call('persistSteamId', ACC, SID);
  assert.equal(plain(env.stored('accounts'))[0].steamId64, SID, '登录成功后必须先写入 ID');
  // 设置页把它打开那一刻的旧快照（steamId64 为空）整表发回来
  const listener = env.messageListeners[0];
  const resp = await new Promise((resolve) => {
    listener({ type: 'SAVE_ACCOUNTS', accounts: [{ name: ACC, origName: '', steamId64: '', password: '' }] },
      { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/options.html' }, resolve);
  });
  assert.equal(resp.ok, true);
  assert.equal(plain(env.stored('accounts'))[0].steamId64, SID, '设置页的旧快照不能抹掉 ID');
});

// ---------- AA. 整份 maFile 底稿 ----------
test('AA1 SAVE_ACCOUNTS 保存整份 maFile', async () => {
  const { env } = setup({ local: { accounts: [{ name: ACC, steamId64: SID, password: 'pw' }], sessions: {} } });
  const mf = { account_name: ACC, steamid: SID, shared_secret: 'c2hhcmVk', identity_secret: 'aWRlbnQ=', revocation_code: 'R12345', serial_number: '987654', uri: 'otpauth://totp/Steam:' + ACC };
  const resp = await sendMsg(env, { type: 'SAVE_ACCOUNTS', accounts: [{ name: ACC, origName: '', steamId64: SID, maFile: mf }] });
  assert.equal(resp.ok, true);
  assert.deepEqual(plain(env.stored('accounts'))[0].maFile, mf);
});

test('AA2 SAVE_ACCOUNTS 不带 maFile 时保留已存的底稿', async () => {
  const mf = { revocation_code: 'R99999' };
  const { env } = setup({ local: { accounts: [{ name: ACC, steamId64: SID, password: 'pw', maFile: mf }], sessions: {} } });
  const resp = await sendMsg(env, { type: 'SAVE_ACCOUNTS', accounts: [{ name: ACC, origName: '', steamId64: SID, password: '' }] });
  assert.equal(resp.ok, true);
  assert.deepEqual(plain(env.stored('accounts'))[0].maFile, mf, '设置页旧快照不能抹掉底稿');
});

test('AA3 GET_REVOCATION_CODE 只认扩展页面，值取自 maFile', async () => {
  const { env } = setup({ local: { accounts: [{ name: ACC, steamId64: SID, maFile: { revocation_code: 'R24680' } }], sessions: {} } });
  const ok = await sendMsg(env, { type: 'GET_REVOCATION_CODE', name: ACC });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 'R24680');
  const denied = await sendMsg(env, { type: 'GET_REVOCATION_CODE', name: ACC }, { id: 'test-extension-id', url: 'https://store.steampowered.com/' });
  assert.equal(denied.ok, false);
  const miss = await sendMsg(env, { type: 'GET_REVOCATION_CODE', name: 'nobody' });
  assert.equal(miss.ok, false);
});

test('AA4 GET_MAFILE 返回整份底稿，没有底稿时失败', async () => {
  const mf = { account_name: ACC, revocation_code: 'R1' };
  const { env } = setup({ local: { accounts: [{ name: ACC, steamId64: SID, maFile: mf }], sessions: {} } });
  const r = await sendMsg(env, { type: 'GET_MAFILE', name: ACC });
  assert.equal(r.ok, true);
  assert.deepEqual(plain(r.maFile), mf);
  const none = setup({ local: { accounts: [{ name: ACC, steamId64: SID }], sessions: {} } });
  const r2 = await sendMsg(none.env, { type: 'GET_MAFILE', name: ACC });
  assert.equal(r2.ok, false);
});

test('AA5 删除令牌时连 maFile 底稿一起清掉', async () => {
  const { env } = setup({ local: { accounts: [{ name: ACC, sharedSecret: 's', identitySecret: 'i', maFile: { revocation_code: 'R' } }], sessions: {} } });
  const r = await sendMsg(env, { type: 'SAVE_ACCOUNTS', accounts: [{ name: ACC, origName: '', steamId64: '', clearToken: true }] });
  assert.equal(r.ok, true);
  const a = plain(env.stored('accounts'))[0];
  assert.equal(a.sharedSecret, '');
  assert.equal(a.maFile, undefined, '底稿里还躺着密钥，必须一起清');
});

// ---------- AC. 手动退出后的会话作废与强制重新登录 ----------
// 2026-12-07 真机：用户在 Steam 页面手动退出 Prohibit 后，插件仍把缓存里的登录 cookie 写回去，
// 弹窗报「已切换 ✅」但页面还是未登录；再点一次又命中「已经在该账户」的短路，永远出不来。
function futureToken() {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return 'h.' + Buffer.from(JSON.stringify({ exp }), 'utf8').toString('base64url') + '.s';
}

test('AC1 手动退出（身份变空）→ 该账户的缓存会话被标记作废', async () => {
  const token = futureToken();
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [
      { name: 'steamLoginSecure', value: SID + '||' + token, domain: 'store.steampowered.com', path: '/', hostOnly: true, secure: true, httpOnly: true }
    ] } } }
  });
  // 上一次观测到浏览器登录的是本账户，现在 jar 里已经空了（= 用户刚刚手动退出）
  await env.chrome.storage.session.set({ authObservedSid: SID });
  await ext.call('onAuthCookiesChanged');
  const sess = (await env.chrome.storage.local.get(['sessions'])).sessions[ACC];
  assert.ok(Number(sess.revokedAt || 0) > 0, '手动退出必须把缓存会话标记作废');
  assert.match(diagText(env), /登录 cookie 被手动清掉，缓存的会话已作废/);
});

test('AC2 会话被作废后 → 切换不再重放，落到续期', async () => {
  const token = futureToken();
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', revokedAt: Date.now(), cookies: [
      ...loginCookies(SID, token)
    ] } } }
  });
  let renewCalled = 0;
  ext.global.SteamAuth.renewViaRefreshToken = async () => { renewCalled++; return { ok: false, msg: 'stub' }; };
  ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(renewCalled, 1, '作废的会话必须落到续期，不能重放');
  assert.doesNotMatch(diagText(env), /路径=缓存重放/);
});

test('AC3 force 时即使浏览器已在目标账户也要真正重新领取', async () => {
  const jar = loginCookies(SID, 'cur');
  const mk = () => setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [] } } },
    cookies: jar
  });
  const plainRun = mk();
  const r0 = await plainRun.ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(r0.already, true, '不带 force 时仍在目标账户上短路');
  const forced = mk();
  let renewCalled = 0;
  forced.ext.global.SteamAuth.renewViaRefreshToken = async () => { renewCalled++; return { ok: false, msg: 'stub' }; };
  forced.ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  await forced.ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' }, true);
  assert.equal(renewCalled, 1, 'force 必须跳过「已经在该账户」的短路');
});

test('AC4 启动恢复跳过被手动退出作废的缓存会话', async () => {
  const { env, ext } = setup({
    local: { activeAccount: ACC, sessions: { [ACC]: { steamId64: SID, revokedAt: Date.now(), cookies: [
      { name: 'steamLoginSecure', value: SID + '||tok', domain: 'store.steampowered.com', path: '/', hostOnly: true }
    ] } } }
  });
  const wrote = await ext.call('ensureActiveCookies');
  assert.equal(wrote, false);
  assert.ok(!env.jarValue('steamLoginSecure', 'https://store.steampowered.com/'), '作废的会话不得写回 jar');
  assert.match(diagText(env), /已被手动退出作废/);
});

// ---------- Z. 令牌轮询节奏 ----------
function pollStub(plan) {
  const stamps = [];
  let n = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.indexOf('PollAuthSessionStatus') < 0) throw new Error('非轮询请求：' + u);
    n++;
    stamps.push(Date.now());
    const step = plan[n - 1] || { kind: 'miss' };
    if (step.kind === 'limit') return apiResp(Buffer.alloc(0), { 'x-eresult': '84', 'x-error_message': 'RateLimit' });
    if (step.kind === 'hit') return apiResp(Buffer.concat([pbLen(3, step.token || 'rt-ok'), pbLen(6, 'acc')]), { 'x-eresult': '1' });
    return apiResp(Buffer.alloc(0), { 'x-eresult': '1' });
  };
  return { fetchImpl: fetchImpl, stamps: stamps, count: () => n };
}
const POLL_SESSION = { clientId: '12345', requestId: Buffer.from('req').toString('base64'), steamid: SID, interval: 5 };

test('Z1 令牌 1~3 秒就绪时按 250ms 轮询，3 秒后每次最多等 1 秒', async () => {
  const plan = [];
  for (let i = 0; i < 9; i++) plan.push({ kind: 'miss' });
  plan.push({ kind: 'hit', token: 'rt-pace' });
  const stub = pollStub(plan);
  const { ext } = setup({ fetch: stub.fetchImpl });
  const tokens = await ext.global.SteamAuth.pollForTokens(POLL_SESSION, 20000, null);
  assert.equal(tokens.refresh_token, 'rt-pace');
  const st = tokens.pollStats;
  assert.equal(st.polls, 10, JSON.stringify(plain(st)));
  const gaps = stub.stamps.slice(1).map((t, i) => t - stub.stamps[i]);
  assert.ok(Math.max.apply(null, gaps) <= 1100, '两次轮询之间不得睡过 1.1 秒，实际=' + JSON.stringify(gaps));
  assert.ok(Math.max.apply(null, gaps.slice(0, 3)) <= 420, '前三次按 250ms 轮询，实际=' + JSON.stringify(gaps));
  assert.ok(st.hitMs <= 6000, '十次轮询应在 6 秒内命中，实际=' + st.hitMs + 'ms');
  assert.equal(st.rateLimited, false);
  assert.equal(st.interval, 5);
});

test('Z2 轮询被限流（eresult 84）→ 退避一次后继续，并写明被限流', async () => {
  const stub = pollStub([{ kind: 'limit' }, { kind: 'miss' }, { kind: 'hit', token: 'rt-after-limit' }]);
  const { ext } = setup({ fetch: stub.fetchImpl });
  const tokens = await ext.global.SteamAuth.pollForTokens({ clientId: '12345', requestId: Buffer.from('req').toString('base64'), steamid: SID, interval: 1 }, 20000, null);
  assert.equal(tokens.refresh_token, 'rt-after-limit');
  assert.equal(tokens.pollStats.rateLimited, true, '必须记录退避过');
  assert.equal(stub.count(), 3);
  const gaps = stub.stamps.slice(1).map((t, i) => t - stub.stamps[i]);
  assert.ok(gaps[0] >= 900, '限流后必须退避到服务端间隔，实际=' + JSON.stringify(gaps));
});

test('Z3 完整登录成功时日志写出轮询次数与命中耗时', async () => {
  const { env, ext, chrome } = setup();
  ext.global.SteamAuth.webLogin = async () => {
    await seedLoginCookies(chrome, SID, 't');
    return { ok: true, steamID64: SID, refreshToken: 'rt-new', pollStats: { polls: 7, hitMs: 1234, interval: 5, rateLimited: false } };
  };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, true, JSON.stringify(plain(res)));
  assert.match(diagText(env), /令牌轮询 7 次，1234ms 命中，interval=5/);
});
// ---------- AD. 退出登录按钮：本地退出（保留服务端会话） ----------
// 2026-12-07：用户手动退出后回切只能走密码登录（还多一条已授权设备）。
// 退出请求一发出，Steam 就把服务端会话作废，本地缓存随之失效。拦下请求、只清本地 cookie，
// 页面仍是未登录态，服务端会话还在 → 回切可以走缓存重放/续期。
function contentFixture(reply, opts) {
  const o = opts || {};
  const winListeners = { click: [], submit: [], auxclick: [] };
  const docListeners = { click: [], submit: [], auxclick: [] };
  const sent = [];
  const nav = { reloaded: 0, href: '' };
  let hrefValue = o.href || 'https://store.steampowered.com/app/730/';
  const loc = { hostname: o.hostname || 'store.steampowered.com' };
  Object.defineProperty(loc, 'href', {
    get: () => hrefValue,
    set: (v) => { hrefValue = String(v); nav.href = String(v); }
  });
  Object.defineProperty(loc, 'reload', { value: () => { nav.reloaded++; } });
  const collect = (bucket) => ({
    addEventListener(type, fn, capture) { if (bucket[type]) bucket[type].push({ fn, capture }); }
  });
  const document = collect(docListeners);
  const window = collect(winListeners);
  const chrome = {
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      getManifest: () => ({ version: 'test' }),
      onMessage: { addListener() {} },
      sendMessage(msg, cb) {
        sent.push(msg);
        setTimeout(() => { if (cb) cb(reply ? reply(msg) : { ok: true, local: true }); }, 1);
      }
    }
  };
  const ctx = vm.createContext({ window, document, location: loc, chrome, self: {}, setTimeout, clearTimeout, console, Date, Math, JSON, Promise, RegExp, String, Number, Array, Object, Error, URL });
  const file = path.resolve(EXT_DIR, 'logout-guard.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  return {
    sent, nav, loc, ctx, winListeners, docListeners,
    sentOf(type) { return sent.filter((m) => m && m.type === type); },
    // 捕获阶段的真实顺序：window → document；同目标上的后续监听器只被 stopImmediatePropagation 挡住
    onPageClick(fn) { winListeners.click.push({ fn, capture: true }); },
    fire(type, ev) {
      for (const l of winListeners[type] || []) { if (ev.immediateStopped) break; l.fn(ev); }
      for (const l of docListeners[type] || []) { if (ev.stopped) break; l.fn(ev); }
    }
  };
}

function clickEv(href, tag, text) {
  const el = {
    tagName: tag || 'A',
    href: href || '',
    action: href || '',
    textContent: text || '',
    parentElement: null,
    getAttribute() { return ''; }
  };
  return {
    target: el,
    defaultPrevented: false,
    stopped: false,
    immediateStopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopImmediatePropagation() { this.stopped = true; this.immediateStopped = true; },
    stopPropagation() { this.stopped = true; }
  };
}

test('AE5 客服页的退出链接同样被拦下，走本地退出', () => {
  const fx = contentFixture(null, { hostname: 'help.steampowered.com', href: 'https://help.steampowered.com/zh-cn/' });
  const ev = clickEv('https://help.steampowered.com/zh-cn/login/logout/', 'A', '退出登录');
  fx.fire('click', ev);
  assert.equal(ev.defaultPrevented, true, '客服页退出必须拦下');
  const logout = fx.sentOf('LOCAL_LOGOUT');
  assert.equal(logout.length, 1);
  assert.equal(logout[0].via, 'href');
  assert.equal(logout[0].url, 'https://help.steampowered.com/zh-cn/login/logout/');
});

test('AE6 点击守卫注入所有 Steam 页面的 manifest 声明', () => {
  const mf = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  const guard = mf.content_scripts.find((c) => (c.js || []).indexOf('logout-guard.js') >= 0);
  assert.ok(guard, '必须有守卫注入');
  for (const pat of ['https://*.steampowered.com/*', 'https://*.steamcommunity.com/*', 'https://*.steam.tv/*']) {
    assert.ok(guard.matches.includes(pat), '守卫 matches 缺 ' + pat);
  }
  const war = mf.web_accessible_resources.find((w) => (w.resources || []).indexOf('logout.html') >= 0);
  assert.ok(war, '必须有退出页资源声明');
  for (const pat of ['https://*.steampowered.com/*', 'https://*.steamcommunity.com/*', 'https://*.steam.tv/*']) {
    assert.ok(war.matches.includes(pat), '退出页 matches 缺 ' + pat);
  }
  for (const pat of ['https://*.steampowered.com/*', 'https://*.steamcommunity.com/*', 'https://*.steam.tv/*']) {
    assert.ok(mf.host_permissions.includes(pat), 'host_permissions 缺 ' + pat);
  }
});

test('AE7 客服页发来的本地退出消息被接受并清 cookie 保留缓存会话', async () => {
  const { env } = setup({ fetch: async () => { throw new Error('本地退出不得发网络请求'); }, local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [] } } } });
  env.seedCookie({ name: 'steamLoginSecure', domain: 'help.steampowered.com', value: SID + '||tok', hostOnly: true });
  const r = await sendMsg(env, { type: 'LOCAL_LOGOUT', url: 'https://help.steampowered.com/zh-cn/login/logout/', via: 'href' },
    { id: 'test-extension-id', url: 'https://help.steampowered.com/zh-cn/', tab: { id: 3 } });
  assert.equal(r.ok, true);
  assert.equal(r.local, true);
  assert.equal((await env.chrome.cookies.getAll({ name: 'steamLoginSecure' })).length, 0);
  const sess = (await env.chrome.storage.local.get(['sessions'])).sessions[ACC];
  assert.ok(sess && sess.refreshToken === 'rt' && !sess.revokedAt, '缓存会话必须保留');
});

test('AD1 本地退出：清掉登录 cookie，缓存会话保留', async () => {
  const urls = [];
  const fetchImpl = async (u) => { urls.push(String(u)); throw new Error('本地退出不得发网络请求'); };
  const { env, ext } = setup({ fetch: fetchImpl, local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [] } } } });
  for (const host of ['store.steampowered.com', 'steamcommunity.com', 'help.steampowered.com', 'checkout.steampowered.com', 'steam.tv']) {
    env.seedCookie({ name: 'steamLoginSecure', domain: host, value: SID + '||tok', hostOnly: true });
    env.seedCookie({ name: 'sessionid', domain: host, value: 's' });
  }
  env.seedCookie({ name: 'steamRefresh_steam', domain: 'login.steampowered.com', value: 'rtc' });
  const r = await sendMsg(env, { type: 'LOCAL_LOGOUT', url: 'https://store.steampowered.com/logout/?snr=1', via: 'href' },
    { id: 'test-extension-id', url: 'https://store.steampowered.com/app/730/', tab: { id: 1 } });
  assert.equal(r.local, true, JSON.stringify(plain(r)));
  assert.equal(env.jar.filter((c) => c.name === 'steamLoginSecure').length, 0, '登录 cookie 必须清干净');
  assert.equal(env.jar.filter((c) => c.name === 'steamRefresh_steam').length, 0, '续期凭据 cookie 也要清');
  const sess = (await env.chrome.storage.local.get(['sessions'])).sessions[ACC];
  assert.equal(sess.refreshToken, 'rt', '缓存里的续期凭据必须留着');
  assert.equal(sess.revokedAt, undefined, '扩展自己清掉的不算手动退出');
  assert.equal(await env.stored('activeAccount'), '', '本地退出后不该还有当前账户');
  assert.equal(urls.length, 0, '本地退出不得发网络请求');
  assert.match(diagText(env), /本地退出：/);
});

test('AD2 普通链接不拦', () => {
  const fx = contentFixture();
  const ev = clickEv('https://store.steampowered.com/app/730/');
  fx.fire('click', ev);
  assert.equal(ev.defaultPrevented, false);
  assert.equal(fx.sentOf('LOCAL_LOGOUT').length, 0);
});

test('AD3 点退出链接：拦下导航，改成一次本地退出', async () => {
  const fx = contentFixture();
  let pageSaw = 0;
  fx.onPageClick(() => { pageSaw++; });
  const ev = clickEv('https://store.steampowered.com/logout/?snr=1_4_4');
  fx.fire('click', ev);
  assert.equal(pageSaw, 0, '页面自己的点击处理必须收不到这次点击');
  assert.equal(ev.defaultPrevented, true, '必须拦下这条导航');
  const logout = fx.sentOf('LOCAL_LOGOUT');
  assert.equal(logout.length, 1);
  assert.equal(logout[0].via, 'href');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fx.nav.reloaded, 1, '本地退出后刷新页面');
  assert.equal(fx.nav.href, '', '不得导航到 Steam 的退出地址');
});

test('AD4 设置关闭时照旧走 Steam 注销', async () => {
  const urls = [];
  const fetchImpl = async (u) => { urls.push(String(u)); throw new Error('stub'); };
  const { env, ext } = setup({
    fetch: fetchImpl,
    local: { settings: { reloadSteamTabsOnSwitch: true, restoreSessionOnStartup: true, keepSessionOnLogout: false }, accounts: [{ name: ACC, steamId64: SID, password: 'pw' }], sessions: {} }
  });
  env.seedCookie({ name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID + '||tok', hostOnly: true });
  const r = await sendMsg(env, { type: 'LOCAL_LOGOUT', url: 'https://store.steampowered.com/logout/' },
    { id: 'test-extension-id', url: 'https://store.steampowered.com/', tab: { id: 1 } });
  assert.equal(r.local, false, JSON.stringify(plain(r)));
  assert.equal(env.jar.filter((c) => c.name === 'steamLoginSecure').length, 1, '关掉开关时不得清 cookie');
  assert.match(diagText(env), /按设置走 Steam 注销/);
});

test('AD5 local:false 时页面自己导航到退出地址', async () => {
  const fx = contentFixture(() => ({ ok: true, local: false }));
  const ev = clickEv('https://steamcommunity.com/actions/Logout');
  fx.fire('click', ev);
  assert.equal(ev.defaultPrevented, true);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fx.nav.href, 'https://steamcommunity.com/actions/Logout');
  assert.equal(fx.nav.reloaded, 0);
});

test('AD6 本地退出后切换该账户 → 走缓存重放，不碰网络', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const token = 'h.' + Buffer.from(JSON.stringify({ exp: future }), 'utf8').toString('base64url') + '.s';
  const urls = [];
  const fetchImpl = async (u) => { urls.push(String(u)); throw new Error('stub'); };
  const { env, ext } = setup({
    fetch: fetchImpl,
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [
      ...loginCookies(SID, token)
    ] } } }
  });
  // 退出前浏览器正登录在本账户（cookie 事件已记下这个身份），随后 jar 被扩展自己清空
  await env.chrome.storage.session.set({ authObservedSid: SID });
  await sendMsg(env, { type: 'LOCAL_LOGOUT' }, { id: 'test-extension-id', url: 'https://store.steampowered.com/', tab: { id: 1 } });
  await ext.call('onAuthCookiesChanged');
  let renewCalled = 0;
  ext.global.SteamAuth.renewViaRefreshToken = async () => { renewCalled++; return { ok: false, msg: 'stub' }; };
  ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, true, JSON.stringify(plain(res)));
  assert.equal(res.via, 'cache_replay', '本地退出不影响缓存，必须秒切');
  assert.equal(renewCalled, 0);
  assert.deepEqual(urls, []);
});

test('AD7 localLogoutAt 过期后，手动退出仍标记作废', async () => {
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [] } } }
  });
  await env.chrome.storage.session.set({ localLogoutAt: Date.now() - 60000 });
  await env.chrome.storage.session.set({ authObservedSid: SID });
  await ext.call('onAuthCookiesChanged');
  const sess = (await env.chrome.storage.local.get(['sessions'])).sessions[ACC];
  assert.ok(Number(sess.revokedAt || 0) > 0, '不是扩展自己清的，必须标记作废');
});


test('AE1 没有 href 的退出控件按文字识别', () => {
  const fx = contentFixture();
  const ev = clickEv('', 'BUTTON', ' 退出登录 ');
  fx.fire('click', ev);
  assert.equal(ev.defaultPrevented, true, '没有 href 也要拦下');
  const logout = fx.sentOf('LOCAL_LOGOUT');
  assert.equal(logout.length, 1);
  assert.equal(logout[0].via, 'text');
  assert.equal(logout[0].url, 'https://store.steampowered.com/logout/');
});

test('AE2 守卫注册在 window 捕获阶段', () => {
  const fx = contentFixture();
  assert.equal(fx.winListeners.click.length, 1, '必须注册在 window 上');
  assert.equal(fx.winListeners.click[0].capture, true, '必须用捕获阶段');
  assert.equal(fx.sentOf('LOGOUT_GUARD_READY').length, 1, '装好要留一条就绪记录');
});

test('AE3 守卫就绪只记一次', async () => {
  const { env } = setup({ fetch: async () => { throw new Error('stub'); } });
  const sender = { id: 'test-extension-id', url: 'https://store.steampowered.com/app/730/', tab: { id: 9 } };
  const a = await sendMsg(env, { type: 'LOGOUT_GUARD_READY', url: sender.url }, sender);
  const b = await sendMsg(env, { type: 'LOGOUT_GUARD_READY', url: sender.url }, sender);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal((diagText(env).match(/退出拦截已装：/g) || []).length, 1);
});

test('AE4 命中退出链接时留一条可追溯记录', async () => {
  const { env } = setup({ fetch: async () => { throw new Error('stub'); } });
  await sendMsg(env, { type: 'LOCAL_LOGOUT', url: 'https://store.steampowered.com/logout/?snr=1', via: 'text' },
    { id: 'test-extension-id', url: 'https://store.steampowered.com/', tab: { id: 3 } });
  assert.match(diagText(env), /退出拦截：命中 https:\/\/store\.steampowered\.com\/logout\/\?snr=1（识别方式=text）/);
});

function logoutPageFixture(reply, opts) {
  const o = opts || {};
  const sent = [];
  const nav = { href: '', text: '' };
  const store = {};
  if (o.tried) store.localLogoutTried = '1';
  const holder = { text: '' };
  const document = {
    referrer: o.referrer || '',
    getElementById: () => ({
      get textContent() { return holder.text; },
      set textContent(v) { holder.text = String(v); }
    })
  };
  Object.defineProperty(nav, 'text', { get: () => holder.text });
  const chrome = {
    i18n: {
      getUILanguage: () => 'zh-CN',
      getMessage: (key) => {
        const m = TEST_LOCALES.zh_CN[key];
        return m ? String(m.message || '') : '';
      }
    },
    runtime: {
      sendMessage(msg, cb) {
        sent.push(msg);
        setTimeout(() => { if (cb) cb(reply ? reply(msg) : { ok: true, local: true }); }, 1);
      }
    }
  };
  const ctx = vm.createContext({
    window: {}, document, chrome,
    location: { replace(v) { nav.href = String(v); } },
    sessionStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; }
    },
    setTimeout, console, Date, Math, JSON, Promise, RegExp, String, Number, Array, Object, Error, URL
  });
  const file = path.resolve(EXT_DIR, 'logout.js');
  vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: 'logout.js' });
  return { sent, nav, store, ctx };
}

test('AF1 退出拦截规则覆盖所有 Steam 域，关掉设置后撤掉', async () => {
  const { env, ext } = setup({ local: { settings: { keepSessionOnLogout: true } } });
  await ext.call('syncLogoutRules');
  const rules = plain(env.chrome.declarativeNetRequest.__rules);
  assert.deepEqual(rules.map((r) => r.id).sort(), [9101, 9102, 9103]);
  assert.equal(rules.every((r) => r.action.type === 'redirect' && r.action.redirect.extensionPath === '/logout.html'), true);
  assert.equal(rules.every((r) => (r.condition.resourceTypes || []).indexOf('main_frame') >= 0), true);
  const regs = rules.map((r) => new RegExp(r.condition.regexFilter, 'i'));
  const hit = (url) => regs.some((re) => re.test(url));
  for (const u of [
    'https://store.steampowered.com/logout/',
    'https://store.steampowered.com/logout/?snr=1_4_4__11',
    'https://help.steampowered.com/zh-cn/login/logout/',
    'https://checkout.steampowered.com/logout/',
    'https://login.steampowered.com/logout',
    'https://steamcommunity.com/actions/Logout',
    'https://steamcommunity.com/logout/',
    'https://steam.tv/logout/'
  ]) assert.equal(hit(u), true, '应拦截 ' + u);
  for (const u of [
    'https://store.steampowered.com/',
    'https://store.steampowered.com/app/730/',
    'https://steamcommunity.com/profiles/76561190000000001',
    'https://help.steampowered.com/zh-cn/'
  ]) assert.equal(hit(u), false, '不应拦截 ' + u);
  await env.chrome.storage.local.set({ settings: { keepSessionOnLogout: false } });
  await ext.call('syncLogoutRules');
  assert.equal(plain(env.chrome.declarativeNetRequest.__rules).length, 0);
});

test('AF2 设置页关掉「保留登录态」时立即撤掉导航拦截', async () => {
  const { env, ext } = setup({ local: { settings: { keepSessionOnLogout: true } } });
  await ext.call('syncLogoutRules');
  assert.equal(plain(env.chrome.declarativeNetRequest.__rules).length, 3);
  const res = await sendMsg(env, { type: 'SAVE_SETTINGS', settings: { keepSessionOnLogout: false } });
  assert.equal(res.ok, true);
  assert.equal(plain(env.chrome.declarativeNetRequest.__rules).length, 0);
});

test('AF3 停在登录页的标签刷新时改导航到站点首页', async () => {
  const env = createChrome({
    tabs: [
      { id: 1, url: 'https://store.steampowered.com/login/?redir=%2Faccount%2F' },
      { id: 2, url: 'https://steamcommunity.com/login/home/' },
      { id: 3, url: 'https://store.steampowered.com/app/730/' }
    ],
    local: { settings: { reloadSteamTabsOnSwitch: true }, accounts: [], sessions: {} }
  });
  const nav = [];
  const reloaded = [];
  env.chrome.tabs.update = async (id, info) => { nav.push({ id: id, url: info && info.url }); };
  env.chrome.tabs.reload = async (id, info) => { reloaded.push({ id: id, info: info }); };
  const ext = loadExtension({ chrome: env.chrome });
  await ext.call('refreshSteamTabs');
  assert.deepEqual(nav, [
    { id: 1, url: 'https://store.steampowered.com/' },
    { id: 2, url: 'https://steamcommunity.com/' }
  ]);
  assert.deepEqual(reloaded.map((r) => r.id), [3], '地址没变的页面走 reload');
});

test('AF4 被重定向到退出页：按本地退出处理并回到来源页', async () => {
  const fx = logoutPageFixture(null, { referrer: 'https://store.steampowered.com/app/730/' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].type, 'LOCAL_LOGOUT');
  assert.equal(fx.sent[0].via, 'dnr');
  assert.equal(fx.nav.href, 'https://store.steampowered.com/app/730/');
  assert.equal(fx.store.localLogoutTried, undefined);
});

test('AF4b 客服页被重定向到退出页后返回客服页', async () => {
  const fx = logoutPageFixture(null, { referrer: 'https://help.steampowered.com/zh-cn/' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fx.sent.length, 1);
  assert.equal(fx.sent[0].type, 'LOCAL_LOGOUT');
  assert.equal(fx.nav.href, 'https://help.steampowered.com/zh-cn/');
});

test('AF5 设置关闭时退出页交给 Steam 注销，且不会来回重定向', async () => {
  const first = logoutPageFixture(() => ({ ok: true, local: false }), { referrer: 'https://store.steampowered.com/app/730/' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(first.nav.href, 'https://store.steampowered.com/logout/');
  const second = logoutPageFixture(() => ({ ok: true, local: false }), { referrer: 'https://store.steampowered.com/app/730/', tried: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(second.nav.href, '', '第二次不得再导航');
  assert.match(second.nav.text, /交给 Steam/);
});

test('AF6 地址没变的标签也必须真正重新加载（tabs.update 同地址是空操作）', async () => {
  const env = createChrome({
    tabs: [{ id: 7, url: 'https://steamcommunity.com/id/test_user/inventory#730' }],
    local: { settings: { reloadSteamTabsOnSwitch: true }, accounts: [], sessions: {} }
  });
  const nav = [];
  const reloaded = [];
  env.chrome.tabs.update = async (id) => { nav.push(id); };
  env.chrome.tabs.reload = async (id, info) => { reloaded.push({ id: id, info: info }); };
  const ext = loadExtension({ chrome: env.chrome });
  await ext.call('refreshSteamTabs');
  assert.deepEqual(nav, [], '同地址不得走 tabs.update');
  assert.deepEqual(reloaded.map((r) => r.id), [7]);
  assert.equal(reloaded[0].info && reloaded[0].info.bypassCache, true);
});

test('AF7 停在注销页的标签改为导航到首页，不用 reload', async () => {
  const env = createChrome({
    tabs: [{ id: 8, url: 'https://store.steampowered.com/logout/' }],
    local: { settings: { reloadSteamTabsOnSwitch: true }, accounts: [], sessions: {} }
  });
  const nav = [];
  const reloaded = [];
  env.chrome.tabs.update = async (id, info) => { nav.push({ id: id, url: info && info.url }); };
  env.chrome.tabs.reload = async (id, info) => { reloaded.push({ id: id, info: info }); };
  const ext = loadExtension({ chrome: env.chrome });
  await ext.call('refreshSteamTabs');
  assert.deepEqual(nav, [{ id: 8, url: 'https://store.steampowered.com/' }]);
  assert.deepEqual(reloaded, [], 'POST 结果页不得 reload');
});


// ---------- AG. 令牌码被拒（error 88）、切换预算、限流退避 ----------
// 2026-12-10：SD 上 test_account 连续 6 次登录失败，界面上只写「登录已取消」与「Steam 限流了」，
// 真实原因（Steam 拒绝了扩展算出的令牌码 error 88）被 AbortError 覆盖，事后只能靠考古日志才知道。
test('AG1 令牌码被 Steam 拒绝：日志写明 error 88 与 shared_secret 不一致，并给账户打标记', async () => {
  const { env, ext } = setup();
  ext.global.SteamAuth.webLogin = async () => ({
    ok: false, needCode: true, codeType: 3, totpStep: 59897024, clockOffset: -1,
    codeRejected: true, hint: '导入的令牌码没被 Steam 接受'
  });
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, false);
  assert.equal(res.needCode, true);
  assert.equal(res.totpRejected, true, '结果必须标出「令牌码被拒」');
  const text = diagText(env);
  assert.match(text, /error 88/);
  assert.match(text, /shared_secret/);
  const acc = (env.stored('accounts') || [])[0];
  assert.ok(Number(acc.totpRejectedAt) > 0, '必须给账户打 totpRejectedAt');
});

test('AG2 已标记的账户下次切换不再自动提交令牌码', async () => {
  const { env, ext } = setup({
    local: { accounts: [{ name: ACC, steamId64: SID, password: 'pw', totpRejectedAt: Date.now() - 1000 }] }
  });
  const seen = [];
  ext.global.SteamAuth.webLogin = async (opts) => { seen.push(opts); return { ok: false, needCode: true, codeType: 3 }; };
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].skipAutoTotp, true, '被 Steam 拒过的令牌不再自动提交');
});

test('AG3 完整登录把切换硬预算的截止时间交给 webLogin', async () => {
  const { env, ext } = setup();
  const seen = [];
  ext.global.SteamAuth.webLogin = async (opts) => { seen.push(opts); return { ok: false, msg: 'stub' }; };
  const t0 = Date.now();
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(seen.length, 1);
  assert.ok(typeof seen[0].deadline === 'number' && seen[0].deadline > t0, 'deadline 必须是绝对时间戳，实际=' + seen[0].deadline);
  assert.equal(seen[0].skipAutoTotp, false);
});

test('AG4 被 Steam 限流后进入冷却，冷却期内不再发起完整登录', async () => {
  const { env, ext } = setup();
  let calls = 0;
  ext.global.SteamAuth.webLogin = async () => { calls++; return { ok: false, msg: 'BeginAuthSessionViaCredentials HTTP 429 RateLimit' }; };
  const first = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(first.ok, false);
  assert.match(first.msg, /限流/);
  const until = Number(env.stored('loginCooldownUntil') || 0);
  assert.ok(until > Date.now(), '必须写入冷却截止时间');
  const second = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(second.ok, false);
  assert.equal(calls, 1, '冷却期内不得再调 webLogin');
  assert.match(second.msg, /冷却/);
});

test('AG5 classifyLoginError 把「令牌码被拒」翻成 shared_secret 不一致', () => {
  const { ext } = setup();
  const text = ext.call('classifyLoginError', '令牌码被拒（error 88 TwoFactorCodeMismatch）：等待下一个令牌窗口时超出本次切换预算');
  assert.match(text, /shared_secret/);
});

test('AG7 预算不足转手输不得被记成「令牌被拒」', async () => {
  const { env, ext } = setup();
  ext.global.SteamAuth.webLogin = async () => ({
    ok: false, needCode: true, codeType: 3, totpStep: 5, clockOffset: 0, deferReason: 'budget',
    hint: '要等 20 秒才能换一个未被使用的令牌窗口，超出本次切换预算；请手输手机令牌码'
  });
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.needCode, true);
  assert.ok(!res.totpRejected, '预算不足不是令牌被拒');
  const acc = (env.stored('accounts') || [])[0];
  assert.equal(acc.totpRejectedAt, undefined, '不得给账户打拒绝标记');
  const text = diagText(env);
  assert.match(text, /预算不足/);
  assert.ok(!/shared_secret/.test(text), '没提交过码就不能说 shared_secret 不对');
});

test('AG6 totpPlan 预算装不下换窗口时要求转手输，预算充足才等', () => {
  const plan = setup().ext.global.SteamAuth.totpPlan;
  // 用真实时间窗：伪步数会让「还要等多久」恒为 0，测不到预算判断
  const nowStep = Math.floor(Date.now() / 1000 / 30);
  const near = plan( { currentStep: nowStep, lastStep: nowStep, clockOffset: 0, deadline: Date.now() + 1000 });
  assert.equal(near.step, nowStep + 1, '同一个窗口用过就必须换下一个');
  assert.ok(near.waitMs > 0);
  assert.equal(near.defer, true, '等到下一个窗口会超出预算，必须直接转手输');
  const far = plan( { currentStep: nowStep, lastStep: nowStep, clockOffset: 0, deadline: Date.now() + 60000 });
  assert.equal(far.defer, false, '预算够就必须等下一窗口自动重试');
  const noBudget = plan( { currentStep: nowStep, lastStep: null, clockOffset: 0, deadline: 0 });
  assert.equal(noBudget.step, nowStep);
  assert.equal(noBudget.defer, false, '不设预算时永不 defer');
});

// ---------- AH. 页面上下文：注入挂住与空结果都必须有上限并换页 ----------
// 2026-12-12 00:18 真机：承载页面是 steamcommunity.com，注入投递后 29 秒才返回、且没有结果，
// 10 秒切换预算被它吃光，随后完整登录带着 0 预算起跑，报「10 秒预算用完，卡在「重新领取」」。
test('AH1 注入投递后页面永不返回：单次注入有硬上限，整轮不得拖过预算', async () => {
  const { env, ext } = setup();
  stubPageMint(env, {
    urlOf: 'https://steamcommunity.com/',
    query: async (q) => (q && q.url ? [{ id: 12, status: 'complete', url: 'https://steamcommunity.com/' }] : [])
  });
  ext.evalIn('switchDeadline = Date.now() + 10000;');
  env.chrome.scripting = { executeScript: () => new Promise(() => {}) };
  const t0 = Date.now();
  // 用例自己带保险：被测代码如果又挂住，这里按失败收场，不能让整个套件停在这一条上
  const out = await Promise.race([
    ext.call('pageMintWebCookies', 's', 'rt', SID),
    new Promise((r) => setTimeout(() => r({ ok: false, msg: '测试保险超时：注入没有返回' }), 16000))
  ]);
  const ms = Date.now() - t0;
  ext.evalIn('switchDeadline = 0;');
  assert.equal(out.ok, false, JSON.stringify(plain(out)));
  assert.ok(ms < 12000, '注入挂住不得越过 10 秒切换预算，实际 ' + ms + 'ms');
  assert.ok(ms > 8000, '单次注入按剩余预算等待，不得切断正常 6~7 秒的换取，实际 ' + ms + 'ms');
  assert.match(String(out.msg), /没有返回结果|无返回/);
});

test('AH2 注入投递成功但页面没有回结果：立刻换一张 store 页面重试', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env, {
    urlOf: 'https://steamcommunity.com/',
    query: async (q) => (q && q.url ? [{ id: 12, status: 'complete', url: 'https://steamcommunity.com/' }] : [])
  });
  ext.evalIn('switchDeadline = Date.now() + 10000;');
  env.chrome.scripting = {
    executeScript: async (op) => {
      if (op.target.tabId === 12) { await new Promise((r) => setTimeout(r, 300)); return [{ result: undefined }]; }
      seen.injected.push(op.target.tabId);
      return [{ result: { ok: true, count: 5, pageMs: 10, transfers: [{ url: 'https://store.steampowered.com/login/settoken', status: 200, body: '{"result":1}' }] } }];
    }
  };
  const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  ext.evalIn('switchDeadline = 0;');
  assert.equal(out.ok, true, JSON.stringify(plain(out)));
  assert.deepEqual(seen.created, ['https://store.steampowered.com/'], '空结果必须触发换页，不能直接收场');
  assert.deepEqual(seen.injected, [77], '必须在换来的 store 页面里完成换取');
});

test('AH3 预算不足时不再新开页面承载换取', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env, {
    urlOf: 'https://steamcommunity.com/',
    query: async (q) => (q && q.url ? [{ id: 12, status: 'complete', url: 'https://steamcommunity.com/' }] : [])
  });
  ext.evalIn('switchDeadline = Date.now() + 500;');
  env.chrome.scripting = { executeScript: async () => { throw new Error('Cannot access contents of the page'); } };
  const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  ext.evalIn('switchDeadline = 0;');
  assert.equal(out.ok, false);
  assert.deepEqual(seen.created, [], '剩余预算不够一次换取时不得再开新页面');
});

test('AH4 续期失败耗光预算时，失败文案点名原因', async () => {
  const { env, ext } = setup({ local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [] } } } });
  ext.evalIn('SteamAuth.renewViaRefreshToken = async () => { switchDeadline = Date.now() - 1; return { ok: false, msg: "页面上下文执行失败：没有返回结果" }; };');
  ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  const r = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(r.ok, false);
  assert.match(String(r.msg), /10 秒预算用完/);
  assert.match(String(r.msg), /页面上下文执行失败|没有返回结果/, '失败文案必须点名原因，不能只指向上一条日志');
});

// ---------- AI. 登录失败路径也要把账户 ID 记下来 ----------
// 2026-12-13：test_user_085 每次完整登录都卡在 error 88，steamId64 一直为空，
// 弹窗按 ID 对账只能报「浏览器当前登录的是未收录账户」，切换确认也随之死循环。
const SID_NEW = '76561190000000003';

test('AI1 令牌码被拒（登录抛错）时，BeginAuthSession 拿到的 ID 仍然落盘', async () => {
  const { env, ext } = setup({ local: { accounts: [{ name: ACC, password: 'pw' }] } });
  let called = 0;
  ext.global.SteamAuth.webLogin = async (opts) => {
    called++;
    opts.onSession({ username: ACC, steamid: SID_NEW });
    throw new Error('UpdateAuthSessionWithSteamGuardCode error 88 TwoFactorCodeMismatch');
  };
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, password: 'pw' });
  assert.equal(called, 1);
  assert.equal(res.ok, false);
  const acc = (env.stored('accounts') || [])[0];
  assert.equal(acc.steamId64, SID_NEW, '失败路径也必须把 ID 写回账户表');
});

test('AI2 需要手输验证码时，会话里的 steamid 也落盘', async () => {
  const { env, ext } = setup({ local: { accounts: [{ name: ACC, password: 'pw' }] } });
  ext.global.SteamAuth.webLogin = async () => ({
    ok: false, needCode: true, codeType: 3, codeRejected: true,
    session: { username: ACC, steamid: SID_NEW }
  });
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, password: 'pw' });
  assert.equal(res.needCode, true);
  const acc = (env.stored('accounts') || [])[0];
  assert.equal(acc.steamId64, SID_NEW);
});

test('AI3 完整登录把 onSession 回调交给 webLogin', async () => {
  const { ext } = setup();
  const seen = [];
  ext.global.SteamAuth.webLogin = async (opts) => { seen.push(opts); return { ok: false, msg: 'stub' }; };
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(typeof seen[0].onSession, 'function');
  assert.equal(typeof seen[0].onPhase, 'function', 'webLogin 的阶段打点必须接到切换相位日志');
});

test('AI4 拿不到 ID 时不乱写账户表', async () => {
  const { env, ext } = setup({ local: { accounts: [{ name: ACC, password: 'pw' }] } });
  ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, password: 'pw' });
  const acc = (env.stored('accounts') || [])[0];
  assert.equal(String(acc.steamId64 || ''), '');
});

test('AI5 真实 webLogin 在 BeginAuthSession 之后立刻回调 onSession', async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (/GetPasswordRSAPublicKey/.test(u)) {
      return apiResp(Buffer.concat([pbLen(1, RSA_MOD), pbLen(2, '010001'), pbVarint(3, 99)]), { 'x-eresult': '1', date: new Date().toUTCString() });
    }
    if (/BeginAuthSessionViaCredentials/.test(u)) {
      return apiResp(Buffer.concat([pbVarint(1, 777), pbLen(2, 'req-1'), pbVarint(5, 12345)]), { 'x-eresult': '1' });
    }
    return apiResp(Buffer.alloc(0), { 'x-eresult': '1' });
  };
  const { ext } = setup({ fetch: fetchImpl });
  const auth = ext.global.SteamAuth;
  const seen = [];
  const phases = [];
  try { await auth.webLogin({ username: 'u3', password: 'pw', onSession: (s) => seen.push(s), onPhase: (m) => phases.push(m) }); } catch (e) { /* 后续步骤不在用例范围 */ }
  assert.equal(seen.length, 1, 'onSession 必须恰好回调一次');
  assert.equal(seen[0].steamid, '12345');
  assert.equal(seen[0].username, 'u3');
  assert.equal(phases[0], '公钥', '第一段打点必须在公钥之后');
  assert.equal(phases[1], '会话', '第二段打点必须在 BeginAuthSession 之后');
});

// ---------- AJ. 切换热路径：承载页提前登记、探测合一、宽限收紧 ----------
test('AJ1 缓存重放路径只登记既有承载页，不新开标签', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const token = 'h.' + Buffer.from(JSON.stringify({ exp: future }), 'utf8').toString('base64url') + '.s';
  const { env, ext } = setup({
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: [
      ...loginCookies(SID, token)
    ] } } },
    cookies: [{ name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID_OLD + '||old', hostOnly: true }]
  });
  const seen = stubPageMint(env, { query: async (q) => (q && String(q.url) === 'https://store.steampowered.com/*' ? [{ id: 12, status: 'complete', url: 'https://store.steampowered.com/' }] : []) });
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  assert.equal(res.ok, true, JSON.stringify(plain(res)));
  assert.equal(res.via, 'cache_replay');
  assert.deepEqual(seen.created, [], '缓存重放不得新开页面，实际=' + JSON.stringify(seen.created));
});

test('AJ2 承载页在清空 cookie 之前就登记好，既有页面不得再新开', async () => {
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: loginCookies(SID, 'dead') } } },
    cookies: [{ name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID_OLD + '||old', hostOnly: true }]
  });
  const ord = [];
  const seen = stubPageMint(env, { query: async (q) => {
    ord.push('query');
    return q && String(q.url) === 'https://store.steampowered.com/*' ? [{ id: 12, status: 'complete', url: 'https://store.steampowered.com/' }] : [];
  } });
  const cookies = env.chrome.cookies;
  const origRemove = cookies.remove.bind(cookies);
  cookies.remove = async (d) => { ord.push('remove'); return origRemove(d); };
  ext.global.SteamAuth.renewViaRefreshToken = async () => ({ ok: false, msg: 'stub' });
  ext.global.SteamAuth.webLogin = async () => ({ ok: false, msg: 'stub' });
  await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  const qi = ord.indexOf('query');
  const ri = ord.indexOf('remove');
  assert.ok(qi >= 0 && ri >= 0, '两个动作都应发生：' + JSON.stringify(ord.slice(0, 16)));
  assert.ok(qi < ri, '承载页查询必须早于清空 cookie：' + JSON.stringify(ord.slice(0, 16)));
  assert.deepEqual(seen.created, [], '既有页面在就不得新开，实际=' + JSON.stringify(seen.created));
});

test('AJ3 六个页面模式并发查，不再逐个往返', async () => {
  const { env, ext } = setup({ tabs: [] });
  let inFlight = 0;
  let maxInFlight = 0;
  env.chrome.tabs.query = async () => {
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return [];
  };
  await ext.call('findSteamPageTab');
  assert.ok(maxInFlight >= 5, '六个模式必须并发，最大在途=' + maxInFlight);
});

test('AJ4 预算到点仍缺域 → 中止在途请求并判未完成', async () => {
  const fetchImpl = pageFetchStub({ slow: ['help.steampowered.com', 'checkout.steampowered.com', 'steam.tv'], slowMs: 3000 });
  const { ext } = setup({ fetch: fetchImpl });
  const t0 = Date.now();
  const out = await ext.call('pageMint', { refreshToken: 'rt', sessionId: 's', steamid: SID, deadline: Date.now() + 700 });
  const ms = Date.now() - t0;
  assert.equal(out.ok, false, JSON.stringify(plain(out)));
  assert.ok(ms < 1500, '预算到点必须收手，实际 ' + ms + 'ms');
  assert.equal(out.pending.length, 3, JSON.stringify(plain(out.pending)));
  assert.equal(out.aborted, true);
});

test('AJ5 客服域补抓只在批量结果缺少 help 登录 cookie 时发起', async () => {
  const empty = setup({ cookies: [] });
  await settleBoot();
  let gets = 0;
  const og = empty.env.chrome.cookies.get.bind(empty.env.chrome.cookies);
  empty.env.chrome.cookies.get = async (d) => { gets++; return og(d); };
  const list0 = await empty.ext.call('listAuthCookies');
  assert.deepEqual(plain(list0), []);
  assert.equal(gets, 3, '批量结果没有 help 登录 cookie 时必须保留逐名补抓');

  const full = setup({ cookies: loginCookies(SID, 'tok') });
  await settleBoot();
  const mc = full.env.chrome.cookies;
  const mg = mc.getAll.bind(mc);
  const mgt = mc.get.bind(mc);
  let getAlls = 0, gets2 = 0;
  mc.getAll = async (f) => { getAlls++; return mg(f); };
  mc.get = async (d) => { gets2++; return mgt(d); };
  const list1 = await full.ext.call('listAuthCookies');
  assert.equal(getAlls, 3, '整读仍是三个域过滤并发');
  assert.equal(gets2, 0, 'getAll 已含 help 登录 cookie 时不得再逐名补抓');
  assert.equal(plain(list1).filter((c) => c.name === 'steamLoginSecure' && c.domain === 'help.steampowered.com').length, 1);
});

test('AJ6 一次整读给出当前账户、社区域、全域一致性', async () => {
  const ck = function (domain, value) { return { name: 'steamLoginSecure', domain: domain, value: value, hostOnly: true }; };
  const mixed = setup({ cookies: [ck('store.steampowered.com', SID + '||cur'), ck('steamcommunity.com', SID + '||cur'), ck('steam.tv', SID_OLD + '||old')] });
  let getAllCalls = 0;
  const mc = mixed.env.chrome.cookies;
  const mg = mc.getAll.bind(mc);
  mc.getAll = async (f) => { getAllCalls++; return mg(f); };
  const bad = await mixed.ext.call('probeJarIdentity', SID);
  assert.equal(bad.cur, SID, JSON.stringify(plain(bad)));
  assert.equal(bad.communityMatch, true, JSON.stringify(plain(bad)));
  assert.equal(bad.allMatch, false, 'steam.tv 还停在旧账户，不得判成已在该账户');
  assert.ok(getAllCalls <= 3, '必须只读一轮 jar，实际 ' + getAllCalls + ' 次');
  const pure = setup({ cookies: [ck('store.steampowered.com', SID + '||cur'), ck('steamcommunity.com', SID + '||cur')] });
  const good = await pure.ext.call('probeJarIdentity', SID);
  assert.equal(good.allMatch, true, JSON.stringify(plain(good)));
});

test('AJ7 就绪日志点明 finalizelogin 那一段耗时', async () => {
  const { env, ext } = setup();
  stubPageMint(env);
  env.chrome.scripting = { executeScript: async () => [{ result: { ok: true, count: 5, pageMs: 640, finalMs: 520, transfers: [
    { url: 'https://store.steampowered.com/login/settoken', status: 200, body: '{"result":1}' },
    { url: 'https://steamcommunity.com/login/settoken', status: 200, body: '{"result":1}' }
  ], pending: [] } }] };
  const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  assert.equal(out.ok, true, JSON.stringify(plain(out)));
  assert.match(diagText(env), /其中 finalizelogin 520ms/);
});


test('AK1 超时中止带着来由：说清是等待上限，不是「登录已取消」', async () => {
  const { ext } = setup();
  const err = await ext.call('authWithTimeout', 40, (signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason || new Error('no-reason')), { once: true });
  })).then(() => null, (e) => e);
  assert.ok(err, '应当抛错');
  assert.match(err.message, /等待上限/);
  assert.ok(!/登录已取消/.test(err.message), '不是用户取消就不能这么写');
  assert.match(ext.call('classifyLoginError', err.message), /等待上限/, '翻译层不得把它改成别的原因');
});

test('AK2 换窗口重试的预算门：装不下就 defer，装得下才等', () => {
  const d = setup().ext.global.SteamAuth.totpRetryDefer;
  assert.equal(typeof d, 'function');
  const nowStep = Math.floor(Date.now() / 1000 / 30);
  const offset = -(Date.now() - nowStep * 30000) / 1000;   // 让 msUntilStep 的窗口边界对齐真实时间
  assert.equal(d(nowStep + 3, offset, 0), false, '没有截止时间就不拦');
  assert.equal(d(nowStep + 3, offset, Date.now() + 1000), true, '要等三个窗口、预算只有 1 秒 → 拦');
  assert.equal(d(nowStep, offset, Date.now() + 60000), false, '预算充裕 → 放行');
});

test('AK3 令牌窗口类失败翻译成手输，不诬赖 shared_secret', () => {
  const { ext } = setup();
  const win = ext.call('classifyLoginError', '等待令牌窗口时本次切换预算用尽，令牌码未能提交');
  assert.match(win, /手输/);
  assert.ok(!/shared_secret/.test(win));
  const rej = ext.call('classifyLoginError', '令牌码被拒（error 88 TwoFactorCodeMismatch）');
  assert.match(rej, /shared_secret/);
});

test('AK4 退出登录进 cookie 锁：在途切换没结束时先排队', async () => {
  const { env, ext } = setup({ cookies: [{ name: 'steamLoginSecure', value: SID + '%7C%7Ctok', domain: '.steampowered.com', path: '/' }] });
  const holding = ext.call('withCookieLock', async () => {
    await ext.call('warn', '锁内标记');
    await new Promise((r) => setTimeout(r, 60));
  });
  const logout = ext.call('localLogout');
  await Promise.all([holding, logout]);
  const text = diagText(env);
  assert.ok(text.indexOf('锁内标记') >= 0 && text.indexOf('本地退出') > text.indexOf('锁内标记'), '退出必须等锁内的活干完');
  assert.equal(env.stored('activeAccount'), '', '退出后 activeAccount 清空');
});

test('AK5 保存账户不丢令牌标记，换了令牌才清', async () => {
  const { env, ext } = setup({ local: { accounts: [{ name: ACC, steamId64: SID, password: 'pw', sharedSecret: 'AAAA', totpRejectedAt: 1234, profileAt: 5678 }] } });
  await sendMsg(env, { type: 'SAVE_ACCOUNTS', accounts: [{ name: ACC, steamId64: SID, password: 'pw', sharedSecret: 'AAAA' }] });
  let acc = env.stored('accounts')[0];
  assert.equal(acc.totpRejectedAt, 1234, '同一个密钥保存一次不得丢掉拒绝标记');
  assert.equal(acc.profileAt, 5678, '资料时间戳同样要留住');
  await sendMsg(env, { type: 'SAVE_ACCOUNTS', accounts: [{ name: ACC, steamId64: SID, password: 'pw', sharedSecret: 'BBBB' }] });
  acc = env.stored('accounts')[0];
  assert.equal(acc.totpRejectedAt, undefined, '换了密钥，旧标记必须清掉');
});

test('AK6 诊断日志容量能装下多次切换', () => {
  assert.equal(setup().ext.evalIn('DIAG_MAX'), 200);
});

test('AK7 会话落盘只替换本账户，不吃掉别处刚写的条目', async () => {
  const { env, ext } = setup({ local: { sessions: { '别的账户': { steamId64: '76561190000000000', updatedAt: 1 } } } });
  await ext.call('saveSessionFor', ACC, { steamId64: SID, updatedAt: 2 });
  const s = env.stored('sessions');
  assert.ok(s['别的账户'], '别的账户的会话不得被整份覆盖吃掉');
test('AL1 被中止时的错误既保留真实原因，又仍被判为取消', async () => {
  const { ext } = setup({
    fetch: (url, opt) => new Promise((resolve, reject) => {
      const sig = (opt && opt.signal) || null;
      if (sig) sig.addEventListener('abort', () => reject(new Error('aborted by host')), { once: true });
    })
  });
  const ac = new AbortController();
  const p = ext.global.SteamAuth.pollForTokens({ clientId: '1', requestId: 'AA==', interval: 5 }, 5000, ac.signal);
  setTimeout(() => ac.abort(new Error('测试用中止原因')), 20);
  const err = await p.then(() => null, (e) => e);
  assert.ok(err, '必须抛错');
  assert.equal(err.name, 'AbortError', '取消必须仍是 AbortError，判定不能靠文案');
  assert.match(String(err.message), /测试用中止原因/, '真实原因不能被改写成「登录已取消」');
});

test('AL2 预算耗尽的界面文案是定稿句，不透传日志原文与括号解释', async () => {
  const { ext } = setup();
  const out = ext.call('classifyLoginError', '本次操作超出 15 秒等待上限，已中止（不是用户取消）');
  assert.match(String(out), /等待上限/);
  assert.ok(!/登录已取消|（/.test(String(out)), '界面文案不得带日志原文或括号解释，实际：' + out);
});
  assert.equal(s[ACC].steamId64, SID);
  assert.equal(env.stored('activeAccount'), ACC);
});

// ---------- AN. 工具栏图标 ----------
const AVATAR_URL = 'https://avatars.steamstatic.com/abc_full.jpg';
const FALLBACK_ICON = { 16: 'icons/steam16.png', 32: 'icons/steam32.png' };

function avatarAccounts(avatar) {
  return { accounts: [{ name: ACC, steamId64: SID, password: 'pw', avatar: avatar }] };
}

function seedLogin(env, sid) {
  env.seedCookie({ name: 'steamLoginSecure', domain: 'store.steampowered.com', value: (sid || SID) + '||tok', hostOnly: true });
}

async function settleBoot() { await new Promise((r) => setTimeout(r, 40)); }

function installAvatarStubs(ext, opts) {
  const o = opts || {};
  const calls = { fetch: 0 };
  ext.global.fetch = async (url) => {
    calls.fetch++;
    if (o.fetchImpl) return o.fetchImpl(url);
    return { ok: true, status: 200, blob: async () => ({ size: 8 }) };
  };
  ext.global.createImageBitmap = async () => ({ width: 64, height: 64, close() {} });
  ext.global.OffscreenCanvas = class {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() {
      return {
        save() {}, restore() {}, beginPath() {}, arc() {}, closePath() {}, clip() {},
        drawImage() {},
        getImageData(x, y, w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; }
      };
    }
  };
  return calls;
}

test('AN1 未登录时工具栏图标回退 Steam 图标', async () => {
  const { env, ext } = setup();
  await settleBoot();
  env.iconCalls.length = 0;
  installAvatarStubs(ext);
  const r = await ext.call('refreshActionIcon');
  assert.equal(r.avatar, false);
  assert.equal(env.iconCalls.length, 1);
  assert.deepEqual(plain(env.iconCalls[0].path), FALLBACK_ICON);
  assert.equal(env.iconCalls[0].imageData, undefined);
});

test('AN2 已登录且有头像时用方形头像设置 16/32 图标', async () => {
  const { env, ext } = setup({ local: avatarAccounts(AVATAR_URL) });
  await settleBoot();
  env.iconCalls.length = 0;
  seedLogin(env);
  const calls = installAvatarStubs(ext);
  const r = await ext.call('refreshActionIcon');
  assert.equal(r.avatar, true);
  const last = env.iconCalls[env.iconCalls.length - 1];
  assert.ok(last.imageData, '应传 imageData');
  assert.equal(last.imageData[16].width, 16);
  assert.equal(last.imageData[32].width, 32);
  assert.equal(calls.fetch, 1);
});

test('AN3 未收录账户回退 Steam 图标，不拉头像', async () => {
  const { env, ext } = setup({ local: avatarAccounts(AVATAR_URL) });
  await settleBoot();
  env.iconCalls.length = 0;
  seedLogin(env, '76561190000000003');
  const calls = installAvatarStubs(ext);
  const r = await ext.call('refreshActionIcon');
  assert.equal(r.avatar, false);
  assert.equal(calls.fetch, 0);
  const last = env.iconCalls[env.iconCalls.length - 1];
  assert.deepEqual(plain(last.path), FALLBACK_ICON);
});

test('AN4 头像拉取失败回退 Steam 图标', async () => {
  const { env, ext } = setup({ local: avatarAccounts(AVATAR_URL) });
  await settleBoot();
  env.iconCalls.length = 0;
  seedLogin(env);
  installAvatarStubs(ext, { fetchImpl: async () => { throw new Error('network down'); } });
  const r = await ext.call('refreshActionIcon');
  assert.equal(r.avatar, false);
  const last = env.iconCalls[env.iconCalls.length - 1];
  assert.deepEqual(plain(last.path), FALLBACK_ICON);
});

test('AN5 慢头像返回时身份已变：过期结果不得覆盖 Steam 图标', async () => {
  const { env, ext } = setup({ local: avatarAccounts(AVATAR_URL) });
  await settleBoot();
  env.iconCalls.length = 0;
  seedLogin(env);
  let release; const gate = new Promise((r) => { release = r; });
  let started; const startedP = new Promise((r) => { started = r; });
  installAvatarStubs(ext, { fetchImpl: async () => { started(); await gate; return { ok: true, status: 200, blob: async () => ({}) }; } });
  const p1 = ext.call('refreshActionIcon');
  await startedP;
  env.jar.length = 0;            // 会话中途退出登录
  const r2 = await ext.call('refreshActionIcon');
  assert.equal(r2.avatar, false);
  const nAtFallback = env.iconCalls.length;
  release();
  const r1 = await p1;
  assert.equal(r1.stale, true, '过期的那次刷新必须自我作废');
  assert.equal(env.iconCalls.length, nAtFallback, '过期头像不得再落地');
  const last = env.iconCalls[env.iconCalls.length - 1];
  assert.deepEqual(plain(last.path), FALLBACK_ICON);
});

test('AN6 activeAccount 写入后自动刷新工具栏图标', async () => {
  const { env, ext } = setup({ local: avatarAccounts(AVATAR_URL) });
  await settleBoot();
  env.iconCalls.length = 0;
  seedLogin(env);
  installAvatarStubs(ext);
  await env.chrome.storage.local.set({ activeAccount: ACC });
  for (let i = 0; i < 100 && env.iconCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(env.iconCalls.length > 0, 'storage.onChanged 应触发刷新');
  const last = env.iconCalls[env.iconCalls.length - 1];
  assert.ok(last.imageData && last.imageData[16], '应落到头像图标');
});

test('AN7 manifest 默认图标指向 Steam 图标，并放行头像 CDN', () => {
  const mf = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.ok(mf.host_permissions.includes('https://*.steamstatic.com/*'));
  assert.ok(mf.host_permissions.includes('https://avatars.st.dl.eccdnx.com/*'));
  assert.equal(mf.action.default_icon['16'], 'icons/steam16.png');
  assert.equal(mf.action.default_icon['32'], 'icons/steam32.png');
  for (const size of [16, 32, 48, 128]) {
    const buf = fs.readFileSync(path.join(EXT_DIR, 'icons', 'steam' + size + '.png'));
    assert.equal(buf[0], 0x89);
    assert.equal(buf[1], 0x50);
  }
});
// ---------- AW. 退出后回到点击退出的页面 ----------
test('AW1 守卫上报页面地址，后台按标签页记录', async () => {
  const fx = contentFixture(null, { hostname: 'help.steampowered.com', href: 'https://help.steampowered.com/zh-cn/' });
  const up = fx.sentOf('STEAM_PAGE_URL');
  assert.equal(up.length, 1);
  assert.equal(up[0].url, 'https://help.steampowered.com/zh-cn/');
  const { env } = setup({ fetch: async () => { throw new Error('stub'); } });
  const sender = { id: 'test-extension-id', url: 'https://help.steampowered.com/zh-cn/', tab: { id: 9 } };
  const r = await sendMsg(env, up[0], sender);
  assert.equal(r.ok, true);
  const st = await env.chrome.storage.session.get(['steamTabPage']);
  assert.equal(st.steamTabPage['9'].url, 'https://help.steampowered.com/zh-cn/');
  await sendMsg(env, { type: 'STEAM_PAGE_URL', url: 'https://help.steampowered.com/zh-cn/login/' }, sender);
  const st2 = await env.chrome.storage.session.get(['steamTabPage']);
  assert.equal(st2.steamTabPage['9'].url, 'https://help.steampowered.com/zh-cn/login/');
});

test('AW2 退出页回执带回该标签页最近页面地址', async () => {
  const { env } = setup({ fetch: async () => { throw new Error('stub'); } });
  const pageSender = { id: 'test-extension-id', url: 'https://help.steampowered.com/zh-cn/login/', tab: { id: 5 } };
  await sendMsg(env, { type: 'STEAM_PAGE_URL', url: pageSender.url }, pageSender);
  const extSender = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/logout.html', tab: { id: 5 } };
  const r = await sendMsg(env, { type: 'LOCAL_LOGOUT', url: 'logout', via: 'dnr' }, extSender);
  assert.equal(r.ok, true);
  assert.equal(r.local, true);
  assert.equal(r.backUrl, 'https://help.steampowered.com/zh-cn/login/');
});

test('AW3 注销地址与外部地址不记为返回页', async () => {
  const { env } = setup({ fetch: async () => { throw new Error('stub'); } });
  const sender = { id: 'test-extension-id', url: 'https://store.steampowered.com/logout/', tab: { id: 6 } };
  await sendMsg(env, { type: 'STEAM_PAGE_URL', url: 'https://store.steampowered.com/logout/' }, sender);
  await sendMsg(env, { type: 'STEAM_PAGE_URL', url: 'https://example.com/' }, sender);
  const st = await env.chrome.storage.session.get(['steamTabPage']);
  assert.ok(!st.steamTabPage || !st.steamTabPage['6'], '不应记录 ' + JSON.stringify(st.steamTabPage));
  const extSender = { id: 'test-extension-id', url: 'chrome-extension://test-extension-id/logout.html', tab: { id: 6 } };
  const r = await sendMsg(env, { type: 'LOCAL_LOGOUT', url: 'logout', via: 'dnr' }, extSender);
  assert.equal(r.backUrl, '');
});

test('AW4 DNR 退出页优先用回执里的来源页', async () => {
  const fx = logoutPageFixture(() => ({ ok: true, local: true, backUrl: 'https://help.steampowered.com/zh-cn/login/' }), { referrer: '' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fx.nav.href, 'https://help.steampowered.com/zh-cn/login/');
});

test('AW5 退出页拒绝把注销地址当返回页', async () => {
  const fx = logoutPageFixture(() => ({ ok: true, local: true, backUrl: 'https://store.steampowered.com/logout/' }), { referrer: '' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fx.nav.href, 'https://store.steampowered.com/');
});

test('AW6 菜单项与脚本退出控件也能拦下', () => {
  const evOf = (tag, text, attrs) => {
    const el = { tagName: tag, href: '', action: '', textContent: text, parentElement: null, getAttribute: (k) => (attrs && attrs[k]) || '' };
    return { target: el, defaultPrevented: false, stopped: false, immediateStopped: false, preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() { this.stopped = true; this.immediateStopped = true; }, stopPropagation() { this.stopped = true; } };
  };
  const fx = contentFixture(null, { hostname: 'store.steampowered.com', href: 'https://store.steampowered.com/account/' });
  const ev = evOf('DIV', '退出登录', { role: 'menuitem' });
  fx.fire('click', ev);
  assert.equal(ev.defaultPrevented, true, '菜单项必须拦下');
  assert.equal(fx.sentOf('LOCAL_LOGOUT')[0].via, 'text');
  const fx2 = contentFixture(null, { hostname: 'store.steampowered.com', href: 'https://store.steampowered.com/account/' });
  const ev2 = evOf('SPAN', '', { onclick: 'Logout()' });
  fx2.fire('click', ev2);
  assert.equal(ev2.defaultPrevented, true, 'onclick 含 logout 必须拦下');
  assert.equal(fx2.sentOf('LOCAL_LOGOUT')[0].via, 'onclick');
});

test('AJ8 写后核对只按写入的域整读，不再补抓 help', async () => {
  const { env, ext } = setup();
  await settleBoot();
  const mc = env.chrome.cookies;
  const og = mc.getAll.bind(mc);
  const ogt = mc.get.bind(mc);
  let roots = [], gets = 0;
  mc.getAll = async (f) => { roots.push(f.domain); return og(f); };
  mc.get = async (d) => { gets++; return ogt(d); };
  const failed = await ext.call('writeAuthCookies', loginCookies(SID, 't'), 0);
  assert.deepEqual(plain(failed), []);
  assert.deepEqual(plain(roots).sort(), ['steam.tv', 'steamcommunity.com', 'steampowered.com'], '只按写入域的根域整读，三个过滤并发');
  assert.equal(gets, 0, '写后核对不得逐名补抓');
});

test('AJ9 探测与 sessions 读取并行', async () => {
  const { env, ext } = setup({ cookies: loginCookies(SID, 'tok') });
  await new Promise((r) => setTimeout(r, 40));
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const local = env.chrome.storage.local;
  const og = local.get.bind(local);
  local.get = async (keys) => {
    if (Array.isArray(keys) && keys.indexOf('sessions') >= 0) await delay(80);
    return og(keys);
  };
  const mc = env.chrome.cookies;
  const ogAll = mc.getAll.bind(mc);
  mc.getAll = async (f) => { await delay(80); return ogAll(f); };
  const t0 = Date.now();
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  const ms = Date.now() - t0;
  assert.equal(res.ok, true, JSON.stringify(plain(res)));
  assert.equal(res.already, true, JSON.stringify(plain(res)));
  assert.ok(ms < 140, 'sessions 读取与探测应并行，串行需要 160ms 以上，实际 ' + ms + 'ms');
});

test('AJ10 收尾计时日志移出响应路径，落盘仍完整', async () => {
  const future = Math.floor(Date.now() / 1000) + 3600;
  const token = 'h.' + Buffer.from(JSON.stringify({ exp: future }), 'utf8').toString('base64url') + '.s';
  const { env, ext } = setup({
    local: { sessions: { [ACC]: { steamId64: SID, refreshToken: 'rt', cookies: loginCookies(SID, token) } } },
    cookies: [{ name: 'steamLoginSecure', domain: 'store.steampowered.com', value: SID_OLD + '||old', hostOnly: true }]
  });
  await new Promise((r) => setTimeout(r, 40));
  await flushDiag(ext);
  const local = env.chrome.storage.local;
  const og = local.get.bind(local);
  const os = local.set.bind(local);
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  let logWrites = 0;
  local.get = async (k) => {
    if (k === 'diagLog' || (Array.isArray(k) && k.indexOf('diagLog') >= 0)) await delay(120);
    return og(k);
  };
  local.set = async (o) => {
    if (o && 'diagLog' in o) { logWrites++; await delay(120); }
    return os(o);
  };
  const t0 = Date.now();
  const res = await ext.call('silentSwitchViaContentScript', ACC, { name: ACC, steamId64: SID, password: 'pw' });
  const ms = Date.now() - t0;
  assert.equal(res.ok, true, JSON.stringify(plain(res)));
  assert.equal(res.via, 'cache_replay');
  assert.ok(ms < 200, '响应不得等待 240ms 的诊断日志落盘，实际 ' + ms + 'ms');
  assert.equal(logWrites, 0, '返回时计时日志写入尚未完成');
  await flushDiag(ext);
  assert.ok(logWrites >= 1, '响应之后计时日志仍必须落盘');
  assert.match(diagText(env), /路径=缓存重放/);
  assert.match(diagText(env), /提交 \d+ms/);
});

test('AO1 浏览器不提供 cookies.onChanged 时后台仍能启动并应答消息', async () => {
  const env = createChrome({
    local: {
      settings: { reloadSteamTabsOnSwitch: true, restoreSessionOnStartup: true },
      accounts: [{ name: ACC, steamId64: SID, password: 'pw' }],
      sessions: {}
    }
  });
  delete env.chrome.cookies.onChanged;
  const ext = loadExtension({ chrome: env.chrome });
  assert.equal(env.messageListeners.length, 1, '消息监听必须注册成功');
  const resp = await sendMsg(env, { type: 'GET_STATE' });
  assert.ok(resp && Array.isArray(resp.accounts), JSON.stringify(plain(resp)).slice(0, 200));
  assert.equal(resp.accounts.length, 1);
  await settleBoot();
  await flushDiag(ext);
});

test('AR1 设置页的窄屏适配仅在竖屏窄屏生效，桌面布局与弹窗样式不变', async () => {
  const popupCss = fs.readFileSync(path.join(EXT_DIR, 'popup/popup.css'), 'utf8');
  const optionsCss = fs.readFileSync(path.join(EXT_DIR, 'options/options.css'), 'utf8');
  assert.match(popupCss, /body \{[^}]*width: 380px;/);
  assert.doesNotMatch(popupCss, /@media/);
  assert.match(optionsCss, /@media \(max-width: 720px\) and \(orientation: portrait\)/);
  const narrow = optionsCss.slice(optionsCss.indexOf('@media (max-width: 720px) and (orientation: portrait)'));
  assert.match(narrow, /\.table-head \{ display: none; \}/);
  assert.match(narrow, /\.acc-row \{ display: flex; flex-wrap: wrap;/);
});

// ---------- AP. 常驻脚本通道：已有 Steam 页面直接换取，不再每次注入 ----------
test('AP1 常驻脚本可用时直接换取，不再调用 executeScript', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env, {
    urlOf: 'https://steamcommunity.com/',
    query: async (q) => (q && q.url ? [{ id: 12, status: 'complete', url: 'https://steamcommunity.com/' }] : [])
  });
  const messages = [];
  env.chrome.tabs.sendMessage = async (id, msg) => {
    messages.push({ id, msg });
    return { ok: true, out: { ok: true, count: 1, pageMs: 12, finalMs: 3, transfers: [{ url: 'https://store.steampowered.com/login/settoken', status: 200, body: '{"result":1}', ms: 5 }], pending: [] } };
  };
  ext.evalIn('switchDeadline = Date.now() + 10000;');
  try {
    const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
    assert.equal(out.ok, true, JSON.stringify(plain(out)));
    assert.equal(messages.length, 1, '应向常驻脚本发一次换取消息');
    assert.equal(messages[0].id, 12);
    assert.equal(messages[0].msg.type, 'PAGE_MINT');
    assert.equal(messages[0].msg.args.refreshToken, 'rt');
    assert.equal(messages[0].msg.args.sessionId, 's');
    assert.equal(messages[0].msg.args.steamid, SID);
    assert.ok(messages[0].msg.args.deadline > Date.now(), '必须传入切换预算的绝对时间');
    assert.deepEqual(seen.injected, [], '常驻脚本成功时不得再注入脚本');
    assert.match(diagText(env), /常驻通道 1 次/);
    assert.match(diagText(env), /通道等待 \d+ms \+ 页面内 12ms/);
  } finally {
    ext.evalIn('switchDeadline = 0;');
  }
});

test('AP2 常驻脚本通道没有接收端时回退 executeScript', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env, {
    urlOf: 'https://steamcommunity.com/',
    query: async (q) => (q && q.url ? [{ id: 12, status: 'complete', url: 'https://steamcommunity.com/' }] : [])
  });
  env.chrome.tabs.sendMessage = async () => { throw new Error('Could not establish connection. Receiving end does not exist.'); };
  const out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  assert.equal(out.ok, true, JSON.stringify(plain(out)));
  assert.deepEqual(seen.injected, [12], '没有常驻脚本时必须回退注入');
  assert.match(diagText(env), /注入 1 次/);
  assert.doesNotMatch(diagText(env), /常驻通道 \d+ 次/);
});

test('AP3 常驻脚本通道无响应时按剩余预算收束，不再注入', async () => {
  const { env, ext } = setup();
  const seen = stubPageMint(env, {
    urlOf: 'https://steamcommunity.com/',
    query: async (q) => (q && q.url ? [{ id: 12, status: 'complete', url: 'https://steamcommunity.com/' }] : [])
  });
  env.chrome.tabs.sendMessage = () => new Promise(() => {});
  ext.evalIn('switchDeadline = Date.now() + 700;');
  const t0 = Date.now();
  let out;
  try {
    out = await ext.call('pageMintWebCookies', 's', 'rt', SID);
  } finally {
    ext.evalIn('switchDeadline = 0;');
  }
  const ms = Date.now() - t0;
  assert.equal(out.ok, false, JSON.stringify(plain(out)));
  assert.match(String(out.msg), /常驻脚本通道投递后 \d+ms 仍没有返回结果/);
  assert.ok(ms < 1600, '通道无响应不得越过剩余预算，实际 ' + ms + 'ms');
  assert.deepEqual(seen.injected, [], '通道已建立等待时不得并行注入');
  assert.deepEqual(seen.created, [], '剩余预算不足时不得新开页面');
});

test('AP4 常驻脚本随退出守卫在全部 Steam 页面文档启动时加载', () => {
  const mf = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  const guard = mf.content_scripts.find((c) => (c.js || []).indexOf('logout-guard.js') >= 0);
  assert.ok(guard, '必须有守卫注入');
  const iMint = guard.js.indexOf('page-mint.js');
  const iGuard = guard.js.indexOf('logout-guard.js');
  assert.ok(iMint >= 0, '守卫注入必须包含 page-mint.js');
  assert.ok(iMint < iGuard, 'page-mint.js 必须先于 logout-guard.js 加载');
  assert.equal(guard.run_at, 'document_start');
  for (const pat of ['https://*.steampowered.com/*', 'https://*.steamcommunity.com/*', 'https://*.steam.tv/*']) {
    assert.ok(guard.matches.includes(pat), '守卫 matches 缺 ' + pat);
  }
  const p = path.join(EXT_DIR, 'page-mint.js');
  assert.ok(fs.existsSync(p), '必须存在 page-mint.js');
});

test('AP5 常驻脚本接收 PAGE_MINT 并在隔离世界执行换取', async () => {
  const listeners = [];
  const fetchCalls = [];
  const fakeFetch = async (url, init) => {
    fetchCalls.push({ url: String(url), init: init || {} });
    if (String(url).indexOf('finalizelogin') >= 0) {
      return { status: 200, json: async () => ({ steamID: SID, transfer_info: [{ url: 'https://store.steampowered.com/login/settoken', params: { nonce: 'n' } }] }) };
    }
    return { status: 200, text: async () => '{"result":1}' };
  };
  const chrome = {
    runtime: {
      id: 'test-extension-id',
      onMessage: { addListener(fn) { listeners.push(fn); } },
      sendMessage() {}
    }
  };
  const window = { addEventListener() {} };
  const document = { addEventListener() {} };
  const loc = { hostname: 'store.steampowered.com', href: 'https://store.steampowered.com/' };
  const ctx = vm.createContext({
    window, document, location: loc, chrome, self: {}, fetch: fakeFetch, FormData, AbortController, URL,
    setTimeout, clearTimeout, setInterval() { return 0; }, clearInterval() {}, console, Date, Math, JSON, Promise, RegExp, String, Number, Array, Object, Error
  });
  for (const f of ['page-mint.js', 'logout-guard.js']) {
    const file = path.join(EXT_DIR, f);
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: file });
  }
  assert.equal(listeners.length, 1, '必须注册 PAGE_MINT 消息监听');
  const args = { refreshToken: 'rt', sessionId: 'sid', steamid: SID, deadline: Date.now() + 5000 };
  let timer = null;
  const resp = await new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('常驻脚本没有回传换取结果')), 2000);
    const keep = listeners[0]({ type: 'PAGE_MINT', args }, {}, (v) => { clearTimeout(timer); resolve(v); });
    assert.equal(keep, true, '异步换取必须保持消息通道打开');
  });
  assert.equal(resp.ok, true, JSON.stringify(plain(resp)));
  assert.equal(resp.out.ok, true, JSON.stringify(plain(resp.out)));
  assert.equal(fetchCalls.filter((c) => c.url.indexOf('finalizelogin') >= 0).length, 1);
  const st = fetchCalls.find((c) => c.url.indexOf('settoken') >= 0);
  assert.ok(st, '必须发出 settoken 请求');
  assert.equal(st.init.method, 'POST');
  assert.equal(st.init.credentials, 'include');
});

test('AQ1 弹窗账户名优先显示 Steam 昵称，无昵称时回退账户名', async () => {
  const accounts = [
    { name: 'test_account', personaName: 'Test Persona', steamId64: '76561190000000001', avatar: 'x', hasSharedSecret: true, hasIdentitySecret: true },
    { name: 'acct2', personaName: '', steamId64: '76561190000000004', avatar: 'x', hasSharedSecret: true, hasIdentitySecret: true }
  ];
  const fx = popupFixture(accounts);
  const listEl = fx.document.querySelector('#list');
  await new Promise((r) => setTimeout(r, 60));
  const texts = [];
  const walk = (n) => {
    if (!n) return;
    if (n.className === 'name-text') texts.push(n.textContent);
    (n.children || []).forEach(walk);
  };
  listEl.children.forEach(walk);
  assert.deepEqual(texts, ['Test Persona', 'acct2']);
});

// ---------- AS. 双语 ----------
test('AS1 双语词条表完整，清单与静态标记的键在两种语言中都有文案', () => {
  const zh = TEST_LOCALES.zh_CN;
  const en = TEST_LOCALES.en;
  const zk = Object.keys(zh).sort();
  const ek = Object.keys(en).sort();
  assert.deepEqual(ek, zk, '两种语言的词条键必须一致');
  assert.ok(zk.length >= 290, '词条数异常 ' + zk.length);
  for (const k of zk) {
    const z = String((zh[k] && zh[k].message) || '');
    const e = String((en[k] && en[k].message) || '');
    assert.ok(z.length > 0, '中文文案为空：' + k);
    assert.ok(e.length > 0, '英文文案为空：' + k);
    assert.ok(/[\u4e00-\u9fff]/.test(z) || z.indexOf('{') >= 0, '中文文案缺少中文：' + k);
    assert.ok(!/[\u4e00-\u9fff]/.test(e), '英文文案混入中文：' + k + ' -> ' + e);
    const zp = (z.match(/\{\d+\}/g) || []).sort().join(',');
    const ep = (e.match(/\{\d+\}/g) || []).sort().join(',');
    assert.equal(ep, zp, '占位符不一致：' + k);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.default_locale, 'en');
  for (const field of ['name', 'short_name', 'description']) {
    const m = /^__MSG_(.+)__$/.exec(manifest[field]);
    assert.ok(m, field + ' 必须走 __MSG_ 占位');
    assert.ok(zh[m[1]] && en[m[1]], field + ' 的词条缺失：' + m[1]);
  }
  const am = /^__MSG_(.+)__$/.exec(manifest.action.default_title);
  assert.ok(am && zh[am[1]] && en[am[1]], 'action.default_title 词条缺失');
  const htmlFiles = ['popup/popup.html', 'options/options.html', 'logout.html'];
  for (const rel of htmlFiles) {
    const html = fs.readFileSync(path.join(EXT_DIR, rel), 'utf8');
    const keys = [];
    for (const attr of ['data-i18n', 'data-i18n-placeholder', 'data-i18n-aria-label']) {
      const re = new RegExp(attr + '="([^"]+)"', 'g');
      let m;
      while ((m = re.exec(html))) keys.push(m[1]);
    }
    assert.ok(keys.length > 0, rel + ' 没有静态词条标记');
    for (const k of keys) {
      assert.ok(zh[k] && en[k], rel + ' 引用了不存在的词条：' + k);
    }
  }
});

test('AS2 英文环境弹窗走英文文案，中文环境保持中文', async () => {
  const collect = (n, out) => {
    if (!n) return out;
    if (n.textContent) out.push(String(n.textContent));
    (n.children || []).forEach((c) => collect(c, out));
    return out;
  };
  const enFx = popupFixture([], 'en');
  await new Promise((r) => setTimeout(r, 60));
  const enTexts = collect(enFx.document.querySelector('#list'), []).join(' ');
  assert.ok(enTexts.indexOf('No accounts yet') >= 0, '英文空列表提示缺失：' + enTexts);
  assert.ok(!/[\u4e00-\u9fff]/.test(enTexts), '英文环境出现中文：' + enTexts);
  const zhFx = popupFixture([]);
  await new Promise((r) => setTimeout(r, 60));
  const zhTexts = collect(zhFx.document.querySelector('#list'), []).join(' ');
  assert.ok(zhTexts.indexOf('还没有账户') >= 0, '中文空列表提示缺失：' + zhTexts);
});

test('AS3 英文环境后台返回英文错误', async () => {
  const en = setup({ locale: 'en' });
  const r = await sendMsg(en.env, { type: 'SWITCH', name: 'nope', force: false });
  assert.equal(r.ok, false);
  assert.equal(r.msg, 'Account not found: nope');
  const zh = setup();
  const z = await sendMsg(zh.env, { type: 'SWITCH', name: 'nope', force: false });
  assert.equal(z.msg, '未找到账户 nope');
});

test('AS4 登录错误分类兼容英文输入并输出对应语言', () => {
  const en = setup({ locale: 'en' }).ext;
  const zh = setup().ext;
  assert.ok(en.call('classifyLoginError', 'Error: finalizelogin HTTP 403').indexOf('Steam rejected the final step') === 0);
  assert.ok(en.call('classifyLoginError', 'Steam rejected the imported authenticator code (error 88)').indexOf('Steam rejected the imported mobile authenticator code') === 0);
  assert.ok(en.call('classifyLoginError', 'The code must wait for the next authenticator window').indexOf('authenticator window') >= 0);
  assert.ok(en.call('classifyLoginError', 'Login polling did not obtain a token').indexOf('Steam rejected the sign-in') === 0);
  assert.ok(zh.call('classifyLoginError', 'finalizelogin HTTP 403').indexOf('Steam 拒绝了这次登录收尾') === 0);
  assert.ok(zh.call('classifyLoginError', 'TwoFactorCodeMismatch').indexOf('Steam 不接受该账户导入的手机令牌码') === 0);
  assert.ok(zh.call('classifyLoginError', '随机异常').length > 0);
});

// ---------- TL. 通过 Steam 登录添加/迁移令牌 ----------
const TL_SECRET_B64 = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const TL_SECRET_BUF = Buffer.from(TL_SECRET_B64, 'base64');
const TL_IDENTITY_B64 = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';
const TL_IDENTITY_BUF = Buffer.from(TL_IDENTITY_B64, 'base64');
const TL_SECRET1_BUF = Buffer.from('DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD', 'base64');
function pbMsg(field, bytes) {
  const raw = Buffer.from(bytes);
  const head = [(field << 3) | 2];
  let n = raw.length;
  while (n > 127) { head.push((n & 127) | 128); n >>= 7; }
  head.push(n);
  return Buffer.concat([Buffer.from(head), raw]);
}
function pbRead(buf) {
  const b = Buffer.from(buf);
  const out = [];
  let pos = 0;
  const varint = () => {
    let shift = 0n, val = 0n, byte;
    do { byte = b[pos++]; val |= BigInt(byte & 0x7f) << shift; shift += 7n; } while (byte & 0x80);
    return val;
  };
  while (pos < b.length) {
    const tag = varint();
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) out.push({ field, wire, value: varint() });
    else if (wire === 1) { out.push({ field, wire, bytes: b.slice(pos, pos + 8) }); pos += 8; }
    else if (wire === 2) { const len = Number(varint()); out.push({ field, wire, bytes: b.slice(pos, pos + len) }); pos += len; }
    else if (wire === 5) { out.push({ field, wire, bytes: b.slice(pos, pos + 4) }); pos += 4; }
    else break;
  }
  return out;
}
function pbGet(list, field) { return list.filter((x) => x.field === field); }
function formProto(init) {
  const body = init && init.body;
  const b64 = body && typeof body.get === 'function' ? body.get('input_protobuf_encoded') : '';
  return Buffer.from(String(b64 || ''), 'base64');
}
function tlRsa() {
  return apiResp(Buffer.concat([pbLen(1, RSA_MOD), pbLen(2, '010001'), pbVarint(3, 99)]), { 'x-eresult': '1', date: new Date().toUTCString() });
}
function tlBegin(types) {
  const parts = [pbVarint(1, 777), pbMsg(2, Buffer.from('req-1', 'utf8')), pbVarint(5, 12345)];
  for (const t of types) parts.push(pbMsg(4, Buffer.concat([pbVarint(1, t)])));
  return apiResp(Buffer.concat(parts), { 'x-eresult': '1' });
}
function tlAddBody() {
  return Buffer.concat([
    pbMsg(1, TL_SECRET_BUF), pbVarint(2, 4242), pbLen(3, 'R-E2E'), pbLen(4, 'otpauth://x'),
    pbVarint(5, 1700000000), pbLen(6, 'test_account'), pbLen(7, 'gid'), pbMsg(8, TL_IDENTITY_BUF),
    pbMsg(9, TL_SECRET1_BUF), pbVarint(10, 1), pbVarint(12, 3)
  ]);
}

test('TL1 mobileLogin 以 MobileApp 平台发起凭证登录并进入令牌码阶段', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (/GetPasswordRSAPublicKey/.test(u)) return tlRsa();
    if (/BeginAuthSessionViaCredentials/.test(u)) { bodies.push(formProto(init)); return tlBegin([3]); }
    throw new Error('unexpected request ' + u);
  };
  const { ext } = setup({ fetch: fetchImpl });
  const out = await ext.global.SteamAuth.mobileLogin({ username: 'mobile_u1', password: 'pw', sharedSecret: '' });
  assert.equal(out.ok, false);
  assert.equal(out.needCode, true);
  assert.equal(out.codeType, 3);
  assert.equal(out.session.steamid, '12345');
  assert.equal(out.session.clientId, '777');
  const f = pbRead(bodies[0]);
  assert.equal(Number(pbGet(f, 6)[0].value), 3, 'platform_type 必须为 3');
  assert.equal(pbGet(f, 8)[0].bytes.toString('utf8'), 'Mobile', 'website_id 必须为 Mobile');
  assert.equal(Number(pbGet(f, 5)[0].value), 0, 'remember_login 必须为 false');
  const dd = pbRead(pbGet(f, 9)[0].bytes);
  assert.equal(Number(pbGet(dd, 2)[0].value), 3, 'device_details.platform_type 必须为 3');
  assert.equal(pbGet(dd, 1)[0].bytes.toString('utf8'), 'Steam Account Switcher');
});

test('TL2 mobileLogin 带令牌时自动提交 TOTP 并返回 access_token', async () => {
  let guardBody = null;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (/GetPasswordRSAPublicKey/.test(u)) return tlRsa();
    if (/BeginAuthSessionViaCredentials/.test(u)) return tlBegin([3]);
    if (/UpdateAuthSessionWithSteamGuardCode/.test(u)) { guardBody = formProto(init); return apiResp(Buffer.alloc(0), { 'x-eresult': '1' }); }
    if (/PollAuthSessionStatus/.test(u)) return apiResp(Buffer.concat([pbLen(3, 'rt-1'), pbLen(4, 'at-1'), pbLen(6, 'mobile_u2')]), { 'x-eresult': '1' });
    throw new Error('unexpected request ' + u);
  };
  const { ext } = setup({ fetch: fetchImpl });
  const out = await ext.global.SteamAuth.mobileLogin({ username: 'mobile_u2', password: 'pw', sharedSecret: TL_SECRET_B64 });
  assert.equal(out.ok, true, JSON.stringify(plain(out)));
  assert.equal(out.accessToken, 'at-1');
  assert.equal(out.refreshToken, 'rt-1');
  assert.equal(out.steamid, '12345');
  assert.ok(guardBody, '必须自动提交令牌码');
  const gf = pbRead(guardBody);
  assert.equal(Number(pbGet(gf, 4)[0].value), 3, 'code_type 必须为 3');
  assert.equal(pbGet(gf, 3)[0].bytes.toString('utf8').length, 5, 'TOTP 必须为 5 位');
});

test('TL3 addAuthenticator 携带 access_token 并解码令牌字段', async () => {
  let tfUrl = '';
  let reqBody = null;
  const fetchImpl = async (url, init) => {
    if (/ITwoFactorService\/AddAuthenticator\/v1/.test(String(url))) { tfUrl = String(url); reqBody = formProto(init); return apiResp(tlAddBody(), { 'x-eresult': '1' }); }
    throw new Error('unexpected request ' + url);
  };
  const { ext } = setup({ fetch: fetchImpl });
  const resp = await ext.global.SteamAuth.addAuthenticator(SID, 'at-xyz', 'android:dev-1', 0);
  assert.ok(tfUrl.indexOf('?access_token=at-xyz') > 0, '必须携带 access_token：' + tfUrl);
  assert.equal(resp.sharedSecret, TL_SECRET_BUF.toString('base64'));
  assert.equal(resp.identitySecret, TL_IDENTITY_BUF.toString('base64'));
  assert.equal(resp.secret1, TL_SECRET1_BUF.toString('base64'));
  assert.equal(resp.revocationCode, 'R-E2E');
  assert.equal(resp.serialNumber, '4242');
  assert.equal(resp.status, 1);
  assert.equal(resp.confirmType, 3);
  assert.equal(resp.accountName, 'test_account');
  const f = pbRead(reqBody);
  assert.equal(Number(pbGet(f, 4)[0].value), 1, 'authenticator_type 必须为 1');
  assert.equal(pbGet(f, 5)[0].bytes.toString('utf8'), 'android:dev-1');
  assert.equal(pbGet(f, 6)[0].bytes.toString('utf8'), '1');
  assert.equal(Number(pbGet(f, 8)[0].value), 2, 'version 必须为 2');
});

test('TL4 ITwoFactorService 非 1 的 x-eresult 抛错并带 eresult', async () => {
  const fetchImpl = async () => apiResp(Buffer.alloc(0), { 'x-eresult': '29', 'x-error_message': 'DuplicateRequest' });
  const { ext } = setup({ fetch: fetchImpl });
  let err = null;
  try { await ext.global.SteamAuth.addAuthenticator(SID, 'at-1', 'dev', 0); } catch (e) { err = e; }
  assert.ok(err, '必须抛错');
  assert.equal(err.eresult, 29);
  assert.match(String(err.message), /AddAuthenticator/);
});

test('TL5 finalizeAddAuthenticator 区分令牌码错误、成功与重试耗尽', async () => {
  const runFin = async (bodyBuf, opts) => {
    const bodies = [];
    const { ext } = setup({ fetch: async (url, init) => { bodies.push(formProto(init)); return apiResp(bodyBuf, { 'x-eresult': '1' }); } });
    const out = await ext.global.SteamAuth.finalizeAddAuthenticator(SID, 'at-1', TL_SECRET_B64, 'ACT-1', false, 0, opts || { maxTries: 1 });
    return { out: plain(out), bodies };
  };
  const bad = await runFin(pbVarint(4, 89));
  assert.equal(bad.out.ok, false);
  assert.equal(bad.out.reason, 'bad_code');
  assert.equal(bad.out.tries, 1);
  const badBody = pbRead(bad.bodies[0]);
  assert.equal(pbGet(badBody, 4)[0].bytes.toString('utf8'), 'ACT-1', '激活码必须写入字段 4');
  assert.equal(Number(pbGet(badBody, 6)[0].value), 0, '邮箱激活时 validate_sms_code 必须为 false');
  const ok = await runFin(pbVarint(1, 1));
  assert.equal(ok.out.ok, true, JSON.stringify(ok.out));
  const ex = await runFin(pbVarint(2, 1), { maxTries: 1 });
  assert.equal(ex.out.ok, false);
  assert.equal(ex.out.reason, 'exhausted');
  assert.equal(ex.out.tries, 1);
  const { ext: ext89 } = setup({ fetch: async () => apiResp(Buffer.alloc(0), { 'x-eresult': '89', 'x-error_message': 'InvalidActivationCode' }) });
  const out89 = plain(await ext89.global.SteamAuth.finalizeAddAuthenticator(SID, 'at-1', TL_SECRET_B64, 'ACT-1', true, 0, { maxTries: 1 }));
  assert.deepEqual(out89, { ok: false, status: 89, reason: 'bad_code', tries: 1 });
  assert.equal(ext89.global.SteamAuth.windowWaitSeconds(1000000020, 1000000049), 2);
  assert.equal(ext89.global.SteamAuth.windowWaitSeconds(1000000020, 1000000050), 0);
});

test('TL6 removeAuthenticatorStart 与 Continue 解析 replacement_token', async () => {
  const replacement = Buffer.concat([pbMsg(1, TL_SECRET_BUF), pbVarint(2, 999), pbLen(3, 'R-NEW-1'), pbLen(6, 'test_account'), pbMsg(8, TL_IDENTITY_BUF), pbVarint(10, 1)]);
  let contBody = null;
  let startCalled = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.indexOf('RemoveAuthenticatorViaChallengeStart') >= 0) { startCalled++; return apiResp(Buffer.alloc(0), { 'x-eresult': '1' }); }
    if (u.indexOf('RemoveAuthenticatorViaChallengeContinue') >= 0) { contBody = formProto(init); return apiResp(Buffer.concat([pbVarint(1, 1), pbMsg(2, replacement)]), { 'x-eresult': '1' }); }
    throw new Error('unexpected ' + u);
  };
  const { ext } = setup({ fetch: fetchImpl });
  const st = await ext.global.SteamAuth.removeAuthenticatorStart('at-1');
  assert.equal(startCalled, 1);
  assert.equal(st.ok, true, '空响应体按成功处理');
  const out = await ext.global.SteamAuth.removeAuthenticatorContinue('at-1', 'K9F2X');
  assert.equal(out.ok, true, JSON.stringify(plain(out)));
  assert.equal(out.response.sharedSecret, TL_SECRET_BUF.toString('base64'));
  assert.equal(out.response.revocationCode, 'R-NEW-1');
  const f = pbRead(contBody);
  assert.equal(pbGet(f, 1)[0].bytes.toString('utf8'), 'K9F2X');
  assert.equal(Number(pbGet(f, 2)[0].value), 1, 'generate_new_token 必须为 true');
  assert.equal(Number(pbGet(f, 3)[0].value), 2, 'version 必须为 2');
  const { ext: extBad } = setup({ fetch: async () => apiResp(pbVarint(1, 0), { 'x-eresult': '1' }) });
  const bad = plain(await extBad.global.SteamAuth.removeAuthenticatorContinue('at-1', 'X'));
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'bad_code');
  const { ext: extEmpty } = setup({ fetch: async () => apiResp(Buffer.alloc(0), { 'x-eresult': '1' }) });
  const empty = plain(await extEmpty.global.SteamAuth.removeAuthenticatorContinue('at-1', 'X'));
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'no_token');
});

test('TL7 令牌添加消息仅限扩展页且无会话时报会话失效', async () => {
  const { env } = setup();
  const denied = await sendMsg(env, { type: 'TOKEN_LINK_STATUS' }, { id: 'test-extension-id', url: 'https://example.com/', origin: 'https://example.com' });
  assert.deepEqual(plain(denied), { ok: false, msg: 'denied' });
  const deniedStart = await sendMsg(env, { type: 'TOKEN_LINK_START', username: 'u', password: 'pw' }, { id: 'test-extension-id', url: 'https://example.com/' });
  assert.deepEqual(plain(deniedStart), { ok: false, msg: 'denied' });
  const idle = await sendMsg(env, { type: 'TOKEN_LINK_STATUS' });
  assert.deepEqual(plain(idle), { ok: true, active: false });
  const noUser = await sendMsg(env, { type: 'TOKEN_LINK_START', username: '  ', password: 'pw' });
  assert.equal(noUser.ok, false);
  assert.equal(noUser.msg, '请输入账户。');
  const { env: env2 } = setup({ local: { accounts: [{ name: ACC, steamId64: SID }] } });
  const noPwd = await sendMsg(env2, { type: 'TOKEN_LINK_START', username: ACC, password: '' });
  assert.equal(noPwd.msg, '请输入 Steam 密码。');
  const expired = await sendMsg(env, { type: 'TOKEN_LINK_FINALIZE', code: 'ABC' });
  assert.equal(expired.msg, '登录会话已失效，请重新登录。');
  const expired2 = await sendMsg(env, { type: 'TOKEN_LINK_CODE', code: 'ABC' });
  assert.equal(expired2.msg, '登录会话已失效，请重新登录。');
});

test('TL8 令牌码登录后进入激活阶段，FINALIZE 成功写入账户令牌', async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (/GetPasswordRSAPublicKey/.test(u)) return tlRsa();
    if (/BeginAuthSessionViaCredentials/.test(u)) return tlBegin([3]);
    if (/UpdateAuthSessionWithSteamGuardCode/.test(u)) return apiResp(Buffer.alloc(0), { 'x-eresult': '1' });
    if (/PollAuthSessionStatus/.test(u)) return apiResp(Buffer.concat([pbLen(3, 'rt-1'), pbLen(4, 'at-1'), pbLen(6, 'test_account')]), { 'x-eresult': '1' });
    if (/ITwoFactorService\/AddAuthenticator\/v1/.test(u)) return apiResp(tlAddBody(), { 'x-eresult': '1' });
    if (/ITwoFactorService\/FinalizeAddAuthenticator\/v1/.test(u)) return apiResp(pbVarint(1, 1), { 'x-eresult': '1' });
    throw new Error('unexpected ' + u);
  };
  const { env } = setup({ fetch: fetchImpl });
  const started = await sendMsg(env, { type: 'TOKEN_LINK_START', username: 'new_user', password: 'pw' });
  assert.equal(started.ok, true, JSON.stringify(plain(started)));
  assert.equal(started.stage, 'code');
  assert.equal(env.stored('tokenLink').stage, 'code');
  const coded = await sendMsg(env, { type: 'TOKEN_LINK_CODE', code: '22222' });
  assert.equal(coded.ok, true, JSON.stringify(plain(coded)));
  assert.equal(coded.stage, 'finalize');
  assert.equal(coded.confirmType, 3);
  const st = env.stored('tokenLink');
  assert.equal(st.stage, 'finalize');
  assert.equal(st.accessToken, 'at-1');
  assert.ok(String(st.deviceId).indexOf('android:') === 0, 'deviceId 必须由 steamid 派生：' + st.deviceId);
  const status = await sendMsg(env, { type: 'TOKEN_LINK_STATUS' });
  assert.equal(status.active, true);
  assert.equal(status.stage, 'finalize');
  const fin = await sendMsg(env, { type: 'TOKEN_LINK_FINALIZE', code: 'ACT-1' });
  assert.equal(fin.ok, true, JSON.stringify(plain(fin)));
  assert.equal(fin.stage, 'done');
  assert.equal(fin.revocationCode, 'R-E2E');
  const all = env.stored('accounts');
  assert.equal(all.length, 2, '新用户名必须新增账户');
  const acc = all[1];
  assert.equal(acc.name, 'new_user');
  assert.equal(acc.loginName, 'test_account');
  assert.equal(acc.steamId64, '12345');
  assert.equal(acc.password, 'pw', '输入的密码必须写入账户');
  assert.equal(acc.sharedSecret, TL_SECRET_BUF.toString('base64'));
  assert.equal(acc.identitySecret, TL_IDENTITY_BUF.toString('base64'));
  assert.equal(acc.maFile.revocation_code, 'R-E2E');
  assert.equal(acc.maFile.fully_enrolled, true);
  assert.equal(acc.maFile.device_id, st.deviceId);
  assert.equal(acc.maFile.steam_id, '12345');
  assert.equal(env.stored('tokenLink'), undefined, '完成后临时会话必须清除');
  const after = await sendMsg(env, { type: 'TOKEN_LINK_STATUS' });
  assert.deepEqual(plain(after), { ok: true, active: false });
});

test('TL9 已有令牌的账户自动进入迁移阶段，验证码完成后保存新令牌', async () => {
  const replacement = Buffer.concat([pbMsg(1, TL_SECRET_BUF), pbVarint(2, 999), pbLen(3, 'R-NEW-1'), pbLen(6, 'test_account'), pbMsg(8, TL_IDENTITY_BUF), pbVarint(10, 1)]);
  const fetchImpl = async (url) => {
    const u = String(url);
    if (/GetPasswordRSAPublicKey/.test(u)) return tlRsa();
    if (/BeginAuthSessionViaCredentials/.test(u)) return tlBegin([3]);
    if (/UpdateAuthSessionWithSteamGuardCode/.test(u)) return apiResp(Buffer.alloc(0), { 'x-eresult': '1' });
    if (/PollAuthSessionStatus/.test(u)) return apiResp(Buffer.concat([pbLen(3, 'rt-1'), pbLen(4, 'at-1'), pbLen(6, 'test_account')]), { 'x-eresult': '1' });
    if (/ITwoFactorService\/AddAuthenticator\/v1/.test(u)) return apiResp(Buffer.alloc(0), { 'x-eresult': '29', 'x-error_message': 'DuplicateRequest' });
    if (/RemoveAuthenticatorViaChallengeStart/.test(u)) return apiResp(Buffer.alloc(0), { 'x-eresult': '1' });
    if (/RemoveAuthenticatorViaChallengeContinue/.test(u)) return apiResp(Buffer.concat([pbVarint(1, 1), pbMsg(2, replacement)]), { 'x-eresult': '1' });
    throw new Error('unexpected ' + u);
  };
  const { env } = setup({ fetch: fetchImpl, local: { accounts: [{ name: ACC, steamId64: SID, password: 'pw', sharedSecret: TL_SECRET_B64 }] } });
  const started = await sendMsg(env, { type: 'TOKEN_LINK_START', username: ACC, password: 'pw' });
  assert.equal(started.ok, true, JSON.stringify(plain(started)));
  assert.equal(started.stage, 'migrateCode');
  assert.equal(env.stored('tokenLink').stage, 'migrateCode');
  const done = await sendMsg(env, { type: 'TOKEN_LINK_MIGRATE_CONTINUE', code: 'K9F2X' });
  assert.equal(done.ok, true, JSON.stringify(plain(done)));
  assert.equal(done.stage, 'done');
  assert.equal(done.revocationCode, 'R-NEW-1');
  const acc = env.stored('accounts')[0];
  assert.equal(acc.maFile.revocation_code, 'R-NEW-1');
  assert.equal(acc.maFile.shared_secret, TL_SECRET_BUF.toString('base64'));
  assert.equal(env.stored('tokenLink'), undefined);
});

// ---------- 运行 ----------
let failed = 0;
for (const c of CASES) {
  try {
    await c.fn();
    console.log('PASS  ' + c.name);
  } catch (e) {
    failed++;
    console.log('FAIL  ' + c.name);
    console.log('      ' + String((e && e.stack) || e).split('\n').slice(0, 3).join('\n      '));
  }
}
console.log('\n' + (CASES.length - failed) + '/' + CASES.length + ' passed');
if (failed) process.exitCode = 1;
