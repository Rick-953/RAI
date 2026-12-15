(() => {
  'use strict';
  const locale = typeof RAILocale !== 'undefined' ? RAILocale : null;
  function stored(key) { try { return localStorage.getItem(key) || ''; } catch (_) { return ''; } }
  function text(en, cn, tw) {
    const language = String(locale?.getLanguage() || stored('rai_language') || navigator.language || 'zh-CN').toLowerCase();
    return language.startsWith('en') ? en : /^(zh-(tw|hk|hant))/.test(language) ? tw : cn;
  }
  const status = document.getElementById('qrStatus');
  const deny = document.getElementById('deny'), approve = document.getElementById('approve');
  const factor = document.getElementById('factor'), input = document.getElementById('factorCode');
  const home = document.querySelector('nav a');
  const note = document.getElementById('qrNote');
  const statusCopy = {
    checking: ['Checking login QR…', '正在核对二维码…', '正在核對二維碼…'],
    invalid: ['Invalid QR. Scan again.', '二维码无效，请重新扫描', '二維碼無效，請重新掃描'],
    expired: ['Authorization expired or your account changed. Scan again.', '授权已过期或登录状态已变化，请重新扫码', '授權已過期或登入狀態已變更，請重新掃碼'],
    ready: ['Check the device and code before authorizing.', '请核对设备与安全码，再决定是否授权', '請核對裝置與安全碼，再決定是否授權'],
    approved: ['Authorized. The other device will sign in shortly.', '已授权，原设备即将登录', '已授權，原裝置即將登入'],
    rejected: ['Login rejected', '已拒绝登录', '已拒絕登入'],
    signIn: ['Sign in to RAI in this browser and scan a fresh QR. Passkeys are unavailable here.', '请先在此浏览器登录 RAI，再扫描新二维码。此浏览器暂不支持通行密钥。', '請先在此瀏覽器登入 RAI，再掃描新二維碼。此瀏覽器暫不支援通行密鑰。'],
    verifying: ['Verifying…', '正在验证…', '正在驗證…'],
    cancelled: ['Passkey cancelled or unavailable. Try again or sign in to RAI.', '已取消验证或未找到通行密钥。可重试或登录 RAI。', '已取消驗證或找不到通行密鑰。可重試或登入 RAI。'],
    mismatch: ['Choose a passkey for the account signed in here.', '请选择当前已登录账号的通行密钥。', '請選擇目前已登入帳號的通行密鑰。'],
    factorUnavailable: ['Two-step verification is unavailable. Sign in to RAI to check your account.', '二步验证暂不可用，请登录 RAI 检查账号。', '兩步驟驗證暫時無法使用，請登入 RAI 檢查帳號。'],
    retry: ['Passkey verification failed. Try again or sign in to RAI.', '通行密钥验证失败，请重试或登录 RAI。', '通行密鑰驗證失敗，請重試或登入 RAI。'],
    factor: ['Enter the code from your authenticator app to finish signing in on the other device.', '请输入身份验证器中的验证码，完成另一台设备的登录。', '請輸入驗證器中的驗證碼，完成另一台裝置的登入。'],
    factorInvalid: ['Invalid or already used code. Try a fresh code.', '验证码无效或已使用，请输入新验证码。', '驗證碼無效或已使用，請輸入新驗證碼。'],
    limited: ['Too many attempts. Try again later.', '尝试次数过多，请稍后再试。', '嘗試次數過多，請稍後再試。'],
    failed: ['Could not verify this request. Refresh the QR on the other device and scan again.', '无法验证此次请求。请在另一台设备刷新二维码后重新扫描。', '無法驗證此次請求。請在另一台裝置重新整理二維碼後再次掃描。']
  };
  let statusKey = 'checking', displayDetails = null, stage = 'session';
  function setStatus(key) {
    statusKey = key;
    status.textContent = text(...statusCopy[key]);
  }
  function renderCopy() {
    const title = text('Confirm login', '确认登录', '確認登入');
    document.title = 'RAI · ' + title;
    document.querySelector('h1').textContent = title;
    document.documentElement.lang = text('en', 'zh-CN', 'zh-TW');
    deny.textContent = text('Reject', '拒绝', '拒絕');
    approve.textContent = title;
    if (stage === 'passkey') approve.textContent = text('Confirm with a passkey', '使用通行密钥确认登录', '使用通行密鑰確認登入');
    if (stage === 'factor') approve.textContent = text('Verify code', '验证', '驗證');
    document.getElementById('factorLabel').textContent = text('6-digit authenticator code', '身份验证器六位验证码', '驗證器六位驗證碼');
    const offerLogin = ['signIn', 'cancelled', 'retry', 'factorUnavailable'].includes(statusKey);
    home.textContent = offerLogin ? text('Sign in to RAI', '登录 RAI', '登入 RAI') : text('Back to RAI', '返回 RAI', '返回 RAI');
    note.textContent = text(
      'Only approve a device you are using. Match the verification code on both screens. Never approve a QR sent by someone else. VPNs and proxies may affect the location.',
      '请确认这是你正在操作的设备，并核对两台设备的核对码。不要确认别人发来的二维码。VPN 或代理可能影响位置。',
      '請確認這是你正在操作的裝置，並核對兩台裝置的核對碼。不要確認別人傳來的二維碼。VPN 或代理可能影響位置。');
    setStatus(statusKey);
    if (displayDetails) {
      const unknown = text('Unknown', '无法确定', '無法確定');
      let place = displayDetails.location;
      if (place === '无法确定位置') place = unknown;
      if (place === '局域网或保留地址') place = text('Local or reserved address', '局域网或保留地址', '區域網路或保留位址');
      document.getElementById('qrDevice').textContent = text('Device: ', '设备：', '裝置：') + (displayDetails.device || unknown);
      document.getElementById('qrIp').textContent = text('IP address: ', 'IP 地址：', 'IP 位址：') + (displayDetails.ip || unknown);
      document.getElementById('qrLocation').textContent = text('Approximate location: ', '大致位置：', '大致位置：') + (place || unknown);
      document.getElementById('qrCode').textContent = text('Verification code: ', '核对码：', '核對碼：') + displayDetails.code;
    }
  }
  if (locale) locale.subscribe(renderCopy);
  renderCopy();
  let match = /^#([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(location.hash);
  const page = location.pathname;
  history.replaceState(null, '', page);
  if (!match || !page.endsWith('/qr-login.html') || window.top !== window) { setStatus('invalid'); return; }
  const base = page.slice(0, -'/qr-login.html'.length);
  const storedToken = () => stored('rai_token') || stored('rauth_token');
  const persisted = storedToken();
  let token = '', proof = null, options = null, stopped = false, busy = false, deadline = Infinity;
  const current = () => !stopped && (stage !== 'session' || !document.hidden) && location.pathname === page
    && persisted === storedToken() && Date.now() < deadline;
  function stop(key) {
    if (stopped) return;
    stopped = true;
    token = ''; proof = null; options = null; match = null;
    input.value = ''; factor.hidden = true;
    deny.disabled = true; approve.disabled = true;
    clearInterval(watch);
    removeEventListener('pagehide', invalidate);
    removeEventListener('storage', storageChanged);
    document.removeEventListener('visibilitychange', visibilityChanged);
    setStatus(key);
    renderCopy();
  }
  const invalidate = () => stop('expired');
  // Native Passkey sheets and switching to an authenticator can hide Safari/Chrome.
  // A navigation, account change or timeout still invalidates the whole attempt.
  const visibilityChanged = () => { if (!current()) invalidate(); };
  const storageChanged = event => { if (event.key === null || event.key === 'rai_token' || event.key === 'rauth_token') invalidate(); };
  const watch = setInterval(visibilityChanged, 250);
  addEventListener('pagehide', invalidate);
  addEventListener('storage', storageChanged);
  document.addEventListener('visibilitychange', visibilityChanged);

  async function post(path, body, headers = {}) {
    if (!current()) throw new Error('auth_changed');
    const response = await fetch(base + '/api/auth/' + path, {
      method: 'POST', cache: 'no-store', redirect: 'error', credentials: path === 'refresh' ? 'include' : 'omit',
      headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!current()) throw new Error('auth_changed');
    if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
    return data;
  }
  const camera = (action, body) => post('qr/passkey/' + action, body, {
    'X-RAI-QR-Path': page,
    ...(action === 'start' && token ? { Authorization: 'Bearer ' + token } : {})
  });
  function fail(error) {
    if (!current() || error.message === 'auth_changed' || [401, 403, 410].includes(error.status)) return invalidate();
    stop(error.status === 429 ? 'limited' : 'failed');
  }
  function enable(key) {
    busy = false;
    deny.hidden = approve.hidden = false;
    deny.disabled = approve.disabled = false;
    setStatus(key);
    renderCopy();
  }
  function decode(value) {
    const encoded = value.replace(/-/g, '+').replace(/_/g, '/');
    return atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '='));
  }
  function encode(buffer) {
    return btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function assertion(credential) {
    if (credential.toJSON) return credential.toJSON();
    const response = credential.response;
    return {
      id: credential.id, rawId: encode(credential.rawId), type: credential.type,
      clientExtensionResults: credential.getClientExtensionResults?.() || {},
      response: {
        clientDataJSON: encode(response.clientDataJSON), authenticatorData: encode(response.authenticatorData),
        signature: encode(response.signature), userHandle: response.userHandle ? encode(response.userHandle) : null
      }
    };
  }
  async function usePasskey() {
    // Prepare options on scan/retry. Invoke get directly in the tap event for iOS.
    const publicKey = { ...options, challenge: Uint8Array.from(decode(options.challenge), c => c.charCodeAt(0)) };
    options = null;
    let credential;
    try {
      credential = await navigator.credentials.get({ publicKey });
    } catch (error) {
      if (error.name === 'NotSupportedError' || error.name === 'SecurityError') return stop('signIn');
      return retryPasskey(error.name === 'NotAllowedError' || error.name === 'AbortError' ? 'cancelled' : 'retry');
    }
    if (!current()) return invalidate();
    if (!credential) return retryPasskey('cancelled');
    let result;
    try {
      result = await camera('verify', { ...proof, approve: true, response: assertion(credential) });
    } catch (error) {
      if (error.message === 'qr_factor_unavailable') return stop('factorUnavailable');
      if (error.status === 401) return retryPasskey(error.message === 'qr_account_mismatch' ? 'mismatch' : 'retry');
      throw error;
    }
    if (result.requiresTwoFactor === true) {
      stage = 'factor';
      factor.hidden = false;
      enable('factor');
      input.focus();
      return;
    }
    stop(result.status === 'approved' ? 'approved' : 'failed');
  }
  async function retryPasskey(key) {
    const fresh = await camera('options', proof);
    options = fresh.options;
    enable(key);
  }
  async function verifyFactor() {
    const code = input.value.trim();
    input.value = '';
    if (!/^\d{6}$/.test(code)) return enable('factorInvalid');
    try {
      const result = await camera('totp', { ...proof, code });
      stop(result.status === 'approved' ? 'approved' : 'failed');
    } catch (error) {
      if (error.message === 'qr_factor_invalid') return enable('factorInvalid');
      throw error;
    }
  }
  async function decide(accepted) {
    if (busy || !proof || !current() || document.hidden) return;
    busy = true;
    deny.disabled = approve.disabled = true;
    setStatus('verifying');
    try {
      if (stage === 'session') {
        await post('qr/confirm', { ...proof, approve: accepted }, { Authorization: 'Bearer ' + token });
        stop(accepted ? 'approved' : 'rejected');
      } else if (!accepted) {
        await camera('deny', proof);
        stop('rejected');
      } else if (stage === 'factor') {
        await verifyFactor();
      } else {
        await usePasskey();
      }
    } catch (error) { fail(error); }
  }
  approve.onclick = () => decide(true);
  deny.onclick = () => decide(false);
  input.onkeydown = event => { if (event.key === 'Enter') decide(true); };

  // The existing browser flow may refresh only the session selected in this
  // tab. A scoped QR cookie must never silently fall back to another account.
  async function claimSession(scan) {
    let selected;
    try { selected = JSON.parse(decode(persisted.split('.')[1])); } catch (_) { return null; }
    if (!selected?.sub || !/^[A-Za-z0-9_-]{32}$/.test(selected.sid || '')) return null;
    const headers = { 'X-RAI-Refresh': '1' };
    if (selected.auth_method === 'qr_browser') headers['X-RAI-QR-Session'] = selected.sid;
    const session = await post('refresh', {}, headers);
    const refreshed = JSON.parse(decode(session.token.split('.')[1]));
    if (refreshed.sid !== selected.sid || refreshed.sub !== selected.sub) throw new Error('auth_changed');
    token = session.token;
    return post('qr/claim', scan, { Authorization: 'Bearer ' + token });
  }
  async function begin() {
    const scan = { id: match[1], scanToken: match[2] };
    match = null;
    let claim;
    if (persisted) {
      try {
        claim = await claimSession(scan);
      } catch (error) {
        // Only an absent refresh session can start anonymously. Once pinned,
        // a revoked bearer or a changed account ends this attempt.
        const signedOut = !token && error.status === 401;
        if (!signedOut && error.message !== 'qr_scan_expired') throw error;
      }
    }
    if (!claim) {
      stage = 'passkey';
      if (!window.isSecureContext || !window.PublicKeyCredential || !navigator.credentials?.get) return stop('signIn');
      claim = await camera('start', scan);
      token = '';
      options = claim.options;
    }
    if (!current() || claim.id !== scan.id || !claim.approvalSecret || !/^\d{6}$/.test(claim.code)) return invalidate();
    if (Number.isFinite(claim.expiresInMs)) deadline = Date.now() + claim.expiresInMs;
    proof = { id: claim.id, approvalSecret: claim.approvalSecret };
    displayDetails = { device: claim.device, ip: claim.ip, location: claim.location, code: claim.code };
    enable('ready');
  }
  begin().catch(fail);
})();
