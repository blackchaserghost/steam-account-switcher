// declarativeNetRequest 把 Steam 的注销页重定向到这里：不访问 Steam 的注销接口，
// 只让后台清掉本地登录态，再回到来源页。点击守卫拦不到的注销路径由这一层兜住。
(function () {
  function isZh() {
    try { return /^zh/i.test((chrome.i18n && chrome.i18n.getUILanguage && chrome.i18n.getUILanguage()) || ''); }
    catch (e) { return true; }
  }
  function tr(key) {
    let msg = '';
    try { msg = (chrome.i18n && chrome.i18n.getMessage && chrome.i18n.getMessage(key)) || ''; }
    catch (e) { msg = ''; }
    return msg || key;
  }
  try {
    if (document.querySelectorAll) {
      document.querySelectorAll('[data-i18n]').forEach((n) => { n.textContent = tr(n.getAttribute('data-i18n')); });
      if (document.documentElement) document.documentElement.lang = isZh() ? 'zh-CN' : 'en';
    }
  } catch (e) { /* ignore */ }
  const msg = document.getElementById('msg');
  function usableUrl(raw) {
    const ref = String(raw || '');
    if (!/^https?:\/\/([a-z0-9-]+\.)*(steampowered\.com|steamcommunity\.com|steam\.tv)\//i.test(ref)) return '';
    if (/\/logout(\/|\?|$)/i.test(ref) || /\/actions\/logout/i.test(ref)) return '';
    return ref;
  }
  const back = usableUrl(document.referrer) || 'https://store.steampowered.com/';
  // 访客页与真实注销页之间的重定向可能来回一次，用会话标记挡住第二次。
  let again = false;
  try {
    again = sessionStorage.getItem('localLogoutTried') === '1';
    sessionStorage.setItem('localLogoutTried', '1');
  } catch (e) { again = false; }
  function text(t) { if (msg) msg.textContent = t; }
  function finish(res) {
    if (res && res.ok && res.local) {
      try { sessionStorage.removeItem('localLogoutTried'); } catch (e) { /* ignore */ }
      text(tr('logoutLocalDone'));
      location.replace(usableUrl(res.backUrl) || back);
      return;
    }
    if (again) { text(tr('logoutHandedToSteam')); return; }
    text(tr('logoutHandingToSteam'));
    location.replace('https://store.steampowered.com/logout/');
  }
  try {
    chrome.runtime.sendMessage({ type: 'LOCAL_LOGOUT', url: document.referrer || 'logout', via: 'dnr' }, finish);
  } catch (e) {
    finish(null);
  }
})();