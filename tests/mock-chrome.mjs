// 内存版 chrome.* 模拟：只实现 background.js 实际用到的部分，语义对齐 Chrome。
// 两条必须如实模拟的硬规则（真机探针已验证）：
//   1) cookies.set 的 url 必须落在 host_permissions 内，否则抛错；
//   2) cookie 的 domain 必须能覆盖 url 的域，否则抛错。

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const DEFAULT_MANIFEST = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../extension/manifest.json', import.meta.url)), 'utf8'));
const LOCALE_MESSAGES = {};
for (const loc of ['zh_CN', 'en']) {
  LOCALE_MESSAGES[loc] = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../extension/_locales/' + loc + '/messages.json', import.meta.url)), 'utf8'));
}

const HOST_PERMISSIONS = [
  'store.steampowered.com', 'help.steampowered.com', 'checkout.steampowered.com',
  'login.steampowered.com', 'api.steampowered.com', 'steamcommunity.com', 'steam.tv'
];

function bare(domain) {
  return String(domain || '').replace(/^\./, '').toLowerCase();
}
function domainCovers(cookieDomain, host) {
  const d = bare(cookieDomain);
  const h = String(host || '').toLowerCase();
  return !!d && (h === d || h.endsWith('.' + d));
}
function pathCovers(cookiePath, requestPath) {
  const cp = cookiePath || '/';
  const p = requestPath || '/';
  return p === cp || p.startsWith(cp.endsWith('/') ? cp : cp + '/');
}
function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createArea(initial, onChange) {
  const data = clone(initial) || {};
  const history = [];
  const fire = (changes) => { if (onChange && Object.keys(changes).length) { try { onChange(changes); } catch (e) { /* ignore */ } } };
  return {
    _data: data,
    _history: history,
    async get(keys) {
      if (keys == null) return clone(data);
      if (typeof keys === 'string') return keys in data ? { [keys]: clone(data[keys]) } : {};
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) if (k in data) out[k] = clone(data[k]);
        return out;
      }
      const out = {};
      for (const k of Object.keys(keys)) out[k] = k in data ? clone(data[k]) : clone(keys[k]);
      return out;
    },
    async set(obj) {
      const copy = clone(obj);
      const changes = {};
      for (const k of Object.keys(copy)) {
        changes[k] = { oldValue: k in data ? clone(data[k]) : undefined, newValue: clone(copy[k]) };
        data[k] = copy[k];
        history.push({ key: k, value: clone(copy[k]) });
      }
      fire(changes);
    },
    async remove(keys) {
      const changes = {};
      for (const k of (Array.isArray(keys) ? keys : [keys])) {
        if (k in data) { changes[k] = { oldValue: clone(data[k]) }; delete data[k]; }
      }
      fire(changes);
    },
    async clear() {
      const changes = {};
      for (const k of Object.keys(data)) { changes[k] = { oldValue: clone(data[k]) }; delete data[k]; }
      fire(changes);
    }
  };
}

