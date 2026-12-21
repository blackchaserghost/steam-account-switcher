// content.js — 注入到 store.steampowered.com / steamcommunity.com。
// 职责：SILENT_LOGIN（接收后台下发的静默登录请求，调用 auth.js 的 webLogin）、
//       CONFIRM（在社区域读取/确认交易）。
//
// 2026-09 修订（对应审计第 1/2 批）：
//   1) 注入幂等：同一扩展实例重复注入不会再注册第二个 onMessage 监听（避免重复登录/重复确认）。
//   2) 校验改用「同源」端点：steamcommunity.com 用 /my/profile?xml=1，
//      store.steampowered.com 用 /account/（未登录会被 302 到 /login/）。
//      原先从 store 页跨域请求 community 会被 CORS 拦掉，被误判成「会话失效」。
//   3) 区分「确认未登录」与「无法校验」，错误原因回传给后台，不再一律当失效。
//   4) 确认请求不再盲目重试 3 次（ajaxop 非幂等，首次已成功但响应丢失会重复提交）。
//   5) 同源判断改用 location.hostname，不再用 location.href 正则。

'use strict';

(function () {
  // 同一扩展实例在同一页面里只注册一次监听；扩展重载后 Chrome 会换新的 isolated world，标记自动失效。
  // 用「扩展版本号」当标记：即使 isolated world 被复用，新版本也会重新注册（避免旧标记把新实例挡掉）。
  let injectedMark = '';
  try { injectedMark = chrome.runtime.getManifest().version; } catch (e) { injectedMark = 'unknown'; }
  if (window.__steamSwitcherInjected === injectedMark) return;
  window.__steamSwitcherInjected = injectedMark;

  // ---------- Steam 密码学小工具 ----------
  // 统一用 steam.js 里的唯一实现（steam.js 会在 content.js 之前注入）。
  // 之前这里内联复制了一份 TOTP/确认密钥/deviceID，三份实现只有一份有对拍测试，
  // 改错交易确认用的那份没人能发现——现在合并成一份。
  const SC = (typeof self !== 'undefined' && self.SteamCrypto) ? self.SteamCrypto : null;

  function tr(key, ...args) {
    let m = '';
    try { m = (chrome.i18n && chrome.i18n.getMessage && chrome.i18n.getMessage(key)) || ''; } catch (e) { m = ''; }
    if (!m) return key;
    return m.replace(/\{(\d+)\}/g, (x, i) => (args[i] != null ? String(args[i]) : x));
  }

  const HOST = location.hostname || '';
  const IS_COMMUNITY = /(^|\.)steamcommunity\.com$/i.test(HOST);
  const IS_STORE = /(^|\.)store\.steampowered\.com$/i.test(HOST);

  // 时钟偏移（秒）：后台算好放进消息里；拿不到就按 0 处理
  function nowWithOffset(offsetSec) {
    return Math.floor(Date.now() / 1000) + Number(offsetSec || 0);
  }

  // 确认类型分类：让 UI 能对「交易报价」这类高危确认做区分与警示
  function classifyConfirmation(typeName, headline) {
    const t = String(typeName || '') + ' ' + String(headline || '');
    if (/trade|交易/i.test(t)) return 'trade';
    if (/market|listing|上架/i.test(t)) return 'market';
    if (/login|phone|email|account|登录|手机|邮箱|账户|密码/i.test(t)) return 'account';
    return 'other';
  }

  // ---------- 交易确认 ----------
  async function doConfirm(payload, signal) {
    // 必须在 steamcommunity.com 同源页面上执行，mobileconf 才能带上会话 cookie
    if (!IS_COMMUNITY) {
      return { ok: false, navigating: true, msg: tr('confirmNeedsCommunity') };
    }

    if (!SC) {
      return { ok: false, msg: tr('cryptoNotLoaded') };
    }

    const account = payload.account || {};
    const steamId64 = String(account.steamId64 || account.steamId || account.steamid || '').trim();
    const identity = String(account.identitySecret || '').trim();
    if (!steamId64 || !identity) {
      return { ok: false, msg: tr('missingConfirmCreds') };
    }

    const device = await SC.deviceId(steamId64);
    // 整批只导入一次 HMAC 密钥，每条只做签名。
    const signConfirm = SC.confirmationKeySigner(identity);
    const cancel = !!payload.cancel;
    const op = cancel ? 'cancel' : 'allow';
    const tag = cancel ? 'cancel' : 'allow';
    let targets = null;
    if (!payload.listOnly) {
      // 必须显式传 items：不传视为「拒绝执行」，避免任何消息误触发全量确认
      if (!Array.isArray(payload.items) || !payload.items.length) {
        return { ok: false, msg: tr('confirmNoItems') };
      }
      // 弹窗已经持有列表里的 id 与 nonce：直接沿用，省掉一次 getlist 往返。
      // 只要有任一条缺 nonce，仍按原路重新拉列表核对。
      const hasAllNonces = payload.items.every((i) => i && i.id != null && String(i.id) !== '' && typeof i.key === 'string' && i.key.length > 0);
      if (hasAllNonces) targets = payload.items.map((i) => ({ id: String(i.id), key: i.key }));
    }

    if (!targets) {
      const time = nowWithOffset(payload.clockOffset);
      const listKey = await signConfirm(time, 'list');
      const listUrl = 'https://steamcommunity.com/mobileconf/getlist' +
        '?p=' + encodeURIComponent(device) +
        '&a=' + encodeURIComponent(steamId64) +
        '&k=' + encodeURIComponent(listKey) +
        '&t=' + time +
        '&m=react&tag=list';

      let data;
      try {
        const res = await fetch(listUrl, { credentials: 'include', signal });
        if (!res.ok) return { ok: false, msg: tr('loadListHttpFailed', res.status) };
        data = await res.json();
      } catch (e) {
        return { ok: false, msg: tr('loadListFailedWith', e.message) };
      }

      if (!data || !data.success) {
        const needauth = data && data.needauth;
        return {
          ok: false,
          needAuth: !!needauth,
          msg: needauth ? tr('notLoggedInSwitch') : ((data && (data.message || data.detail)) || tr('loadListFailed'))
        };
      }

      const confs = (data.conf || []).map((c) => ({
        id: c.id,
        key: c.nonce,
        creator: c.creator_id,
        type: c.type,
        typeName: c.type_name || '',
        headline: c.headline || '',
        receiving: (c.summary || [])[1] || '',
        sending: (c.summary || [])[0] || '',
        icon: c.icon || '',
        kind: classifyConfirmation(c.type_name, c.headline)
      }));

      if (payload.listOnly) {
        return { ok: true, listOnly: true, count: confs.length, confirmations: confs };
      }

      const ids = new Set(payload.items.map((i) => String(i.id)));
      targets = confs.filter((c) => ids.has(String(c.id)));
      if (targets.length === 0) {
        return { ok: true, count: 0, accepted: 0, results: [], msg: tr('confirmItemsGone') };
      }
    }

    const results = [];
    let lastTime = 0;
    // 确认 key 由 (identity_secret, time, tag) 派生：同一 t/k 只能用于一次提交，每条必须用自己的 t。
    // Steam 接受时间窗口内的未来时间戳且并发提交互不干扰（2026-12-21 真机：超前 300 秒被接受、600 秒被拒，边界取 240 秒留余量），
    // 因此按秒递增为每条分配独立 t 后分波并发提交，不再逐条等整秒；单条使用当前秒。
    const CONFIRM_AHEAD_MAX = 240;
    const CONFIRM_CONCURRENCY = 16;

    // 单条确认请求的超时（毫秒）。请求挂死时中止并记失败，不拖住整批。
    const CONFIRM_REQUEST_TIMEOUT_MS = 15000;

    async function postConfirm(c, actTime) {
      const certKey = await signConfirm(actTime, tag);
      const form = new URLSearchParams({
        op, cid: c.id, ck: c.key, p: device, a: steamId64, k: certKey, t: String(actTime), m: 'react', tag
      });
      // ajaxop 不是幂等的：只在「请求根本没发出去/网络异常」时重试一次，
      // 拿到 HTTP 响应（哪怕 success=false）就不再重发，避免重复提交。
      // 超时说明请求可能已被 Steam 处理，同样不重试。
      let done = null;
      for (let attempt = 0; attempt < 2 && !done; attempt++) {
        const ctrl = new AbortController();
        let timedOut = false;
        const onAbort = () => { try { ctrl.abort(); } catch (e) { /* ignore */ } };
        if (signal) {
          if (signal.aborted) ctrl.abort();
          else if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
        }
        const timer = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch (e) { /* ignore */ } }, CONFIRM_REQUEST_TIMEOUT_MS);
        try {
          const r = await fetch('https://steamcommunity.com/mobileconf/ajaxop', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: form.toString(),
            signal: ctrl.signal
          });
          let j = null;
          try { j = await r.json(); } catch (e) { j = null; }
          const why = (j && (j.message || j.detail)) || '';
          done = {
            id: c.id,
            ok: !!(j && j.success),
            message: why || (r.ok ? tr('steamRejectedItem', r.status) : 'HTTP ' + r.status)
          };
        } catch (e) {
          if (signal && signal.aborted) return { id: c.id, ok: false, cancelled: true, msg: tr('cancelled') };
          if (timedOut) return { id: c.id, ok: false, timeout: true, message: tr('confirmTimeout') };
          if (attempt === 1) done = { id: c.id, ok: false, message: tr('networkError', e.message) };
          else await new Promise((res) => setTimeout(res, 800));
        } finally {
          clearTimeout(timer);
          if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
        }
      }
      return done || { id: c.id, ok: false, message: tr('unknownError') };
    }

    let idx = 0;
    while (idx < targets.length) {
      let now = nowWithOffset(payload.clockOffset);
      let next = Math.max(now, lastTime + 1);
      while (next > now + CONFIRM_AHEAD_MAX) {
        if (signal && signal.aborted) return { ok: false, cancelled: true, msg: tr('cancelled') };
        await new Promise((res) => setTimeout(res, Math.max(50, (next - CONFIRM_AHEAD_MAX - now) * 1000 + 20)));
        now = nowWithOffset(payload.clockOffset);
        next = Math.max(now, lastTime + 1);
      }
      const room = Math.max(1, now + CONFIRM_AHEAD_MAX - next + 1);
      const n = Math.min(targets.length - idx, room);
      const wave = targets.slice(idx, idx + n);
      const waveRes = new Array(wave.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < wave.length) {
          const j = cursor++;
          waveRes[j] = await postConfirm(wave[j], next + j);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONFIRM_CONCURRENCY, wave.length) }, () => worker()));
      for (const rr of waveRes) {
        if (rr && rr.cancelled) return { ok: false, cancelled: true, msg: tr('cancelled') };
      }
      for (const rr of waveRes) results.push(rr);
      lastTime = next + n - 1;
      idx += n;
    }

    // 并发提交失败的条目回退到逐秒模式各重试一次：等真实时间越过已用过的最大 t 后再发
    for (let i = 0; i < results.length; i++) {
      if (results[i].ok || results[i].timeout) continue;
      let actTime = nowWithOffset(payload.clockOffset);
      for (let w = 0; w < 70 && actTime <= lastTime; w++) {
        if (signal && signal.aborted) return { ok: false, cancelled: true, msg: tr('cancelled') };
        await new Promise((res) => setTimeout(res, Math.max(50, (lastTime + 1 - actTime) * 1000 + 20)));
        actTime = nowWithOffset(payload.clockOffset);
      }
      if (actTime <= lastTime) actTime = lastTime + 1;
      lastTime = actTime;
      results[i] = await postConfirm(targets[i], actTime);
      if (results[i] && results[i].cancelled) return { ok: false, cancelled: true, msg: tr('cancelled') };
    }

    const okCount = results.filter((r) => r.ok).length;
    return { ok: okCount === targets.length, count: targets.length, accepted: okCount, results };
  }

  // ---------- 消息处理 ----------
  // 同一 reqId 只处理一次：即使监听器被重复注册，也不会重复登录/重复确认
  const seenReq = new Map(); // reqId -> 结果（只记有副作用的请求，保留最近 50 条）
  function rememberResult(reqId, result) {
    if (!reqId) return;
    seenReq.set(reqId, result);
    if (seenReq.size > 50) seenReq.delete(seenReq.keys().next().value);
  }
  // PING 是无副作用的状态查询，不缓存，避免把真正在途的登录/确认结果挤出缓存
  // 只剩这两个还会被后台发过来（登录已全部在后台 SW 内执行，页面侧分支已删）
  const CACHEABLE = { CONFIRM: 1 };
  // 这些请求可能在途很久（交易确认）；后台超时放弃时会发 CANCEL_LOGIN 让这里 abort
  const ABORTABLE = { CONFIRM: 1 };
  const inflight = new Map(); // reqId -> AbortController

  function handle(msg, signal) {
    if (msg.type === 'CANCEL_LOGIN') {
      const target = String(msg.targetReqId || '');
      const c = inflight.get(target);
      if (!c) return Promise.resolve({ ok: true, cancelled: false });
      try { c.abort(); } catch (e) { /* ignore */ }
      inflight.delete(target);
      return Promise.resolve({ ok: true, cancelled: true });
    }
    // 登录相关分支（SILENT_LOGIN / REFRESH_TOKEN / SUBMIT_CODE）自 1.0.3 起全部搬到后台 SW，
    // 页面侧已无调用方 —— 删掉，免得看起来像"后台超时能靠 CANCEL_LOGIN 中断页面里的登录"。
    if (msg.type === 'CONFIRM') return doConfirm(msg, signal);
    // PING 同时承担「能力探测」：auth.js 不再随每个 Steam 页面常驻注入（1.0.2），
    // 后台必须先问清楚页面里到底有没有登录组件，再决定要不要补注入。
    if (msg.type === 'PING') return Promise.resolve({
      ok: true, page: location.href, injected: true,
      hasAuth: !!(self.SteamAuth && self.SteamAuth.webLogin),
      hasCrypto: !!(SC && SC.deviceId && SC.confirmationKey && SC.confirmationKeySigner)
    });
    return null; // 不认识的类型不响应
  }

  // 退出登录守卫已移到 logout-guard.js：manifest 里以 document_start 注入、注册在 window 捕获阶段，
  // 抢在 Steam 自己的点击处理之前。留在这里只能在 document_idle 之后拦，实际拦不到。

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string') return false;
    // 只接受来自本扩展的消息
    // 显式拒绝：没有 sender.id 也不认（旧写法 sender.id && … 在缺 id 时是**放行**）。
    // 这里会消费带明文密码的 SILENT_LOGIN，宽进不可接受。
    try { if (!sender || sender.id !== chrome.runtime.id) return false; } catch (e) { return false; }

    const reqId = msg.reqId || '';
    if (reqId && seenReq.has(reqId)) {
      sendResponse(seenReq.get(reqId));
      return false;
    }
    let ctrl = null;
    if (ABORTABLE[msg.type] && reqId) {
      ctrl = new AbortController();
      inflight.set(reqId, ctrl);
    }
    let p;
    try { p = handle(msg, ctrl && ctrl.signal); } catch (e) { p = Promise.resolve({ ok: false, msg: e.message }); }
    if (!p) { if (ctrl) inflight.delete(reqId); return false; }
    const cacheIt = !!CACHEABLE[msg.type];
    const finish = (result) => {
      if (ctrl) inflight.delete(reqId);
      if (cacheIt) rememberResult(reqId, result);
      sendResponse(result);
    };
    p.then(finish).catch((e) => finish({ ok: false, msg: e.message }));
    return true; // async response
  });
})();