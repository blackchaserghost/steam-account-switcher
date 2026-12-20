// auth.js — 纯扩展静默登录（Steam IAuthenticationService WebAuth）
// 复用 steam-session 的消息字段定义，用 WebCrypto/BigInt 实现 protobuf + RSA PKCS#1v1.5。
// 在 service worker 里以 importScripts 加载，暴露 self.SteamAuth。
//
// 平台：EAuthTokenPlatformType.WebBrowser（platform_type=2 / website_id='Community'），
// 与官方参考实现 steam-session 的 WebBrowser 参数一致：
//   - 设备名用浏览器 UA，不发 os_type / gaming_device_type；
//   - 仍然发送固定的 machine_id（同一账户恒定），让 Steam 认作同一台机器；
//   - 拿到 refresh_token 后调用 login.steampowered.com/jwt/finalizelogin 并依次 POST transfer_info，
//     由浏览器自己把 steamLoginSecure / sessionid / steamRefresh_steam 写进 cookie jar
//     （页面上下文读不到 Set-Cookie，但浏览器会落盘，后台再用 chrome.cookies 回读缓存）。
//
// 其它要点：
//   1) Steam 不保证轮询返回 access_token，网页端本来也不需要它（用 refresh_token 换 cookie）。
//   2) Steam Guard 按 allowed_confirmations 正确分派（None/MachineToken 直接轮询、DeviceCode 用 TOTP、
//      EmailCode 明确报错、DeviceConfirmation 轮询等手机确认）。
//   3) 尊重服务端返回的轮询 interval；用响应的 HTTP Date 头校正时钟（±5 分钟之外一律忽略）。
//   4) apiCall 校验 HTTP 状态与正文形态，不把 HTML 错误页当 protobuf 解码。

