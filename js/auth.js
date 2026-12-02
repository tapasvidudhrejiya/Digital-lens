(function (root) {
  const TSD = (root.TSD = root.TSD || {});
  const KEY = 'dl-auth';
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  let _scriptUrl = 'https://script.google.com/macros/s/AKfycbwf71CLCT7nCbt3xELLRUpjiNFQlzfvSaf5nt01ifsvWX33IXu2rJLpioS4CFXMCxZj9g/exec';
  let _user = null;
  const _onChangeCallbacks = [];

  function load() {
    try { _user = JSON.parse(localStorage.getItem(KEY)); } catch (e) { _user = null; }
    if (_user && (!_user.email || !_user.exp || _user.exp < Date.now())) { _user = null; try { localStorage.removeItem(KEY); } catch (e) {} }
    return _user;
  }

  function save(u) {
    _user = u;
    try { localStorage.setItem(KEY, JSON.stringify(u)); } catch (e) {}
    _onChangeCallbacks.forEach((fn) => { try { fn(u); } catch (e) {} });
  }

  function clear() {
    _user = null;
    try { localStorage.removeItem(KEY); } catch (e) {}
    _onChangeCallbacks.forEach((fn) => { try { fn(null); } catch (e) {} });
  }

  function logToSheet(u) {
    if (!_scriptUrl) return;
    const body = { email: u.email, firstName: '', lastName: '', picture: '' };
    fetch(_scriptUrl, { method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(body) }).catch(() => {});
  }

  function submit(email) {
    email = String(email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return false;
    const u = { email, name: '', picture: '', exp: Date.now() + 365 * 864e5 };
    save(u);
    logToSheet(u);
    return true;
  }

  load();

  TSD.auth = { user: () => _user, submit, signOut: clear, onChange: (fn) => _onChangeCallbacks.push(fn), setScriptUrl: (u) => { _scriptUrl = u; } };
})(typeof globalThis !== 'undefined' ? globalThis : window);
