// 在 vm 里按 service worker 的真实加载次序跑 extension/*.js：
// background.js 第 18 行 importScripts('steam.js','auth.js')，这里给同一个全局补上 importScripts。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

// STEAM_EXT_DIR 可指向别的 extension 目录（用旧版本跑同一套用例 = 验证用例真的有判别力）
const EXT_DIR = process.env.STEAM_EXT_DIR
  ? path.resolve(process.env.STEAM_EXT_DIR)
  : path.resolve(fileURLToPath(new URL('../extension/', import.meta.url)));

export function loadExtension(options) {
  const opts = options || {};
  const warnLog = [];
  const sandbox = {
    chrome: opts.chrome,
    console: {
      log() {},
      info() {},
      debug() {},
      warn: (...args) => { warnLog.push(args.map(String).join(' ')); },
      error: (...args) => { warnLog.push(args.map(String).join(' ')); }
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    crypto: globalThis.crypto,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    AbortController,
    URL,
    URLSearchParams,
    FormData,
    TextEncoder,
    TextDecoder,
    fetch: opts.fetch || (async () => { throw new Error('fetch 在测试里未启用'); })
  };
  const ctx = vm.createContext(sandbox);
  vm.runInContext('globalThis.self = globalThis;', ctx, { filename: 'bootstrap.js' });
  const run = (name) => {
    const file = path.join(EXT_DIR, name);
    vm.runInContext(fs.readFileSync(file, 'utf8'), ctx, { filename: name });
  };
  sandbox.importScripts = (...names) => { for (const n of names) run(n); };
  run('background.js');
  return {
    ctx,
    global: sandbox,
    warnLog,
    call(name, ...args) {
      const fn = sandbox[name];
      if (typeof fn !== 'function') throw new Error('background.js 里没有可调用的函数 ' + name);
      return fn(...args);
    },
    evalIn(code) {
      return vm.runInContext(code, ctx, { filename: 'test-inline.js' });
    }
  };
}

export { EXT_DIR };
