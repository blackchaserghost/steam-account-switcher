// steam.js — Steam 相关密码学小工具（TOTP / 确认密钥 / deviceID / steamid 解析）
// 算法来自 steam-totp 与 steam_guard.py / steamcommunity (本地已校验可复用)，适配浏览器 WebCrypto。
// 以经典脚本方式暴露 window.SteamCrypto，供 content.js 与 popup/options 使用。

'use strict';

(function (global) {
  const STEAM_ALPHABET = '23456789BCDFGHJKMNPQRTVWXY';

  function b64ToBytes(b64) {
    const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function bytesToB64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  async function hmacSha1(keyBytes, dataBytes) {
    const key = await global.crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    const mac = new Uint8Array(await global.crypto.subtle.sign('HMAC', key, dataBytes));
    return mac;
  }

  // Steam 登录用的动态码（5 位，使用 Steam 专属字符表，与 steam-totp.generateAuthCode 一致）
  async function totp(sharedSecretB64, timeOffset) {
    const secret = b64ToBytes(sharedSecretB64);
    const t = Math.floor(Date.now() / 1000) + (timeOffset || 0);
    const buf = new Uint8Array(8);
    const view = new DataView(buf.buffer);
    // 高 4 字节写 0，低 4 字节写 time/30（与 steam-totp 相同，避免 64 位大数复杂度）
    view.setUint32(0, 0);
    view.setUint32(4, Math.floor(t / 30));
    const mac = await hmacSha1(secret, buf);
    const start = mac[19] & 0x0f;
    const full = new DataView(mac.buffer, mac.byteOffset + start, 4).getUint32(0) & 0x7fffffff;
    let code = '';
    let n = full;
    for (let i = 0; i < 5; i++) {
      code += STEAM_ALPHABET[n % STEAM_ALPHABET.length];
      n = Math.floor(n / STEAM_ALPHABET.length);
    }
    return code;
  }

  // 交易确认用的一次性确认密钥（HMAC-SHA1(identity_secret, time + tag) 的 base64），
  // 与 steam-totp.generateConfirmationKey 一致。tag: 'list' / 'allow' / 'cancel'
  // 批量确认复用同一把导入好的密钥：confirmationKeySigner 只做一次 base64 解码与 importKey，
  // 返回按 (time, tag) 生成确认密钥的函数；单条仍走 confirmationKey。
  function confirmationKeySigner(identitySecretB64) {
    const secret = b64ToBytes(identitySecretB64);
    let keyPromise = null;
    const getKey = () => keyPromise || (keyPromise = global.crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']));
    return async function sign(time, tag) {
      const tagLen = tag ? (tag.length > 32 ? 32 : tag.length) : 0;
      const buf = new Uint8Array(8 + tagLen);
      let t = BigInt(time);
      for (let i = 7; i >= 0; i--) {
        buf[i] = Number(t & 0xffn);
        t >>= 8n;
      }
      if (tag) {
        for (let i = 0; i < tagLen; i++) buf[8 + i] = tag.charCodeAt(i) & 0xff;
      }
      const key = await getKey();
      const mac = new Uint8Array(await global.crypto.subtle.sign('HMAC', key, buf));
      return bytesToB64(mac);
    };
  }

  async function confirmationKey(identitySecretB64, time, tag) {
    return confirmationKeySigner(identitySecretB64)(time, tag);
  }

  // SteamID64 -> deviceID（android:xxxx-xxxx-xxxx-xxxx-xxxx），与 steam-totp.getDeviceID 一致
  async function deviceId(steamId64) {
    const data = new TextEncoder().encode(String(steamId64));
    const hash = new Uint8Array(await global.crypto.subtle.digest('SHA-1', data));
    let hex = '';
    for (let i = 0; i < hash.length; i++) hex += hash[i].toString(16).padStart(2, '0');
    const m = hex.match(/^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})/);
    return 'android:' + (m ? m[1] + '-' + m[2] + '-' + m[3] + '-' + m[4] + '-' + m[5] : hex);
  }

  // maFile 读取：'.maFile' JSON（SDA v1），提取 account_name / steam_id / shared_secret / identity_secret
  // 注意：maFile 里的 device_id 不用（确认接口的 deviceID 由 steamid64 派生，见 deviceId()）。
  function parseMaFile(json) {
    const data = typeof json === 'string' ? JSON.parse(json) : json;
    const name = (data.account_name || '').trim();
    const steamId = String(data.steam_id || data.steamid || '').trim();
    const shared = String(data.shared_secret || data.token || '').trim();
    const identity = String(data.identity_secret || '').trim();
    return {
      name,
      steamId,
      sharedSecret: shared,
      identitySecret: identity,
      deviceId: data.device_id || '',
      raw: data
    };
  }

  // 去掉 CDATA 包裹，取干净文本
  function cleanXmlText(s) {
    return String(s || '').replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '').trim();
  }
  // SteamID64 -> 头像 URL（社区 XML 的 avatarFull，可能被 CDATA 包裹）
  function avatarUrlFromProfileXml(xml) {
    const m = String(xml).match(/<avatarFull>([\s\S]*?)<\/avatarFull>/);
    return m ? cleanXmlText(m[1]) : '';
  }
  // 资料显示名（personaName）：社区 XML 的 <steamID><![CDATA[显示名]]></steamID>
  function personaNameFromProfileXml(xml) {
    const m = String(xml).match(/<steamID>([\s\S]*?)<\/steamID>/);
    return m ? cleanXmlText(m[1]) : '';
  }

  global.SteamCrypto = {
    totp,
    confirmationKey,
    confirmationKeySigner,
    deviceId,
    parseMaFile,
    avatarUrlFromProfileXml,
    personaNameFromProfileXml,
    b64ToBytes,
    bytesToB64
  };
})(typeof self !== 'undefined' ? self : globalThis);