export function createChrome(options) {
  const opts = options || {};
  const jar = [];
  const setCalls = [];
  const listeners = { message: [] };
  const dnrRules = [];
  const iconCalls = [];
  const storageListeners = [];
  const notifyStorage = (area) => (changes) => { for (const fn of storageListeners) { try { fn(changes, area); } catch (e) { /* ignore */ } } };

  function cloneCookie(c) {
    return c ? Object.assign({}, c) : null;
  }
  // Chrome 不会返回已过期的 cookie，写一条过期 cookie 等于删掉它。
  // 旧 mock 原样收下过期值，于是「写进一堆已经过期的登录 cookie」在测试里永远算成功
  // ——那正是现场「切换成功、重启掉线」的形状。
  function isExpired(c) {
    const e = Number(c && c.expirationDate);
    return !!e && e * 1000 <= Date.now();
  }
  function visible(host, name, requestPath) {
    return jar.filter((c) => c.name === name && domainCovers(c.domain, host)
      && pathCovers(c.path, requestPath) && !isExpired(c));
  }
  function specificity(c) {
    return (c.hostOnly ? 1e6 : 0) + bare(c.domain).length * 100 + String(c.path || '/').length;
  }

  const chrome = {
    i18n: {
      getUILanguage: () => (opts.locale === 'en' ? 'en-US' : 'zh-CN'),
      getMessage: (key) => {
        const table = LOCALE_MESSAGES[opts.locale === 'en' ? 'en' : 'zh_CN'] || {};
        return table[key] ? String(table[key].message || '') : '';
      }
    },
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      getURL: (p) => 'chrome-extension://test-extension-id/' + String(p || ''),
      getManifest: () => JSON.parse(JSON.stringify(opts.manifest || DEFAULT_MANIFEST)),
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener(fn) { listeners.message.push(fn); } }
    },
    storage: {
      onChanged: { addListener(fn) { if (typeof fn === 'function') storageListeners.push(fn); } },
      local: createArea(opts.local, notifyStorage('local')),
      session: createArea(opts.session, notifyStorage('session'))
    },
    action: {
      async setBadgeText() {},
      async setBadgeBackgroundColor() {},
      async setIcon(info) { iconCalls.push(info); }
    },
    tabs: {
      async query() { return clone(opts.tabs || []); },
      async create(info) { return Object.assign({ id: 900, url: (info && info.url) || '' }, info); },
      async update(id, info) { return Object.assign({ id }, info); },
      async reload() {},
      async remove() {},
      async sendMessage() { throw new Error('no receiving tab'); }
    },
    scripting: {
      async executeScript() { return [{ result: { ok: true } }]; }
    },
    declarativeNetRequest: {
      __rules: dnrRules,
      async getDynamicRules() { return dnrRules.map((r) => JSON.parse(JSON.stringify(r))); },
      async updateDynamicRules(info) {
        const o = info || {};
        for (const id of o.removeRuleIds || []) {
          const i = dnrRules.findIndex((r) => r.id === id);
          if (i >= 0) dnrRules.splice(i, 1);
        }
        for (const r of o.addRules || []) {
          const i = dnrRules.findIndex((x) => x.id === r.id);
          if (i >= 0) dnrRules.splice(i, 1);
          dnrRules.push(JSON.parse(JSON.stringify(r)));
        }
      }
    },
    cookies: {
      onChanged: { addListener() {} },
      async get(details) {
        const u = new URL(details.url);
        const list = visible(u.hostname, details.name, u.pathname || '/');
        list.sort((a, b) => specificity(b) - specificity(a));
        return cloneCookie(list[0]);
      },
      async getAll(filter) {
        const f = filter || {};
        let list = jar.slice();
        if (f.url) {
          const u = new URL(f.url);
          list = list.filter((c) => domainCovers(c.domain, u.hostname) && pathCovers(c.path, u.pathname || '/'));
        }
        if (f.domain) {
          const d = bare(f.domain);
          list = list.filter((c) => {
            const cd = bare(c.domain);
            return cd === d || cd.endsWith('.' + d);
          });
        }
        if (f.name) list = list.filter((c) => c.name === f.name);
        return list.filter((c) => !isExpired(c)).map(cloneCookie);
      },
      async set(details) {
        setCalls.push(clone(details));
        const u = new URL(details.url);
        const host = u.hostname.toLowerCase();
        if (HOST_PERMISSIONS.indexOf(host) < 0) {
          throw new Error('No host permissions for cookies at url: "' + details.url + '".');
        }
        const bareDomain = details.domain ? bare(details.domain) : host;
        if (!domainCovers(bareDomain, host)) {
          throw new Error('Failed to parse or set cookie named "' + details.name + '".');
        }
        const path = details.path || '/';
        const cookie = {
          name: details.name,
          value: String(details.value),
          domain: details.domain ? '.' + bareDomain : host,
          path,
          hostOnly: !details.domain,
          secure: !!details.secure,
          httpOnly: !!details.httpOnly,
          sameSite: details.sameSite || 'unspecified'
        };
        if (details.expirationDate) cookie.expirationDate = details.expirationDate;
        const idx = jar.findIndex((c) => c.name === cookie.name && bare(c.domain) === bareDomain && (c.path || '/') === path);
        if (isExpired(cookie)) {
          if (idx >= 0) jar.splice(idx, 1);
          return null;   // Chrome：设置一条已过期的 cookie 等于删除它
        }
        if (idx >= 0) jar[idx] = cookie; else jar.push(cookie);
        return cloneCookie(cookie);
      },
      async remove(details) {
        const u = new URL(details.url);
        const before = jar.length;
        for (let i = jar.length - 1; i >= 0; i--) {
          if (jar[i].name === details.name && domainCovers(jar[i].domain, u.hostname)) jar.splice(i, 1);
        }
        return before === jar.length ? null : { url: details.url, name: details.name };
      }
    }
  };

  return {
    chrome,
    jar,
    setCalls,
    iconCalls,
    messageListeners: listeners.message,
    seedCookie(cookie) {
      jar.push(Object.assign({ path: '/', hostOnly: false, secure: true, httpOnly: true, sameSite: 'unspecified' }, clone(cookie)));
    },
    jarValue(name, url) {
      const u = new URL(url);
      const list = visible(u.hostname, name, u.pathname || '/');
      list.sort((a, b) => specificity(b) - specificity(a));
      return list.length ? list[0].value : null;
    },
    jarNames() {
      return jar.map((c) => c.name + '@' + c.domain);
    },
    stored(key) {
      return chrome.storage.local._data[key];
    },
    // 写入历史：用来断言「中间状态从未出现过 ok」，而不是只看最终值（最终值会被校验覆盖）
    writesOf(key) {
      return chrome.storage.local._history.filter((w) => w.key === key).map((w) => w.value);
    }
  };
}

export const TEST_HOST_PERMISSIONS = HOST_PERMISSIONS;
