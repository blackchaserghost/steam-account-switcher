// page-mint.js — 页面内换取网页登录 cookie 的共享实现。
// 常驻内容脚本（隔离世界）与 chrome.scripting.executeScript 回退路径共用这一份代码。
// 注意：pageMint 会被序列化后注入页面，不能引用外部作用域里的任何东西。

// ——— 在 steamcommunity 页面上下文里换取网页 cookie ———
// 依据：Tools\_shared\steam-net.js:238 的 loginSteamAccount 最终由 steam-session 的 getWebCookies()
// 完成，它在发 finalizelogin / settoken 时显式带 Origin: https://steamcommunity.com 与
// Referer: https://steamcommunity.com/。扩展的 fetch 设不了这两个头（浏览器按扩展来源写成
// chrome-extension://），真机表现就是 5 个域 settoken 一律 200 + {\"result\":8}(InvalidParam)、
// 一条 steamLoginSecure 都不签。所以这一步挪到页面里执行，让浏览器自己按页面来源填头。
// 注意：pageMint 会被序列化后注入页面，不能引用外部作用域里的任何东西。
async function pageMint(args) {
  // 页面内计时：注入等待（投递到页面）与页面内请求耗时是两个完全不同的原因，日志必须能分开。
  const tPage = Date.now();
  const out = { ok: false, finalStatus: 0, finalErr: '', count: 0, transfers: [], pending: [], pageMs: 0, finalMs: 0 };
  const form = function (obj) {
    const f = new FormData();
    Object.keys(obj).forEach(function (k) { f.append(k, obj[k]); });
    return f;
  };
  let data = null;
  try {
    const res = await fetch('https://login.steampowered.com/jwt/finalizelogin', {
      method: 'POST',
      credentials: 'include',
      body: form({ nonce: args.refreshToken, sessionid: args.sessionId, redir: 'https://steamcommunity.com/login/home/?goto=' })
    });
    out.finalStatus = res.status;
    out.finalMs = Date.now() - tPage;
    data = await res.json().catch(function () { return null; });
  } catch (e) { out.finalErr = String((e && e.message) || e); return out; }
  if (!data) { out.finalErr = 'finalizelogin 返回的不是 JSON'; return out; }
  if (data.error) { out.finalErr = 'finalizelogin error ' + data.error; return out; }
  const sid = String(data.steamID || args.steamid || '');
  const list = data.transfer_info || [];
  out.count = list.length;
  // 五个域的 settoken 互不依赖，必须并发：串行等于把 5 个 RTT 相加，
  // 实测这一步是整条切换里最长的纯等待。顺序仍按 transfer_info 排列，便于对日志。
  const one = async function (t, signal) {
    const body = { steamID: sid };
    const params = t.params || {};
    Object.keys(params).forEach(function (k) { body[k] = params[k]; });
    const tOne = Date.now();
    try {
      const r2 = await fetch(t.url, { method: 'POST', credentials: 'include', body: form(body), signal: signal });
      const txt = await r2.text().catch(function () { return ''; });
      return { url: String(t.url || ''), status: r2.status, body: String(txt).slice(0, 200), ms: Date.now() - tOne };
    } catch (e) {
      return { url: String(t.url || ''), err: String((e && e.message) || e), ms: Date.now() - tOne };
    }
  };
  // 五个登录域缺一不可：全部发出，统一等到预算到点；到点仍未落地的请求直接中止，
  // 免得回滚之后迟到的 settoken 又把 cookie 写回 jar。
  const sleepPage = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  const deadline = Number(args && args.deadline) > 0 ? Number(args.deadline) : (Date.now() + 15000);
  // 留 300ms 让页面把结果送回后台：否则后台的注入上限会先到点，只报「没有返回结果」而看不到缺哪个域
  const waitMs = Math.max(0, deadline - Date.now() - 300);
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(function () { try { if (ctrl) ctrl.abort(); } catch (e) { /* ignore */ } }, waitMs);
  const tasks = list.map(function (t) { return { t: t || {}, res: null }; });
  const run = function (x) { return one(x.t, ctrl && ctrl.signal).then(function (r) { x.res = r; return r; }); };
  await Promise.race([Promise.all(tasks.map(run)), sleepPage(waitMs + 60)]);
  clearTimeout(timer);
  out.transfers = tasks.filter(function (x) { return !!x.res; }).map(function (x) { return x.res; });
  out.pending = tasks.filter(function (x) { return !x.res; }).map(function (x) { return String(x.t.url || ''); });
  out.aborted = out.pending.length > 0;
  out.ok = out.pending.length === 0 && out.transfers.length > 0 && out.transfers.every(function (x) { return !x.err && Number(x.status) < 400; });
  out.pageMs = Date.now() - tPage;
  return out;
}