(function (g) {
  'use strict';

  function tr(key, ...args) {
    let msg = '';
    try { msg = (typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getMessage && chrome.i18n.getMessage(key)) || ''; }
    catch (e) { msg = ''; }
    if (!msg) return key;
    return msg.replace(/\{(\d+)\}/g, (m, i) => (args[i] != null ? String(args[i]) : m));
  }

  // ---------- bytes/base64/utf8 ----------
  function b64ToBytes(b64) {
    const bin = atob(String(b64).replace(/-/g, '+').replace(/_/g, '/'));
    const b = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
    return b;
  }
  function bytesToB64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function u8(s) { return new TextEncoder().encode(s); }
  function s8(b) { return new TextDecoder().decode(b); }
  function concat(a, b) { const r = new Uint8Array(a.length + b.length); r.set(a, 0); r.set(b, a.length); return r; }

  // ---------- protobuf ----------
  function varint(n) {
    let x = BigInt(n); const out = [];
    while (x > 0x7fn) { out.push(Number(x & 0x7fn) | 0x80); x >>= 7n; }
    out.push(Number(x));
    return new Uint8Array(out);
  }
  function readVarint(bytes, pos) {
    let shift = 0n, result = 0n;
    while (pos < bytes.length) {
      const b = bytes[pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
      // 畸形/超长 varint：就此打住。否则 shift 会一直涨，BigInt 无谓膨胀，
      // 而且截断的输入会被静默当成一个"合法"的巨大值。
      if (shift > 63n) break;
    }
    return { value: result, pos };
  }
  function tagField(field, wire) { return varint((BigInt(field) << 3n) | BigInt(wire)); }
  function lenDelim(b) { return concat(varint(b.length), b); }
  function strField(field, s) { return concat(tagField(field, 2), lenDelim(u8(s))); }
  function bytesField(field, b) { return concat(tagField(field, 2), lenDelim(b)); }
  function varintField(field, v) { return concat(tagField(field, 0), varint(v)); }
  function msgField(field, bytes) { return bytesField(field, bytes); }
  function fixed64Field(field, v) {
    const b = new Uint8Array(8);
    let x = BigInt(v);
    for (let i = 0; i < 8; i++) { b[i] = Number(x & 0xffn); x >>= 8n; }
    return concat(tagField(field, 1), b);
  }
  function zero() { return new Uint8Array(0); }

  // ---------- RSA PKCS#1 v1.5 ----------
  function modPow(base, exp, mod) {
    let result = 1n;
    base %= mod;
    while (exp > 0n) {
      if (exp & 1n) result = (result * base) % mod;
      base = (base * base) % mod;
      exp >>= 1n;
    }
    return result;
  }
  // 一次性取够随机字节，逐字节调用 getRandomValues 在大端数字上非常慢
  function nonzeroPad(len) {
    const out = new Uint8Array(len);
    let filled = 0;
    while (filled < len) {
      const buf = new Uint8Array(len - filled);
      crypto.getRandomValues(buf);
      for (const b of buf) { if (b !== 0) out[filled++] = b; }
    }
    return out;
  }
  function rsaEncrypt(password, modHex, expHex) {
    const n = BigInt('0x' + modHex);
    const e = BigInt('0x' + expHex);
    const keyLen = modHex.length / 2;
    const data = u8(password);
    if (data.length > keyLen - 11) throw new Error(tr('passwordTooLong'));
    const psLen = keyLen - data.length - 3;
    const em = new Uint8Array(keyLen);
    em[0] = 0; em[1] = 2;
    em.set(nonzeroPad(psLen), 2);
    em[2 + psLen] = 0;
    em.set(data, 2 + psLen + 1);
    let m = 0n;
    for (const b of em) m = (m << 8n) | BigInt(b);
    let c = modPow(m, e, n);
    const out = new Uint8Array(keyLen);
    for (let i = keyLen - 1; i >= 0; i--) { out[i] = Number(c & 0xffn); c >>= 8n; }
    return bytesToB64(out);
  }

  // ---------- 请求编码 ----------
  function encodeRsaReq(accountName) {
    let b = zero();
    if (accountName) b = concat(b, strField(1, accountName));
    return b;
  }
  function encodeDeviceDetails(d) {
    let b = zero();
    if (d.device_friendly_name) b = concat(b, strField(1, d.device_friendly_name));
    if (d.platform_type != null) b = concat(b, varintField(2, d.platform_type));
    if (d.os_type != null) b = concat(b, varintField(3, BigInt.asUintN(64, BigInt(d.os_type))));
    if (d.gaming_device_type != null) b = concat(b, varintField(4, d.gaming_device_type));
    if (d.machine_id) b = concat(b, bytesField(6, d.machine_id));
    return b;
  }
  function encodeBeginReq(d) {
    let b = zero();
    if (d.device_friendly_name) b = concat(b, strField(1, d.device_friendly_name));
    if (d.account_name) b = concat(b, strField(2, d.account_name));
    if (d.encrypted_password) b = concat(b, strField(3, d.encrypted_password));
    if (d.encryption_timestamp != null) b = concat(b, varintField(4, d.encryption_timestamp));
    if (d.remember_login != null) b = concat(b, varintField(5, d.remember_login));
    if (d.platform_type != null) b = concat(b, varintField(6, d.platform_type));
    if (d.persistence != null) b = concat(b, varintField(7, d.persistence));
    if (d.website_id) b = concat(b, strField(8, d.website_id));
    if (d.device_details) b = concat(b, msgField(9, encodeDeviceDetails(d.device_details)));
    return b;
  }
  function encodeGuardReq(d) {
    let b = zero();
    if (d.client_id != null) b = concat(b, varintField(1, d.client_id));
    if (d.steamid != null) b = concat(b, fixed64Field(2, d.steamid));
    if (d.code) b = concat(b, strField(3, d.code));
    if (d.code_type != null) b = concat(b, varintField(4, d.code_type));
    return b;
  }
  function encodePollReq(d) {
    let b = zero();
    if (d.client_id != null) b = concat(b, varintField(1, d.client_id));
    if (d.request_id) b = concat(b, bytesField(2, d.request_id));
    return b;
  }

  // ---------- 响应解码（按字段 id 取需要的值）----------
  // 跨 realm 安全的「是不是字节视图」判断：不用 instanceof Uint8Array
  // （在未注入 Uint8Array 的 vm 沙箱里对宿主 Uint8Array 会误判为 false，静默拿到空值）
  function isBytes(v) { return typeof v === 'object' && v !== null && ArrayBuffer.isView(v) && !(v instanceof DataView); }

  function decodeMessage(bytes) {
    const fields = [];
    let pos = 0;
    while (pos < bytes.length) {
      const tv = readVarint(bytes, pos);
      if (tv.pos === pos) break; // 理论上不会发生，防御性写法
      pos = tv.pos;
      const field = Number(tv.value >> 3n);
      const wire = Number(tv.value & 7n);
      let v = null;
      if (wire === 0) { const r = readVarint(bytes, pos); v = r.value; pos = r.pos; }
      else if (wire === 1) { v = bytes.slice(pos, pos + 8); pos += 8; }
      else if (wire === 2) {
        const lr = readVarint(bytes, pos); pos = lr.pos;
        const len = Number(lr.value);
        v = bytes.slice(pos, pos + len); pos += len;
      } else if (wire === 5) { v = bytes.slice(pos, pos + 4); pos += 4; }
      else { v = null; } // wire 3/4/6/7：跳过（tag 已消费，pos 仍在前进）
      if (field > 0 && field < 100000) {
        if (!fields[field]) fields[field] = [];
        fields[field].push({ wire, value: v });
      }
    }
    return fields;
  }
  function get1(fields, field) { return fields[field] && fields[field].length ? fields[field][fields[field].length - 1].value : undefined; }
  function strOf(fields, field) {
    const v = get1(fields, field);
    if (v == null) return '';
    if (isBytes(v)) return s8(v);
    return String(v);
  }
  function bytesOf(fields, field) { const v = get1(fields, field); return isBytes(v) ? v : new Uint8Array(0); }
  function intOf(fields, field) {
    const v = get1(fields, field);
    if (v == null) return 0n;
    if (typeof v === 'bigint') return v;
    // fixed64/fixed32 会解成字节数组，这里显式处理，避免 BigInt(Uint8Array) 抛 SyntaxError
    if (isBytes(v)) {
      let x = 0n;
      for (let i = v.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(v[i]);
      return x;
    }
    try { return BigInt(v); } catch (e) { return 0n; }
  }
  // float（wire type 5，32 位小端）：BeginAuthSessionViaCredentials 的 interval 用它
  function floatOf(fields, field) {
    const v = get1(fields, field);
    if (isBytes(v) && v.length === 4) return new DataView(v.buffer, v.byteOffset, 4).getFloat32(0, true);
    if (typeof v === 'bigint') return Number(v);
    return 0;
  }

  function decodeRsaResp(bytes) {
    const f = decodeMessage(bytes);
    return { publickey_mod: strOf(f, 1), publickey_exp: strOf(f, 2), timestamp: intOf(f, 3) };
  }
  function decodeBeginResp(bytes) {
    const f = decodeMessage(bytes);
    return {
      client_id: intOf(f, 1),
      request_id: bytesOf(f, 2),
      interval: floatOf(f, 3), // 服务端建议的轮询间隔（秒）
      steamid: intOf(f, 5),
      weak_token: strOf(f, 6),
      allowed_confirmations: (f[4] || []).map((x) => {
        const cf = decodeMessage(isBytes(x.value) ? x.value : new Uint8Array(0));
        return { confirmation_type: intOf(cf, 1), associated_message: strOf(cf, 2) };
      })
    };
  }
  function decodePollResp(bytes) {
    const f = decodeMessage(bytes);
    return {
      refresh_token: strOf(f, 3),
      access_token: strOf(f, 4),
      account_name: strOf(f, 6),
      new_guard_data: strOf(f, 7),
      had_remote_interaction: !!intOf(f, 5)
    };
  }

  // ---------- API transport ----------
  // 令牌轮询节奏：前 FAST_POLL_WINDOW_MS 按 FAST_POLL_MS 紧轮询，之后每次最多等 STEADY_POLL_MAX_MS。
  // 服务端给的 interval 通常是 5 秒，而令牌往往 1~2 秒就绪；照 5 秒睡会白等到下一轮才发现。
  const FAST_POLL_MS = 250;
  const FAST_POLL_WINDOW_MS = 3000;
  const STEADY_POLL_MAX_MS = 1000;
  // 限流（eresult 84）时退回服务端间隔，别越限流越猛敲
  function isRateLimited(e) { return /error 84\b|RateLimit|TooManyRequests|too many requests/i.test(String((e && e.message) || e)); }
  const BASE = 'https://api.steampowered.com/IAuthenticationService';
  // 最近一次响应的服务器时间（HTTP Date 头，秒）。用来校正本机时钟给动态码/确认密钥用。
  // 注意：GetPasswordRSAPublicKey 响应里的 timestamp 字段在本机环境下并不是秒级 Unix 时间
  // （实测返回 571512450000），绝不能拿它当偏移量，否则动态码会被算到未来 → eresult 88。
  let lastServerTimeSec = 0;
  function steamError(method, res, detail) {
    return new Error('Steam API ' + method + ' ' + detail);
  }
  function recordServerTime(res) {
    try {
      const d = res.headers.get('date');
      if (!d) return;
      const t = Math.floor(new Date(d).getTime() / 1000);
      if (isFinite(t) && t > 0) lastServerTimeSec = t;
    } catch (e) { /* ignore */ }
  }
  // ---------- 取消支持（AbortSignal）----------
  // 后台给每次「切换/续期/确认」都生成一个 reqId；页面里的请求超时被后台放弃时，
  // 后台会发 CANCEL_LOGIN 让这里 abort 掉在途 fetch，避免内容脚本偷偷继续跑登录。
  function isAbort(e) { return !!e && (e.name === 'AbortError' || /aborted|abort/i.test(e.message || '')); }
  // 取消也带着来由：后台等不到网络时会 abort，并把原因挂在 signal.reason 上。
  // 以前不分青红皂白写成「登录已取消」——用户明明没点取消，真实原因被这句话盖掉。
  function abortedErr(signal) {
    const r = signal && signal.reason;
    // 来由可能是 Error（后台给的中止原因）、字符串，或没有。取文案后一律造成 AbortError：
    // isAbort 认的是类型，不是文案，跨 realm 与中文原因都不该影响判定。
    const text = r ? (typeof r === 'string' ? r : (typeof r.message === 'string' ? r.message : '')) : '';
    const e = new Error(text || '登录已取消');
    e.name = 'AbortError';
    return e;
  }
  function throwIfAborted(signal) { if (signal && signal.aborted) throw abortedErr(signal); }
  function abortableSleep(ms, signal) {
    if (!signal) return new Promise((r) => setTimeout(r, ms));
    if (signal.aborted) return Promise.reject(abortedErr(signal));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
      function onAbort() { clearTimeout(timer); reject(abortedErr(signal)); }
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function apiCall(method, bodyBytes, isGet, signal) {
    throwIfAborted(signal);
    const b64 = bytesToB64(bodyBytes);
    const url = BASE + '/' + method + '/v1/';
    let res;
    try {
      if (isGet) {
        res = await fetch(url + '?input_protobuf_encoded=' + encodeURIComponent(b64), { headers: { 'Accept': '*/*' }, signal });
      } else {
        const form = new FormData();
        form.append('input_protobuf_encoded', b64);
        res = await fetch(url, { method: 'POST', body: form, signal });
      }
    } catch (e) {
      // fetch 只可能被这里传进去的 signal 取消：判定看 signal，不看 message。
      // 网络层失败常见 net::ERR_ABORTED，按文案判会把它报成「登录已取消」。
      if (signal && signal.aborted) throw abortedErr(signal);
      throw steamError(method, null, '请求失败：' + (e && e.message ? e.message : e));
    }
    recordServerTime(res);
    const eresult = res.headers.get('x-eresult');
    const errMsg = res.headers.get('x-error_message') || '';
    if (!res.ok) {
      // 非 2xx：可能带 x-eresult，也可能是加速器/网关拦截页，正文不是 protobuf
      let hint = '';
      try {
        const t = await res.text();
        hint = t.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
      } catch (e) { /* ignore */ }
      throw steamError(method, res, 'HTTP ' + res.status +
        (eresult ? ' (eresult ' + eresult + ')' : '') +
        (errMsg ? ': ' + errMsg : '') +
        (hint ? ' | ' + hint : ''));
    }
    if (eresult && eresult !== '1') {
      throw steamError(method, res, 'error ' + eresult + (errMsg ? ': ' + errMsg : ''));
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    // 2xx 但正文是 HTML（拦截页 / 登录跳转）时不要当 protobuf 解，否则报错完全看不懂
    if (buf.length && buf[0] === 0x3c /* '<' */) {
      throw steamError(method, res, '返回的不是 protobuf 正文（可能是网络/加速器拦截页），请检查网络或 Steam++ 后重试');
    }
    return buf;
  }

  // ---------- TOTP（与 steam-totp 一致，字符表版）----------
  const ALPHABET = '23456789BCDFGHJKMNPQRTVWXY';
  async function totp(sharedSecretB64, timeOffset) {
    const secret = b64ToBytes(sharedSecretB64);
    if (!secret.length) throw new Error(tr('sharedSecretInvalid'));
    const t = Math.floor(Date.now() / 1000) + Number(timeOffset || 0);
    const buf = new Uint8Array(8);
    const view = new DataView(buf.buffer);
    view.setUint32(0, 0);
    view.setUint32(4, Math.floor(t / 30));
    const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, buf));
    const start = mac[19] & 0x0f;
    const full = new DataView(mac.buffer, mac.byteOffset + start, 4).getUint32(0) & 0x7fffffff;
    let code = ''; let n = full;
    for (let i = 0; i < 5; i++) { code += ALPHABET[n % ALPHABET.length]; n = Math.floor(n / ALPHABET.length); }
    return code;
  }

  // 这个动态码属于哪个 30 秒窗口（TOTP 的码一个窗口只能用一次；
  // 短时间重复尝试会让扩展重复提交同一个码 → Steam 回 error 88。
  // 只用于取证：把「时间」这个变量记下来，不涉及码值本身。）
  function totpStepAt(offsetSec) {
    return Math.floor((Math.floor(Date.now() / 1000) + Number(offsetSec || 0)) / 30);
  }
  // TOTP 的码**一个 30 秒窗口只能用一次**：若上次提交用的就是这个窗口，必须换到下一个窗口，
  // 否则是重复提交同一个码 —— Steam 会回 error 88（TwoFactorCodeMismatch）。
  function nextUsableTotpStep(currentStep, lastStep) {
    return (lastStep && Number(lastStep) === Number(currentStep)) ? Number(currentStep) + 1 : Number(currentStep);
  }
  // 想拿到「指定窗口」的码，就把时间偏移设成该窗口中点（避开边界）
  function offsetForStep(step, clockOffset) {
    const now = Math.floor(Date.now() / 1000) + Number(clockOffset || 0);
    return Number(clockOffset || 0) + (Number(step) * 30 + 15 - now);
  }
  // 距离某个窗口开始还有多久（多留 200ms 余量）
  function msUntilStep(step, clockOffset) {
    const nowMs = Date.now() + Number(clockOffset || 0) * 1000;
    return Math.max(0, Number(step) * 30000 + 200 - nowMs);
  }
  // 换窗口的代价要先算清楚：等到下一个 30 秒窗口可能远超切换的硬预算（background 的 10 秒），
  // 硬等下去只会被 AbortController 掐断，真实原因（码被拒）又被「登录已取消」盖掉。
  // deadline 是调用方给的绝对时间戳（0 表示不设预算），defer 表示「等不起，直接转手输」。
  function totpPlan(opts) {
    const o = opts || {};
    const currentStep = o.currentStep != null ? Number(o.currentStep) : totpStepAt(o.clockOffset);
    const step = nextUsableTotpStep(currentStep, o.lastStep);
    const waitMs = msUntilStep(step, o.clockOffset);
    const deadline = Number(o.deadline) || 0;
    const leftMs = deadline ? Math.max(0, deadline - Date.now()) : Infinity;
    // 留 1500ms 给「提交码 + 一次往返」本身
    const defer = waitMs > Math.max(0, leftMs - 1500);
    return { step, waitMs, defer, leftMs };
  }

  // JWT payload 解码：取 exp（秒），读不到返回 null
  function jwtExp(jwt) {
    try {
      const parts = String(jwt || '').split('.');
      if (parts.length < 2) return null;
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const obj = JSON.parse(new TextDecoder().decode(bytes));
      return (obj && typeof obj.exp === 'number') ? obj.exp : null;
    } catch (e) {
      return null;
    }
  }

  // 稳定的设备指纹：同一台设备/同一个浏览器 profile 用同一个 machine_id，
  // 与登录的是哪个账户无关（不同账户共用同一个设备 id），换设备才换 id。
  // 由后台生成并持久化（chrome.storage.local 的 deviceMachineId），这里只做十六进制解码。
  function hexToBytes(hex) {
    const h = String(hex || '').trim();
    if (!/^[0-9a-fA-F]{32}$/.test(h)) return null;
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }
  // 兜底：后台没给 deviceMachineId 时，用确定性哈希（同一账户恒定），保证不会每次变
  async function machineIdFor(username) {
    const data = new TextEncoder().encode('steam-switcher-chrome::' + username);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
    return digest.slice(0, 16);
  }

  function randomSessionId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(12))).map((b) => b.toString(16).padStart(2, '0')).join('');
  }

  // ---------- WebBrowser 收尾：refresh_token → 网页 cookie ----------
  // 官方网页登录就是这么做的：POST finalizelogin 拿 transfer_info，再逐个 POST 到
  // store/community/checkout 的 /login/settoken，由浏览器把 Set-Cookie 写进 cookie jar。
  // 页面上下文读不到 Set-Cookie，但浏览器会落盘，后台再用 chrome.cookies 回读缓存。
  const FINALIZE_REDIR = 'https://steamcommunity.com/login/home/?goto=';

  // 读一个 cookie 的值（内容脚本里可用；SW 里没有 document → 返回 null 表示「读不到」）
  function readDocCookie(name) {
    try {
      if (typeof document === 'undefined' || !document.cookie) return null;
      const m = document.cookie.match(new RegExp('(?:^|;\s*)' + name + '=([^;]*)'));
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return null; }
  }
  // finalizelogin 被 Steam 拒绝时的取证信息。
  // 目的：区分「refresh_token 被吊销/过期」与「sessionid 与请求体不一致」——
  // 这两种都会回 AccessDenied(15)，光看错误码分不出来。
  // **只记存在性与是否一致，绝不记任何凭据值。**
  function finalizeDiag(sessionId, refreshToken, httpStatus, responseData) {
    // 注意：Steam 的 sessionid 是 **HttpOnly**，页面里的 document.cookie 通常读不到它。
    // 所以这里只报「在页面里可不可见 / 与请求体是否一致」，**不能**说成「cookie 不存在」——
    // 之前叫 sessionid=none 就把人引向了错误结论（jar 里其实有）。
    // jar 里的真实存在性由后台用 chrome.cookies 读（那边看得见 HttpOnly），写在同一条日志里。
    const cookieSid = readDocCookie('sessionid');
    const exp = jwtExp(refreshToken);
    let keys = '';
    try { keys = responseData && typeof responseData === 'object' ? Object.keys(responseData).join(',') : ''; } catch (e) { keys = ''; }
    // Steam 自己写的失败原因（如 "Access Denied"）。这是错误描述，不是凭据；去换行 + 截断后记录。
    let steamMsg = '';
    try {
      steamMsg = String((responseData && responseData.message) || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    } catch (e) { steamMsg = ''; }
    return {
      httpStatus: Number(httpStatus || 0),
      sessionidVisibleInPage: cookieSid === null ? 'unknown' : (!cookieSid ? 'no' : (cookieSid === sessionId ? 'same' : 'different')),
      tokenExp: exp || 0,
      tokenExpired: typeof exp === 'number' ? (exp * 1000 < Date.now()) : 'unknown',
      responseKeys: keys,           // 字段名
      message: steamMsg,            // Steam 的失败描述（非凭据）
      redir: FINALIZE_REDIR
    };
  }

  const TRANSFER_HOSTS_FALLBACK = ['store.steampowered.com', 'help.steampowered.com', 'checkout.steampowered.com', 'steamcommunity.com', 'steam.tv', 'login.steampowered.com', 'api.steampowered.com'];
  function hostOfUrl(url) {
    const m = /^https?:\/\/([^/?#]+)/i.exec(String(url || ''));
    return m ? m[1].toLowerCase() : '';
  }
  function transferHostAllowed(url) {
    const host = hostOfUrl(url);
    if (!host) return false;
    let hosts = null;
    try { hosts = (chrome.runtime.getManifest().host_permissions || []).map(hostOfUrl).filter(Boolean); } catch (e) { hosts = null; }
    const list = (hosts && hosts.length) ? hosts : TRANSFER_HOSTS_FALLBACK;
    return list.some((p) => {
      if (p.startsWith('*.')) {
        const apex = p.slice(2);
        const suffix = p.slice(1);
        return host === apex || host.endsWith(suffix);
      }
      return host === p || host.endsWith('.' + p);
    });
  }

  async function finalizeLogin(refreshToken, sessionId, steamid, signal, opts) {
    throwIfAborted(signal);
    let res;
    try {
      const form = new FormData();
      form.append('nonce', refreshToken);
      form.append('sessionid', sessionId);
      form.append('redir', FINALIZE_REDIR);
      res = await fetch('https://login.steampowered.com/jwt/finalizelogin', {
        method: 'POST',
        // 必须 omit：带浏览器凭据会把 jar 里**上一个账户**的 steamLoginSecure/sessionid 一起发出去，
        // Steam 的 nginx 层据此判定「身份与要换的账户不符」→ 回 403 + 空 body。
        // 真机实测（2026-09-13）：include → 403；omit → 200。认证本来只靠 body 里的 nonce，
        // 不依赖浏览器 cookie（jar 干净时两者返回完全一致）。
        // 后果回顾：所有续期都失败 → 每次切换都退回完整登录（4~5 秒）。
        // 曾经这里是 omit，理由是「include 会带上另一个账户的 cookie，被 nginx 判身份不符 → 403」。
      // 但 omit 同时禁掉了「**保存**响应里的 Set-Cookie」：Steam 正是在 finalizelogin 的响应里把 transfer_info
      // 的 nonce 绑到一个会话上。丢掉它，后面 5 个 /login/settoken 就只能回 200 + 一小段 JSON，不签 steamLoginSecure。
      // 完整登录路径在发这一步之前已经清空过 jar（background.js 的 clearAuthCookies），没有旧账户 cookie 可带 → include 不会重演 403。
      // 续期路径不清 jar（jar 里可能是别的账户），仍用 omit。
      credentials: (opts && opts.withCookies) ? 'include' : 'omit',
        body: form,
        signal
      });
    } catch (e) {
      // 取消的来由在 signal.reason 上：这里以前写死「登录已取消」，把「等待上限」抹成了「用户取消」
      if (isAbort(e)) return { ok: false, msg: abortedErr(signal).message };
      return { ok: false, msg: tr('finalizeReqFailed', e && e.message ? e.message : e) };
    }
    if (!res.ok) return { ok: false, msg: 'finalizelogin HTTP ' + res.status, error: null, diag: finalizeDiag(sessionId, refreshToken, res.status) };
    let data;
    try { data = await res.json(); } catch (e) { return { ok: false, msg: tr('finalizeNotJson') }; }
    if (data && data.error) return { ok: false, msg: 'finalizelogin error ' + data.error, error: Number(data.error), diag: finalizeDiag(sessionId, refreshToken, res.status, data) };
    const transfers = (data && data.transfer_info) || [];
    if (!transfers.length) return { ok: false, msg: tr('finalizeNoTransfers') };
    const sid = String((data && data.steamID) || steamid || '');
    throwIfAborted(signal);
    // 曾在这里把本次 sessionid 写进各域 cookie，想让 settoken 认得出是同一次会话 —— 真机反证：种下去之后
    // transfer 依旧 5/5 HTTP 200、五个域一条 steamLoginSecure 都没有。原因是 sessionId 由 randomSessionId()
    // 本地生成（见下方调用点），Steam 侧从没有这条会话，写进 jar 也只是个查不到的值；而且它会覆盖掉
    // finalizelogin 响应里刚由 Steam 写下的同名 cookie。所以这里不往 jar 里写任何东西。
    // 每个域先以自己的身份「存在」一次。真实浏览器登录前一定访问过这些域，jar 里带着该域自己发的
    // sessionid / bm_sv；完整登录会先清空 jar，于是发 transfer 时这些域在服务端看来是「陌生访客」。
    // 先 GET 一次拿到该域自己的会话 cookie，再 POST settoken，形状与浏览器一致。
    const transferOrigins = [];
    for (const t of transfers) {
      try { transferOrigins.push(new URL(String((t && t.url) || '')).origin); } catch (e) { /* 非法 url 交给下面的白名单拒绝 */ }
    }
    await Promise.all([...new Set(transferOrigins)].map(async (origin) => {
      try { await fetch(origin + '/', { credentials: 'include', cache: 'no-store', signal }); } catch (e) { /* 预热失败不阻断，settoken 的结果会说明问题 */ }
    }));
    throwIfAborted(signal);
    // 各域的 settoken 彼此独立、没有先后依赖 → **并发发**。
    // （串行发 4 个域 = 4 次往返，每次切换白多花 1~2 秒；这是切换耗时里最大的一块固定开销。）
    // opt: { attempts, variants } —— 第二轮补刀只需要一次主请求，不必重放变体诊断
    const attemptTransfer = async (t, opt) => {
      const attemptsWanted = (opt && opt.attempts) || 3;
      const withVariants = !(opt && opt.variants === false);
      try {
        // 白名单：finalizelogin 的响应是服务器给的，被篡改/劫持时会把刚签发的
        // steamLoginSecure 明文 POST 到任意地址。这里只放行「扩展自己 host_permissions 内的域」，
        // 拿不到 manifest（测试沙箱等）就退回内置清单 —— 绝不因此变成放行任意域。
        if (!transferHostAllowed(t && t.url)) {
          return { ok: false, err: tr('transferNotAllowed', String((t && t.url) || '(空 url)')) };
        }
        // 真机取证（2026-11-19 03:46）：5 个域全部 HTTP 200 + body {"result":8}（Steam EResult 8 = InvalidParam）。
        // 参照 steam-session 的实现：transfer 带重试（失败间隔 500ms 再试），说明 settoken 会抖。
        // 这里同样最多试 3 次，每次的结果码都记进诊断。
        let r = null;
        let body = '';
        let resultCode = null;
        const attemptLog = [];
        const ATTEMPTS = attemptsWanted;
        for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
          const form = new URLSearchParams();
          form.append('steamID', sid);
          for (const k of Object.keys(t.params || {})) form.append(k, t.params[k]);
          r = await fetch(t.url, { method: 'POST', credentials: 'include', body: form, signal });
          // 注意：HTTP 2xx 不代表 cookie 落了地。settoken 失效时 Steam 会返 200 + HTML 或 302 到登录页，
          // 而 Set-Cookie 属 fetch 禁止读取的响应头，这里无法判定。真正的判据是 background.js 的
          // auditAuthCookies（事后回读 cookie 的身份）。这里只报 HTTP 层结果与 Steam 的判定码。
          try { body = (await r.text()).slice(0, 200000); } catch (e) { body = ''; }
          resultCode = null;
          try {
            const parsed = JSON.parse(body);
            if (parsed && typeof parsed.result !== 'undefined') resultCode = Number(parsed.result);
          } catch (e) { /* 不是 JSON 就留空，另有页面形态判定 */ }
          attemptLog.push({ attempt, status: r.status, result: resultCode, bytes: body.length });
          if (r.ok && (resultCode === null || resultCode === 1)) break;
          if (attempt < ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, 500));
          throwIfAborted(signal);
        }

          if (withVariants && !(r.ok && (resultCode === null || resultCode === 1))) {
            // settoken 拒答时的变体诊断：把「不带 steamID」「multipart 编码」各试一次，
            // 判定 Steam 到底卡在哪个环节。任一变体成功就采纳它的响应。
            const variants = [
              { name: 'noSteamID', build: () => { const f = new URLSearchParams(); for (const k of Object.keys(t.params || {})) f.append(k, t.params[k]); return f; } },
              { name: 'multipart', build: () => { const f = new FormData(); f.append('steamID', sid); for (const k of Object.keys(t.params || {})) f.append(k, t.params[k]); return f; } }
            ];
            for (const v of variants) {
              try {
                const vr = await fetch(t.url, { method: 'POST', credentials: 'include', body: v.build(), signal });
                const vt = (await vr.text()).slice(0, 200000);
                let vj = null;
                try { vj = JSON.parse(vt); } catch (e) { vj = null; }
                const vcode = vj && typeof vj.result !== 'undefined' ? Number(vj.result) : null;
                attemptLog.push({ attempt: 'v:' + v.name, status: vr.status, result: vcode, bytes: vt.length });
                if (vr.ok && vcode === 1) { r = vr; body = vt; resultCode = vcode; break; }
              } catch (e) {
                if (isAbort(e)) throw e;
                attemptLog.push({ attempt: 'v:' + v.name, status: 0, result: null, bytes: 0 });
              }
            }
          }
        const loggedIn = /g_steamID|g_sessionID/.test(body);
        const diag = {
          url: t.url,
          status: r.status,
          redirected: !!r.redirected,
          finalUrl: String(r.url || ''),
          ctype: String((r.headers && r.headers.get('content-type')) || ''),
          paramKeys: Object.keys(t.params || {}).join(','),
          result: resultCode,
          attempts: attemptLog.length,
          attemptLog: attemptLog.map((a) => '#' + a.attempt + ' ' + a.status + '/' + (a.result === null ? '-' : a.result) + '/' + a.bytes + 'B').join(' '),
          bytes: body.length,
          // settoken 的应答体是 JSON（真机 12 字节），带着 Steam 对这次 transfer 的判定；
          // 不含凭据，原样截一小段进诊断，用来分辨「成功但没发 cookie」与「明确的拒绝原因」。
          body: body.replace(/\s+/g, ' ').slice(0, 200),
          loggedIn,
          loginPage: !loggedIn && /login_form|name="password"|steamcommunity\.com\/login|steampowered\.com\/login/i.test(body)
        };
        // HTTP 200 不等于成功：Steam 拒收时正是回 200 + {"result":8}(InvalidParam)。
        // 判定码缺省或 1(OK) 才算这个域签成了，否则记失败并把码写进原因，别再让日志显示「成功 5/5」。
        if (r.ok && (resultCode === null || resultCode === 1)) return { ok: true, err: '', diag };
        if (r.ok) return { ok: false, err: tr('transferRejected', t.url, resultCode, r.status), diag };
        const landed = diag.finalUrl;
        return { ok: false, err: tr('transferHttp', t.url, r.status, landed && landed !== t.url ? tr('transferLandedSuffix', landed) : ''), diag };
      } catch (e) {
        return { ok: false, err: isAbort(e) ? '__abort__' : (t.url + ' ' + (e && e.message ? e.message : e)) };
      }
    };
    // 单域抖动：某个域的 settoken 挂掉时，整轮会被判半失败、进而回滚重走密码登录（30 秒级）。
    // settoken 是幂等 POST，等 800ms 只重试这一个失败域，成本约 0.2~0.4 秒，比整轮作废便宜得多。
    const settled = await Promise.all(transfers.map(async (t) => {
      const first = await attemptTransfer(t);
      if (first.ok || first.err === '__abort__') return first;
      await new Promise((resolve) => setTimeout(resolve, 800));
      try { throwIfAborted(signal); } catch (e) { return first; }
      // 第二轮只补主请求：变体诊断与 3 次重试第一轮已经跑过，重复会把单域拉到十几次请求
      const second = await attemptTransfer(t, { variants: false, attempts: 1 });
      if (second.ok) return second;
      return { ok: false, err: (second.err === '__abort__' ? first.err : second.err) || first.err, diag: second.diag || first.diag };
    }));
    if (settled.some((x) => x.err === '__abort__')) return { ok: false, msg: abortedErr(signal).message };
    const failed = settled.filter((x) => !x.ok).map((x) => x.err);
    const okCount = settled.length - failed.length;
    if (!okCount) return { ok: false, msg: tr('allTransfersFailed', failed.join('; ')) };
    return { ok: true, steamID64: sid, transfers: okCount, failed, transferDiag: settled.map((x) => x.diag).filter(Boolean) };
  }

  // ---------- 主流程：静默登录（WebBrowser 平台）----------
  // 返回 { ok, steamID64, accountName, refreshToken, expiresAt, sessionId, clockOffset }
  // 响应缺必需字段时，宁可立刻报「字段可能已变更」，也不要带着空 client_id 往下跑 ——
  // 后者会以「轮询未获得令牌」这类**指向错误方向**的提示失败（历史上就是这么耗时间的）。
  function validateBeginResp(begin) {
    if (!begin || !begin.client_id) throw new Error(tr('loginResponseNoClientId'));
    if (!begin.request_id || !begin.request_id.length) throw new Error(tr('loginResponseNoRequestId'));
    if (!(Number(begin.interval) > 0)) begin.interval = 5;   // 服务端没给/给了 0 → 5 秒兜底，避免 0ms 忙轮询
    return begin;
  }

  // RSA 公钥缓存：公钥与 encryption_timestamp 必须成对使用，所以整份按账户名缓存。
  // 用来把取公钥（登录链第一个 RTT）提前到与承载页面并行，切换时少等一个往返。
  const RSA_KEY_TTL_MS = 2 * 60 * 1000;
  const rsaKeys = new Map();
  async function rsaKeyFor(username, signal) {
    const name = String(username || '');
    const hit = rsaKeys.get(name);
    if (hit && Date.now() - hit.at < RSA_KEY_TTL_MS) return { key: hit, cached: true };
    const rsa = decodeRsaResp(await apiCall('GetPasswordRSAPublicKey', encodeRsaReq(name), true, signal));
    if (String(rsa.publickey_mod || '').length < 32) throw new Error(tr('rsaKeyIncomplete'));
    const key = { publickey_mod: rsa.publickey_mod, publickey_exp: rsa.publickey_exp, timestamp: rsa.timestamp, at: Date.now() };
    rsaKeys.set(name, key);
    return { key: key, cached: false };
  }
  function forgetRsaKey(username) { rsaKeys.delete(String(username || '')); }
  // Steam 对「公钥 / encryption_timestamp 不可用」的回答是 InvalidParam（eresult 8）；
  // 密码错（5）、限流（84）等都必须是终态，不能靠重试掩盖。
  function keyRejected(e) {
    const m = String((e && e.message) || '');
    return /BeginAuthSessionViaCredentials/.test(m) && /InvalidParam|error 8\b|invalid param/i.test(m);
  }
  function prefetchRsaKey(username) {
    return rsaKeyFor(username, null).then(() => true, () => false);
  }

  // 换窗口重试同样要算预算：睡到下一个 30 秒窗口再被掐断，用户只会看到一句「登录已取消」。
  // 装不进预算就直接把路让给手输。
  function totpRetryDefer(nextStep, clockOffset, deadline) {
    const d = Number(deadline) || 0;
    if (!d) return false;
    const waitMs = msUntilStep(nextStep, clockOffset);
    return waitMs > Math.max(0, d - Date.now() - 1500);
  }

  async function webLogin(opts) {
    const username = opts.username || '';
    const password = opts.password || '';
    const sharedSecret = opts.sharedSecret || '';
    const signal = opts.signal || null;
    const log = (m) => { try { opts.onProgress && opts.onProgress(m); } catch (e) {} };
    const phase = (m) => { try { opts.onPhase && opts.onPhase(m); } catch (e) {} };
    throwIfAborted(signal);

    // 1) RSA 公钥（timestamp 只回填给 Steam，不拿它算时钟偏移）；后台可能已经预取好
    const firstKey = await rsaKeyFor(username, signal);
    phase('公钥');
    // 时钟偏移：用响应的 HTTP Date 头算（±5 分钟之外一律视为不可信，按 0 处理）
    const skew = lastServerTimeSec ? (lastServerTimeSec - Math.floor(Date.now() / 1000)) : 0;
    const clockOffset = Math.abs(skew) <= 300 ? Math.round(skew) : 0;

    // 2) BeginAuthSessionViaCredentials（WebBrowser：platform_type=2 / website_id='Community'）
    // 设备 id 由后台持久化传入（同一浏览器所有账户共用同一个）；没传就退回确定性哈希
    const machineId = hexToBytes(opts.machineId) || await machineIdFor(username);
    const beginReq = (key) => ({
      device_friendly_name: 'Chrome',
      account_name: username,
      encrypted_password: rsaEncrypt(password, key.publickey_mod, key.publickey_exp),
      encryption_timestamp: key.timestamp,
      remember_login: true,
      platform_type: 2, // WebBrowser
      persistence: 1, // Persistent
      website_id: 'Community',
      device_details: { device_friendly_name: 'Chrome', platform_type: 2, machine_id: machineId }
    });
    let beginBytes;
    try {
      beginBytes = await apiCall('BeginAuthSessionViaCredentials', encodeBeginReq(beginReq(firstKey.key)), false, signal);
    } catch (e) {
      if (!firstKey.cached || isAbort(e) || !keyRejected(e)) throw e;
      // 预取的公钥可能已经不合 Steam 的口味（encryption_timestamp 陈旧）：换一份新公钥重试一次，
      // 不能为了省一个往返而把这种失败留给用户。只对「参数被拒」重试 ——
      // 密码错、限流再试一次只会多发一次登录请求。
      forgetRsaKey(username);
      const freshKey = await rsaKeyFor(username, signal);
      beginBytes = await apiCall('BeginAuthSessionViaCredentials', encodeBeginReq(beginReq(freshKey.key)), false, signal);
    }
    const begin = validateBeginResp(decodeBeginResp(beginBytes));
    phase('会话');

    const steamid = begin.steamid;
    const clientId = begin.client_id;
    const requestId = begin.request_id;
    const pollInterval = Math.min(10, Math.max(1, Math.round(begin.interval || 5)));

    // 可中断的登录会话：字段全部是可 JSON 序列化的（BigInt 转字符串、bytes 转 base64），
    // 因为要在 service worker ↔ 内容脚本 ↔ 弹窗之间来回传。
    const session = {
      username,
      clientId: String(clientId),
      requestId: bytesToB64(requestId),
      steamid: String(steamid || ''),
      interval: pollInterval,
      clockOffset,
      startedAt: Date.now(),
      waitRemoteConfirm: false
    };
    // 账户身份在这一步就确定了：失败、需要手输、甚至抛错时，后台仍要能把 steamid64 记下来。
    try { opts.onSession && opts.onSession({ username: username, steamid: String(steamid || '') }); } catch (e) {}

    // 3) 按 allowed_confirmations 分派（官方枚举：None=1 / EmailCode=2 / DeviceCode=3 /
    //    DeviceConfirmation=4 / EmailConfirmation=5 / MachineToken=6）
    const types = (begin.allowed_confirmations || []).map((c) => Number(c.confirmation_type));
    const emailHint = ((begin.allowed_confirmations || []).find((c) => Number(c.confirmation_type) === 2) || {}).associated_message || '';
    // 本次自动提交用的是哪个 30 秒窗口（只在真的提交了码时才有值）——用于取证
    let usedTotpStep = null;
    const isCodeMismatch = (e) => /error 88|TwoFactorCodeMismatch/i.test(e && e.message ? e.message : '');
    if (types.includes(3) && sharedSecret) {
      // 手机令牌码：有令牌就直接本地算 TOTP 提交
      log('提交手机令牌码…');
      // 该账户的令牌已被 Steam 拒过（error 88 = shared_secret 与账户当前令牌不一致）：
      // 再自动提交只会重复同一个错误、多留一条设备授权记录，直接转手输。
      if (opts.skipAutoTotp) {
        log('该账户的令牌码被 Steam 拒绝过，本次不自动提交');
        return {
          ok: false, needCode: true, codeType: 3, session,
          codeRejected: true, autoSkipped: true, clockOffset,
          hint: tr('hintAutoSkipped')
        };
      }
      // 若上次提交用的就是本窗口，等下一个窗口再提交 —— 同一个码提交两次必被 Steam 拒（error 88）
      const currentStep = totpStepAt(clockOffset);
      const plan = totpPlan({ currentStep, lastStep: opts.lastTotpStep, clockOffset, deadline: opts.deadline });
      const step = plan.step;
      // 已经为「换个窗口」等过一次了。若这次仍被拒，多半是令牌本身不对，
      // 不能再等第二个窗口 —— 否则最坏要让你干等约 60 秒才弹手输框。
      const alreadyWaited = step > currentStep;
      // 等窗口要花的钱比本次切换预算还多：不要硬等，等下去只会被掐断成「登录已取消」
      if (plan.defer) {
        const secs = Math.max(1, Math.round(plan.waitMs / 1000));
        log('令牌码要等下一个窗口 ' + secs + ' 秒，超出本次切换预算，转手输');
        return {
          ok: false, needCode: true, codeType: 3, session,
          totpStep: step, clockOffset, deferReason: 'budget',
          hint: tr('hintTotpWaitBudget', secs)
        };
      }
      const submitCodeAt = async (s2) => {
        try {
          await abortableSleep(msUntilStep(s2, clockOffset), signal);
        } catch (e) {
          // 预算把等待掐断时必须说清是「等令牌窗口」被掐断，不能退回「登录已取消」
          if (isAbort(e)) throw new Error(tr('pollTokenBudgetExhausted'));
          throw e;
        }
        await apiCall('UpdateAuthSessionWithSteamGuardCode', encodeGuardReq({
          client_id: clientId, steamid: steamid, code: await totp(sharedSecret, offsetForStep(s2, clockOffset)), code_type: 3
        }), false, signal);
        return s2;
      };
      try {
        usedTotpStep = await submitCodeAt(step);
      } catch (e) {
        if (!isCodeMismatch(e)) throw e;
        if (alreadyWaited) {
          // 提交的已经是「新窗口的新码」，仍被拒 → 别再等，直接转手输（最坏等待因此 ≤30 秒）
          return {
            ok: false, needCode: true, codeType: 3, session,
            codeRejected: true, totpStep: step, clockOffset,
            hint: tr('hintTotpRejectedAfterWait')
          };
        }
        // 被拒（重复提交 / 正好卡在窗口边界）→ 换下一个窗口自动重试一次，再失败才让用户手输
        // 换窗口前先看预算：装不下就直接转手输，不硬等（硬等的下场是被掐断成「登录已取消」）
        if (totpRetryDefer(step + 1, clockOffset, opts.deadline)) {
          log('令牌码被拒，且换窗口超出本次切换预算，转手输');
          return {
            ok: false, needCode: true, codeType: 3, session,
            codeRejected: true, totpStep: step, clockOffset, deferReason: 'budget',
            hint: tr('hintTotpRejectedBudget')
          };
        }
        log('令牌码被拒，换下一个窗口重试…');
        try {
          usedTotpStep = await submitCodeAt(step + 1);
        } catch (e2) {
          if (!isCodeMismatch(e2)) throw e2;
          return {
            ok: false, needCode: true, codeType: 3, session,
            codeRejected: true, totpStep: step + 1, clockOffset,
            hint: tr('hintTotpRejectedAfterWait')
          };
        }
      }
    } else if (types.includes(3)) {
      // 没有令牌 → 交给用户在弹窗里手输手机令牌码
      return {
        ok: false, needCode: true, codeType: 3, session,
        hint: tr('hintMobileCodeManual')
      };
    } else if (types.includes(2)) {
      // 邮箱验证码：扩展读不到邮箱 → 用户手输（Steam 在 Begin 时已发信）
      return {
        ok: false, needCode: true, codeType: 2, session,
        hint: tr('hintEmailCode', emailHint ? ' ' + emailHint + ' ' : '')
      };
    } else if (types.includes(4) || types.includes(5)) {
      // 手机/邮箱确认：请求已经发出，轮询等待用户在 App 里点确认
      session.waitRemoteConfirm = true;
      log('等待你在 Steam 手机 App 上确认登录…');
    }
    phase('令牌');
    // types 为空 / 仅含 None(1) / MachineToken(6)：无需任何验证码，直接轮询

    // 内层默认 45 秒（手机确认 90 秒），但外层 authWithTimeout 最多只有整个切换预算：
    // 不把 deadline 传下来，等手机确认的超时文案永远发不出来，用户只会看到外层超时。
    const deadlineMs = Number(opts.deadline) || 0;
    const pollBudget = deadlineMs ? Math.max(1500, deadlineMs - Date.now() - 1200) : 0;
    const tokens = await pollForTokens(session, pollBudget, signal);
    phase('轮询');
    const done = await finishWithTokens(session, tokens, signal);
    phase('换取');
    if (usedTotpStep != null) done.totpStep = usedTotpStep;
    done.clockOffset = clockOffset;
    done.pollStats = tokens.pollStats || null;   // 后台日志用：轮询次数 / 命中耗时 / 是否被限流
    return done;
  }

  // 轮询直到拿到 refresh_token（前 3 秒紧轮询，之后每次最多 1 秒；手机确认场景给更长的窗口）
  async function pollForTokens(session, budgetMs, signal) {
    const clientId = BigInt(session.clientId);
    const requestId = b64ToBytes(session.requestId);
    const budget = budgetMs || (session.waitRemoteConfirm ? 90000 : 45000);
    const startedAt = Date.now();
    let tokens = null;
    let hadRemote = false;
    let polls = 0;
    let rateLimited = false;
    while (Date.now() - startedAt < budget) {
      throwIfAborted(signal);
      let poll;
      try {
        polls++;
        poll = decodePollResp(await apiCall('PollAuthSessionStatus', encodePollReq({ client_id: clientId, request_id: requestId }), false, signal));
      } catch (e) {
        // 限流只退避一次：再被拒就是真限流，交给调用方报错，别在这里空转到预算耗尽
        if (!rateLimited && isRateLimited(e)) {
          rateLimited = true;
          // 退避睡满服务端间隔（常见 5 秒）会把剩余预算一次睡光：钳到还剩多少时间
          const room = Math.max(300, budget - (Date.now() - startedAt));
          await abortableSleep(Math.min(Math.max(STEADY_POLL_MAX_MS, session.interval * 1000), room), signal);
          continue;
        }
        throw e;
      }
      if (poll.had_remote_interaction) hadRemote = true;
      if (poll.refresh_token) { tokens = poll; break; }
      const elapsed = Date.now() - startedAt;
      // 令牌往往 1~2 秒就绪，按服务端 5 秒间隔睡会白等到下一轮才发现；
      // 前 3 秒按 400ms 紧轮询，之后最多 1 秒一次，被限流后彻底退回服务端间隔。
      const waitMs = rateLimited ? session.interval * 1000
        : (elapsed < FAST_POLL_WINDOW_MS ? FAST_POLL_MS : Math.min(session.interval * 1000, STEADY_POLL_MAX_MS));
      await abortableSleep(waitMs, signal);
      if (Date.now() - startedAt >= budget) break;   // 睡完再确认一次，别多打一次请求
    }
    if (!tokens || !tokens.refresh_token) {
      // 被限流退避过就写进文案：后台按 429 决定登录冷却，事实丢在这里等于冷却永不触发
      const limited = rateLimited ? tr('rateLimit429Note') : '';
      if (session.waitRemoteConfirm) {
        throw new Error((hadRemote
          ? tr('pollRemoteUnfinished')
          : tr('pollRemoteTimeout')) + limited);
      }
      throw new Error(tr('pollNoToken', hadRemote ? tr('pollNoTokenMayConfirm') : '', limited));
    }
    // 只记录、不改行为：日志里能看出「令牌什么时候就绪 / 有没有被限流」
    tokens.pollStats = { polls: polls, hitMs: Date.now() - startedAt, interval: session.interval, rateLimited: rateLimited };
    return tokens;
  }

  // background 在 steamcommunity 页面上下文里换 cookie 的结果 → 与 finalizeLogin 返回形状对齐。
  // 为什么不在这里自己发 finalize+transfer：扩展 fetch 的 Origin 只能是 chrome-extension://，
  // 而 Steam 的 /login/settoken 要求请求来自网页（真机一律回 {\"result\":8} InvalidParam）。
  function finFromPage(out) {
    if (out && out.msg) return { ok: false, msg: out.msg };
    if (!out) return { ok: false, msg: tr('finFromPageNoResult') };
    if (out.finalErr) return { ok: false, msg: tr('finFromPageFinalErr', out.finalErr) };
    const list = out.transfers || [];
    if (!list.length) return { ok: false, msg: tr('finFromPageIncomplete') };
    const codeOf = function (x) {
      try {
        const v = JSON.parse(x.body);
        return (v && typeof v.result !== 'undefined') ? Number(v.result) : null;
      } catch (e) { return null; }
    };
    const signed = function (x) { const c = codeOf(x); return !x.err && Number(x.status) < 400 && (c === null || c === 1); };
    const good = list.filter(signed);
    const failed = list.filter(function (x) { return !signed(x); })
      .map(function (x) { const c = codeOf(x); return x.url + (c === null ? '' : ' result=' + c) + (x.err ? ' ' + x.err : ''); });
    // 预算到点仍挂在页面里的请求（pageMint 的 out.pending）和明确失败的域一样算缺域：
    // 缺一个域的登录态会在那一域留下旧账户，整次换取必须判失败并回滚。
    const pending = (Array.isArray(out.pending) ? out.pending : []).map(String);
    const diag = list.map(function (x) {
      let result = null;
      try { result = JSON.parse(x.body).result; } catch (e) { result = null; }
      return { url: x.url, status: x.status, bytes: (x.body || '').length, ctype: 'json', result: result, err: x.err || '' };
    });
    if (failed.length || pending.length) {
      const hostOfUrl = function (u) { try { return new URL(String(u)).host; } catch (e) { return String(u); } };
      const miss = pending.map(hostOfUrl).concat(failed.map(hostOfUrl)).filter(function (h, i, arr) { return h && arr.indexOf(h) === i; });
      const msg = tr('finMissingDomains', miss.join(', ') || tr('unknownDomain'), failed.length ? tr('failedDomainsSuffix', failed.join('; ')) : '');
      return { ok: false, msg: msg, failed: failed, pending: pending, transferDiag: diag };
    }
    return { ok: true, transfers: good.length, failed: failed, pending: pending, transferDiag: diag };
  }

  // 换取网页 cookie 有两条路：
  //   快路 = 后台 fetch（约 0.3~1 秒，但 Origin 是 chrome-extension://，Steam 可能回 result=8）；
  //   慢路 = Steam 页面上下文（多 1~3 秒建页/注入，Origin/Referer 与浏览器一致，能签出 steamLoginSecure）。
  // 两条同时起跑：快路先回来且五个域都 result=1 就用它，省掉页面那 1~3 秒；
  // 否则等慢路——最坏只等于原来走慢路的耗时，永远不会更慢。
  // 先试后台 fetch：它不需要任何页面。后台拿不到（Steam 按请求来源拒收，settoken 回 result=8）
  // 才动用页面上下文 —— 有已打开的 Steam 页面就复用，没有就开一个商店页，该页保留供下次复用。
  // 五个会写登录 cookie 的域：缺一个就会在那一域留下旧账户，因此全部签成才算换取成功。
  const LOGIN_COOKIE_HOSTS = ['store.steampowered.com', 'help.steampowered.com', 'checkout.steampowered.com', 'steamcommunity.com', 'steam.tv'];
  function fastComplete(diag) {
    if (!Array.isArray(diag)) return false;
    const okHosts = {};
    diag.forEach(function (x) {
      if (!x || Number(x.result) !== 1) return;
      let h = '';
      try { h = new URL(String(x.url || '')).host; } catch (e) { h = ''; }
      if (LOGIN_COOKIE_HOSTS.indexOf(h) >= 0) okHosts[h] = true;
    });
    return LOGIN_COOKIE_HOSTS.every(function (h) { return !!okHosts[h]; });
  }
  async function mintCookies(sessionId, refreshToken, steamid, signal) {
    const miner = (g.SteamAuth && typeof g.SteamAuth.pageMintWebCookies === 'function') ? g.SteamAuth.pageMintWebCookies : null;
    // 后台快路在某些环境里恒定失败（Origin 是 chrome-extension://，Steam 回 result=8）。
    // 失败过就短时间内别再每次白等：由 background 记最近一次失败，这里先问一句。
    const gate = (g.SteamAuth && typeof g.SteamAuth.shouldTryBackendMint === 'function') ? g.SteamAuth.shouldTryBackendMint : null;
    let pageFail = null;
    // 只跑一次页面通道，并把结果记进 background 的「页面可用」记忆
    const runPage = async () => {
      if (!miner) return null;
      const t0 = Date.now();
      let fin = null;
      try {
        fin = finFromPage(await miner(sessionId, refreshToken, steamid));
      } catch (e) {
        fin = { ok: false, msg: String((e && e.message) || e) };
      }
      fin.pageMs = Date.now() - t0;
      return fin;
    };
    // 页面通道优先：后台 fetch 的 Origin 是 chrome-extension://，Steam 回 result=8，
    // 而且要 3~7 秒才失败（2026-11-23 18:15 实测后台 7143ms、页面 799ms）——
    // 先试后台等于每次切换都先付这笔白等。页面通道失败时才回头试后台链路。
    const preferPage = !!miner;
    if (preferPage) {
      const pageFirst = await runPage();
      if (pageFirst && pageFirst.ok) {
        pageFirst.mintPath = '页面上下文';
        pageFirst.mintTiming = { backendMs: 0, pageMs: pageFirst.pageMs || 0 };
        return pageFirst;
      }
      pageFail = pageFirst;   // 页面刚失败过：下面不再重试同一件事，直接看后台链路
    }
    let tryBackend = true;
    if (gate) { try { tryBackend = !!(await gate()); } catch (e) { tryBackend = true; } }
    const tFast0 = Date.now();
    let fast = null;
    if (tryBackend) {
      try { fast = await finalizeLogin(refreshToken, sessionId, steamid, signal, { withCookies: true }); } catch (e) { fast = { ok: false, msg: String((e && e.message) || e) }; }
    }
    const backendMs = tryBackend ? Date.now() - tFast0 : 0;
    const diag = (fast && fast.transferDiag) || [];
    const fastOk = !!(fast && fast.ok && !(fast.failed || []).length && fastComplete(diag));
    const record = (g.SteamAuth && typeof g.SteamAuth.onBackendMintResult === 'function') ? g.SteamAuth.onBackendMintResult : null;
    if (record && tryBackend) { try { await record(!!fastOk, Date.now() - tFast0); } catch (e) { /* 记账失败不影响换取 */ } }
    if (fastOk || !miner) {
      if (fast) { fast.mintPath = '后台'; fast.mintTiming = { backendMs, pageMs: 0 }; }
      return fast || { ok: false, msg: tr('noMintChannel') };
    }
    let slow = pageFail;
    if (!slow) { try { slow = await runPage(); } catch (e) { slow = null; } }

    if (slow) {
      slow.mintTiming = { backendMs, pageMs: slow.pageMs || 0 };
      slow.mintPath = '页面上下文';
      return slow;
    }
    if (fastOk) { fast.mintPath = '后台'; return fast; }
    if (fast && fast.ok) {
      fast.mintTiming = { backendMs, pageMs: 0 };
      return { ok: false, msg: tr('backendIncomplete', diag.filter(function (x) { return Number(x.result) !== 1; }).map(function (x) { return String(x.url || ''); }).join('; ')), failedTransfers: fast.failed || [], transferDiag: diag, mintPath: '后台', mintTiming: fast.mintTiming };
    }
    if (fast) fast.mintPath = '后台';
    return fast;
  }
  // 拿到 refresh_token 后用 finalizelogin 换网页 cookie
  async function finishWithTokens(session, tokens, signal) {
    throwIfAborted(signal);
    const sessionId = randomSessionId();
    const steamid = String(session.steamid || '');
    const fin = await mintCookies(sessionId, tokens.refresh_token, steamid, signal);
    if (!fin.ok) throw new Error(fin.msg);
    return {
      ok: true,
      steamID64: String(session.steamid || ''),
      accountName: tokens.account_name || session.username,
      refreshToken: tokens.refresh_token,
      expiresAt: jwtExp(tokens.refresh_token) || '',
      sessionId,
      clockOffset: session.clockOffset,
      // 同 renewViaRefreshToken：把「哪些域没写成功」带出去，别让半失败静默消失
      transferTotal: (fin.transfers || 0) + ((fin.failed || []).length),
      failedTransfers: fin.failed || [],
      pendingTransfers: fin.pending || [],
      transferOk: fin.transfers || 0,
      mintPath: fin.mintPath || '',
      mintTiming: fin.mintTiming || null,
      transferDiag: fin.transferDiag || []
    };
  }

  // 用户手输验证码后继续同一个登录会话（码错可以重试，不用重新登录）
  async function submitGuardCode(session, code, codeType, signal) {
    if (!session || !session.clientId || !session.requestId) throw new Error(tr('codeSessionInvalid'));
    throwIfAborted(signal);
    const ct = Number(codeType || 3);
    const raw = String(code || '').replace(/[\s-]/g, '');
    // 手机令牌码用的是大写字符表（23456789BCDFGHJKMNPQRTVWXY），统一转大写；
    // 邮箱验证码保持原样（大小写敏感，别替用户改）
    const clean = ct === 3 ? raw.toUpperCase() : raw;
    if (!clean) throw new Error(tr('enterCode'));
    await apiCall('UpdateAuthSessionWithSteamGuardCode', encodeGuardReq({
      client_id: BigInt(session.clientId), steamid: BigInt(session.steamid), code: clean, code_type: ct
    }), false, signal);
    // 外层 authWithTimeout 是 15 秒：内层等 45 秒只会让外层先掐断，报错理由还变成「超时」
    const tokens = await pollForTokens(session, 12000, signal);
    return await finishWithTokens(session, tokens, signal);
  }

  // ---------- 手机端登录与 ITwoFactorService（通过 Steam 登录添加/迁移令牌） ----------
  // 令牌管理接口要求 MobileApp 平台（platform_type=3 / website_id='Mobile'）签出的 access_token；
  // 网页端 WebBrowser 登录拿到的 refresh_token 只用于换 cookie，不能用于这里。
  const TWO_FACTOR_BASE = 'https://api.steampowered.com/ITwoFactorService';
  const MOBILE_DEVICE_NAME = 'Steam Account Switcher';

  function serverNowSec(clockOffset) {
    return Math.floor(Date.now() / 1000) + Number(clockOffset || 0);
  }

  async function tfCall(method, bodyBytes, accessToken, signal) {
    throwIfAborted(signal);
    const b64 = bytesToB64(bodyBytes);
    let url = TWO_FACTOR_BASE + '/' + method + '/v1/';
    if (accessToken) url += '?access_token=' + encodeURIComponent(accessToken);
    let res;
    try {
      const form = new FormData();
      form.append('input_protobuf_encoded', b64);
      res = await fetch(url, { method: 'POST', body: form, headers: { 'Accept': 'application/json, text/plain, */*' }, signal });
    } catch (e) {
      if (signal && signal.aborted) throw abortedErr(signal);
      throw steamError(method, null, '请求失败：' + (e && e.message ? e.message : e));
    }
    recordServerTime(res);
    const eresult = res.headers.get('x-eresult');
    const errMsg = res.headers.get('x-error_message') || '';
    if (eresult && eresult !== '1') {
      const err = steamError(method, res, 'error ' + eresult + (errMsg ? ': ' + errMsg : ''));
      err.eresult = Number(eresult);
      throw err;
    }
    if (!res.ok) {
      let hint = '';
      try {
        const t = await res.text();
        hint = t.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
      } catch (e) { /* ignore */ }
      const err = steamError(method, res, 'HTTP ' + res.status + (errMsg ? ': ' + errMsg : '') + (hint ? ' | ' + hint : ''));
      err.httpStatus = res.status;
      throw err;
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length && buf[0] === 0x3c) {
      throw steamError(method, res, '返回的不是 protobuf 正文');
    }
    return buf;
  }

  function encodeAddAuthReq(d) {
    let b = zero();
    if (d.steamid != null) b = concat(b, fixed64Field(1, d.steamid));
    if (d.authenticator_time != null) b = concat(b, varintField(2, d.authenticator_time));
    if (d.authenticator_type != null) b = concat(b, varintField(4, d.authenticator_type));
    if (d.device_identifier) b = concat(b, strField(5, d.device_identifier));
    if (d.sms_phone_id) b = concat(b, strField(6, d.sms_phone_id));
    if (d.version != null) b = concat(b, varintField(8, d.version));
    return b;
  }
  function encodeFinalizeAuthReq(d) {
    let b = zero();
    if (d.steamid != null) b = concat(b, fixed64Field(1, d.steamid));
    if (d.authenticator_code) b = concat(b, strField(2, d.authenticator_code));
    if (d.authenticator_time != null) b = concat(b, varintField(3, d.authenticator_time));
    if (d.activation_code) b = concat(b, strField(4, d.activation_code));
    if (d.validate_sms_code != null) b = concat(b, varintField(6, d.validate_sms_code ? 1 : 0));
    return b;
  }
  function encodeRemoveContinueReq(d) {
    let b = zero();
    if (d.sms_code) b = concat(b, strField(1, d.sms_code));
    if (d.generate_new_token != null) b = concat(b, varintField(2, d.generate_new_token ? 1 : 0));
    if (d.version != null) b = concat(b, varintField(3, d.version));
    return b;
  }
  function decodeAddAuthResp(bytes) {
    const f = decodeMessage(bytes);
    return {
      sharedSecret: bytesToB64(bytesOf(f, 1)),
      serialNumber: String(intOf(f, 2) || 0n),
      revocationCode: strOf(f, 3),
      uri: strOf(f, 4),
      serverTime: Number(intOf(f, 5) || 0n),
      accountName: strOf(f, 6),
      tokenGid: strOf(f, 7),
      identitySecret: bytesToB64(bytesOf(f, 8)),
      secret1: bytesToB64(bytesOf(f, 9)),
      status: Number(intOf(f, 10) || 0n),
      phoneNumberHint: strOf(f, 11),
      confirmType: Number(intOf(f, 12) || 0n)
    };
  }

  // MobileApp 平台登录：只取 access_token 用于 ITwoFactorService，不换网页 cookie、不改当前浏览器登录态。
  async function mobileLogin(opts) {
    const username = opts.username || '';
    const password = opts.password || '';
    const sharedSecret = opts.sharedSecret || '';
    const signal = opts.signal || null;
    const log = (m) => { try { opts.onProgress && opts.onProgress(m); } catch (e) {} };
    throwIfAborted(signal);
    const firstKey = await rsaKeyFor(username, signal);
    const skew = lastServerTimeSec ? (lastServerTimeSec - Math.floor(Date.now() / 1000)) : 0;
    const clockOffset = Math.abs(skew) <= 300 ? Math.round(skew) : 0;
    const beginReq = (key) => ({
      device_friendly_name: MOBILE_DEVICE_NAME,
      account_name: username,
      encrypted_password: rsaEncrypt(password, key.publickey_mod, key.publickey_exp),
      encryption_timestamp: key.timestamp,
      remember_login: false,
      platform_type: 3, // MobileApp
      persistence: 1,
      website_id: 'Mobile',
      device_details: { device_friendly_name: MOBILE_DEVICE_NAME, platform_type: 3, os_type: -500, gaming_device_type: 528 }
    });
    let beginBytes;
    try {
      beginBytes = await apiCall('BeginAuthSessionViaCredentials', encodeBeginReq(beginReq(firstKey.key)), false, signal);
    } catch (e) {
      if (!firstKey.cached || isAbort(e) || !keyRejected(e)) throw e;
      forgetRsaKey(username);
      const freshKey = await rsaKeyFor(username, signal);
      beginBytes = await apiCall('BeginAuthSessionViaCredentials', encodeBeginReq(beginReq(freshKey.key)), false, signal);
    }
    const begin = validateBeginResp(decodeBeginResp(beginBytes));
    const steamid = begin.steamid;
    const clientId = begin.client_id;
    const session = {
      username,
      clientId: String(clientId),
      requestId: bytesToB64(begin.request_id),
      steamid: String(steamid || ''),
      interval: Math.min(10, Math.max(1, Math.round(begin.interval || 5))),
      clockOffset,
      startedAt: Date.now(),
      waitRemoteConfirm: false
    };
    try { opts.onSession && opts.onSession({ username: username, steamid: String(steamid || '') }); } catch (e) {}
    const types = (begin.allowed_confirmations || []).map((c) => Number(c.confirmation_type));
    const emailHint = ((begin.allowed_confirmations || []).find((c) => Number(c.confirmation_type) === 2) || {}).associated_message || '';
    if (types.includes(3) && sharedSecret) {
      try {
        log('提交令牌码…');
        const code = await totp(sharedSecret, clockOffset);
        await apiCall('UpdateAuthSessionWithSteamGuardCode', encodeGuardReq({ client_id: clientId, steamid: steamid, code, code_type: 3 }), false, signal);
      } catch (e) {
        if (isAbort(e)) throw e;
        return { ok: false, needCode: true, codeType: 3, session, hint: tr('hintMobileCodeManual') };
      }
    } else if (types.includes(3)) {
      return { ok: false, needCode: true, codeType: 3, session, hint: tr('hintMobileCodeManual') };
    } else if (types.includes(2)) {
      return { ok: false, needCode: true, codeType: 2, session, hint: tr('hintEmailCode', emailHint ? ' ' + emailHint + ' ' : '') };
    } else if (types.includes(4) || types.includes(5)) {
      session.waitRemoteConfirm = true;
      log('等待手机确认…');
    }
    const tokens = await pollForTokens(session, opts.pollBudgetMs || 0, signal);
    return tokenLoginResult(session, tokens);
  }

  function tokenLoginResult(session, tokens) {
    const accessToken = String((tokens && tokens.access_token) || '');
    if (!accessToken) throw new Error(tr('linkNoAccessToken'));
    return {
      ok: true, accessToken,
      refreshToken: String((tokens && tokens.refresh_token) || ''),
      steamid: String(session.steamid || ''),
      accountName: (tokens && tokens.account_name) || session.username,
      clockOffset: session.clockOffset
    };
  }

  async function submitMobileCode(session, code, codeType, signal) {
    if (!session || !session.clientId || !session.requestId) throw new Error(tr('codeSessionInvalid'));
    throwIfAborted(signal);
    const ct = Number(codeType || 3);
    const raw = String(code || '').replace(/[\s-]/g, '');
    const clean = ct === 3 ? raw.toUpperCase() : raw;
    if (!clean) throw new Error(tr('enterCode'));
    try {
      await apiCall('UpdateAuthSessionWithSteamGuardCode', encodeGuardReq({
        client_id: BigInt(session.clientId), steamid: BigInt(session.steamid), code: clean, code_type: ct
      }), false, signal);
    } catch (e) {
      // 29 = DuplicateRequest：同一个码已被接受过，继续轮询即可
      if (!/error 29\b/.test(String((e && e.message) || ''))) throw e;
    }
    const tokens = await pollForTokens(session, 20000, signal);
    return tokenLoginResult(session, tokens);
  }

  async function addAuthenticator(steamid, accessToken, deviceId, clockOffset, signal) {
    const body = encodeAddAuthReq({
      steamid: String(steamid), authenticator_time: serverNowSec(clockOffset),
      authenticator_type: 1, device_identifier: deviceId, sms_phone_id: '1', version: 2
    });
    const resp = decodeAddAuthResp(await tfCall('AddAuthenticator', body, accessToken, signal));
    resp.steamid = String(steamid);
    return resp;
  }

  function windowWaitSeconds(lastSubmitTime, now) {
    if (Math.floor(now / 30) > Math.floor(lastSubmitTime / 30)) return 0;
    const windowEnd = (Math.floor(lastSubmitTime / 30) + 1) * 30;
    const wait = windowEnd - now + 1;
    return wait > 0 ? wait : 1;
  }

  // 激活：Steam 要求连续几个不同 30 秒窗口的令牌码；88 / want_more 表示换下一个窗口重试。
  async function finalizeAddAuthenticator(steamid, accessToken, sharedSecret, activationCode, validateSmsCode, clockOffset, opts, signal) {
    const maxTries = Math.max(1, Math.min(10, Number((opts && opts.maxTries) || 5)));
    let lastSubmit = 0;
    for (let attempt = 0; attempt < maxTries; attempt++) {
      if (lastSubmit) {
        const wait = windowWaitSeconds(lastSubmit, serverNowSec(clockOffset));
        if (wait > 0) await abortableSleep(wait * 1000, signal);
      }
      throwIfAborted(signal);
      const time = serverNowSec(clockOffset);
      lastSubmit = time;
      const code = await totp(sharedSecret, clockOffset);
      const body = encodeFinalizeAuthReq({
        steamid: String(steamid), authenticator_code: code, authenticator_time: time,
        activation_code: String(activationCode || ''), validate_sms_code: !!validateSmsCode
      });
      let bytes;
      try {
        bytes = await tfCall('FinalizeAddAuthenticator', body, accessToken, signal);
      } catch (e) {
        if (e && e.eresult === 89) return { ok: false, status: 89, reason: 'bad_code', tries: attempt + 1 };
        throw e;
      }
      const f = decodeMessage(bytes);
      const successField = get1(f, 1);
      const success = successField === undefined ? null : !!intOf(f, 1);
      const wantMore = !!intOf(f, 2);
      const status = Number(intOf(f, 4) || 0n);
      if (status === 89) return { ok: false, status, reason: 'bad_code', tries: attempt + 1 };
      const explicitFailure = success === false || wantMore || status === 88;
      if (!explicitFailure) return { ok: true, status, wantMore, tries: attempt + 1 };
      if (attempt + 1 >= maxTries) return { ok: false, status, wantMore, reason: 'exhausted', tries: attempt + 1 };
    }
    return { ok: false, reason: 'exhausted', tries: maxTries };
  }

  // 迁移已有令牌：先发挑战（Steam 把验证码发到邮箱），再带验证码换回已激活的新令牌。
  async function removeAuthenticatorStart(accessToken, signal) {
    const bytes = await tfCall('RemoveAuthenticatorViaChallengeStart', zero(), accessToken, signal);
    const f = decodeMessage(bytes);
    const v = get1(f, 1);
    return { ok: v === undefined ? true : !!intOf(f, 1) };
  }

  async function removeAuthenticatorContinue(accessToken, code, signal) {
    const body = encodeRemoveContinueReq({ sms_code: String(code || '').trim(), generate_new_token: true, version: 2 });
    const bytes = await tfCall('RemoveAuthenticatorViaChallengeContinue', body, accessToken, signal);
    const f = decodeMessage(bytes);
    const replacement = bytesOf(f, 2);
    if (!replacement.length) {
      const v = get1(f, 1);
      const explicitFail = v !== undefined && !intOf(f, 1);
      return { ok: false, reason: explicitFail ? 'bad_code' : 'no_token' };
    }
    const resp = decodeAddAuthResp(replacement);
    if (!resp.sharedSecret) return { ok: false, reason: 'no_secret' };
    resp.status = 1;
    return { ok: true, response: resp };
  }

  // 只用 refresh_token 重新换一套网页 cookie（不重发密码、不新增设备）
  async function renewViaRefreshToken(refreshToken, steamid, signal) {
    const sessionId = randomSessionId();
    const fin = await mintCookies(sessionId, refreshToken, String(steamid || ''), signal);
    if (!fin.ok) return { ok: false, msg: fin.msg, error: fin.error, diag: fin.diag, mintPath: fin.mintPath || '' };
    return {
      ok: true, steamID64: String(fin.steamID64 || steamid || ''), refreshToken, sessionId,
      expiresAt: jwtExp(refreshToken) || '',
      // 把「哪些域没写成功」带出去：某些域失败不影响整体成功，但那些域会停在旧账户上。
      // 以前这里直接丢掉了，导致这类半失败完全没有痕迹（详见 background.js 的 warnPartialTransfers）。
      transferTotal: (fin.transfers || 0) + ((fin.failed || []).length),
      failedTransfers: fin.failed || [],
      pendingTransfers: fin.pending || [],
      transferOk: fin.transfers || 0,
      mintPath: fin.mintPath || '',
      mintTiming: fin.mintTiming || null,
      transferDiag: fin.transferDiag || []
    };
  }

  g.SteamAuth = {
    webLogin, submitGuardCode, totp, jwtExp, renewViaRefreshToken, finalizeLogin, validateBeginResp, mintCookies, pollForTokens,
    nextUsableTotpStep, totpStepAt, totpPlan, totpRetryDefer,
    decodeRsaResp, decodeBeginResp, decodePollResp, machineIdFor, hexToBytes,
    rsaKeyFor, forgetRsaKey, prefetchRsaKey,
    mobileLogin, submitMobileCode, addAuthenticator, finalizeAddAuthenticator,
    removeAuthenticatorStart, removeAuthenticatorContinue, tfCall, serverNowSec, windowWaitSeconds,
    encodeAddAuthReq, encodeFinalizeAuthReq, encodeRemoveContinueReq, decodeAddAuthResp
  };
})(typeof self !== 'undefined' ? self : globalThis);
