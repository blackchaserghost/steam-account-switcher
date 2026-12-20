// 退出登录守卫：document_start 注入、注册在 window 的捕获阶段，抢在 Steam 自己的点击处理之前。
// 页面脚本先拿到点击就会直接跳 /logout，事后再 preventDefault 已经晚了；这也是旧版（document_idle，
// 注册在 document 上）拦不到的原因。MAIN world 不需要：隔离世界的监听同样能取消导航。
(function () {
  var LOGOUT_TEXT = /^(退出登录|退出|注销|登出|sign ?out|log ?out|ログアウト|로그아웃)$/i;
  var MAX_UP = 8;

  function isLogoutUrl(raw) {
    if (!raw) return false;
    var u = null;
    try { u = new URL(String(raw), location.href); } catch (e) { return false; }
    if (!/^https?:$/.test(u.protocol)) return false;
    return /\/logout(\/|$)/i.test(u.pathname) || /\/actions\/logout/i.test(u.pathname);
  }

  // 没有 href 的退出控件（<button>、role=button、带 onclick 的元素）只能按文字认。
  function logoutTextNode(node) {
    var tag = String(node.tagName || '').toUpperCase();
    var role = '';
    try { role = String(node.getAttribute('role') || '').toLowerCase(); } catch (e) { role = ''; }
    var onclick = '';
    try { onclick = String(node.getAttribute('onclick') || ''); } catch (e) { onclick = ''; }
    if (!(tag === 'A' || tag === 'BUTTON' || tag === 'INPUT' || role === 'button' || role === 'menuitem' || role === 'option' || onclick)) return false;
    var text = String(node.textContent || node.value || '').replace(/\s+/g, ' ').trim();
    if (LOGOUT_TEXT.test(text)) return true;
    var aria = '';
    try { aria = String(node.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim(); } catch (e2) { aria = ''; }
    return LOGOUT_TEXT.test(aria);
  }

  function fallbackUrl() {
    return /(^|\.)steamcommunity\.com$/.test(String(location.hostname || ''))
      ? 'https://steamcommunity.com/actions/Logout'
      : 'https://store.steampowered.com/logout/';
  }

  // event.target 常是链接里的图片/文字，往上找几层；Shadow DOM 用 composedPath 先取真实起点。
  function logoutTarget(e) {
    var start = null;
    try { start = e && typeof e.composedPath === 'function' ? (e.composedPath() || [])[0] : null; } catch (err) { start = null; }
    if (!start) start = (e && e.target) || null;
    var node = start;
    for (var i = 0; node && i < MAX_UP; i++) {
      var tag = String(node.tagName || '').toUpperCase();
      if (tag === 'A' && isLogoutUrl(node.href)) return { url: String(node.href), via: 'href' };
      if (tag === 'FORM' && isLogoutUrl(node.action)) return { url: String(node.action), via: 'action' };
      var onattr = '';
      try { onattr = String(node.getAttribute('onclick') || ''); } catch (e2) { onattr = ''; }
      if (/logout/i.test(onattr)) return { url: fallbackUrl(), via: 'onclick' };
      if (logoutTextNode(node)) return { url: fallbackUrl(), via: 'text' };
      node = node.parentElement || null;
    }
    return null;
  }

  var busy = false;
  function onAttempt(e) {
    if (busy || !e) return;
    var hit = logoutTarget(e);
    if (!hit) return;
    busy = true;
    try { e.preventDefault(); } catch (err) { /* ignore */ }
    try { if (e.stopImmediatePropagation) e.stopImmediatePropagation(); } catch (err) { /* ignore */ }
    try { if (e.stopPropagation) e.stopPropagation(); } catch (err) { /* ignore */ }
    var answered = false;
    var timer = null;
    var done = function (resp) {
      if (answered) return;
      answered = true;
      if (timer) clearTimeout(timer);
      if (resp && resp.local) location.reload();
      else location.href = hit.url;
    };
    // 后台没回执（扩展刚重载、消息丢失）时按原样导航，不留一个点了没反应的按钮
    timer = setTimeout(function () { done(null); }, 1500);
    try {
      chrome.runtime.sendMessage({ type: 'LOCAL_LOGOUT', url: hit.url, via: hit.via }, function (resp) {
        void chrome.runtime.lastError;
        done(resp);
      });
    } catch (err) { done(null); }
  }

  try { window.addEventListener('click', onAttempt, true); } catch (e) { /* ignore */ }
  try { window.addEventListener('auxclick', onAttempt, true); } catch (e) { /* ignore */ }
  try { window.addEventListener('submit', onAttempt, true); } catch (e) { /* ignore */ }
  try { document.addEventListener('click', onAttempt, true); } catch (e) { /* ignore */ }
  try { document.addEventListener('submit', onAttempt, true); } catch (e) { /* ignore */ }

  // 注销导航经 DNR 重定向到扩展页后 document.referrer 为空：把本标签页当前地址报给后台，
  // 退出页据此回到用户点击退出的那个页面。
  var lastReportedUrl = '';
  function reportPageUrl() {
    var now = '';
    try { now = String(location.href || ''); } catch (e) { now = ''; }
    if (!now || now === lastReportedUrl) return;
    lastReportedUrl = now;
    try {
      chrome.runtime.sendMessage({ type: 'STEAM_PAGE_URL', url: now }, function () {
        void chrome.runtime.lastError;
      });
    } catch (e) { /* ignore */ }
  }
  reportPageUrl();
  try { window.addEventListener('popstate', reportPageUrl, true); } catch (e) { /* ignore */ }
  try { window.addEventListener('hashchange', reportPageUrl, true); } catch (e) { /* ignore */ }
  try { window.addEventListener('pagehide', reportPageUrl, true); } catch (e) { /* ignore */ }
  try { if (typeof setInterval === 'function') setInterval(reportPageUrl, 1000); } catch (e) { /* ignore */ }

  try {
    chrome.runtime.sendMessage({ type: 'LOGOUT_GUARD_READY', url: String(location.href) }, function () {
      void chrome.runtime.lastError;
    });
  } catch (e) { /* ignore */ }

  // 常驻换取入口：后台通过 tabs.sendMessage 直接调用，不再每次换取都重新注入脚本。
  // 隔离世界执行，fetch 按页面来源发送并携带站点 cookie，页面脚本读不到 refreshToken。
  try {
    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      if (!msg || msg.type !== 'PAGE_MINT') return;
      if (typeof pageMint !== 'function') {
        sendResponse({ ok: false, error: '常驻脚本缺少换取实现' });
        return;
      }
      Promise.resolve()
        .then(function () { return pageMint(msg.args || {}); })
        .then(function (out) { sendResponse({ ok: true, out: out }); },
          function (err) { sendResponse({ ok: false, error: String((err && err.message) || err) }); });
      return true;
    });
  } catch (e) { /* ignore */ }
})();
