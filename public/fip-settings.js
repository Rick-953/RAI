window.initRaiFipSettings = function initRaiFipSettings(gate) {
  'use strict';
  const messages = {
    en: {
      title: 'Advanced protection mode',
      description: 'An extra FIP/1 identity check may take a few seconds. Requests pause if the check fails. Compatible browsers and servers can independently negotiate hybrid TLS key exchange.',
      idle: 'Off', waiting: 'Required on the next connection', checking: 'Checking the site signature…',
      verified: 'Site signature verified', tested: 'Test passed. Verification is off.',
      unprovisioned: 'This site has no trusted FIP/1 certificate configured.',
      failed: 'Could not verify the site signature. Check your connection and device clock, then retry.',
      storage: 'Could not save this setting. Allow site storage and try again.',
      test: 'Test connection', retry: 'Retry', close: 'Close', paused: 'Connection paused',
      disable: 'Turn off verification', confirm: 'Turn off FIP/1 verification for this site and resume RAI requests?'
    },
    'zh-CN': {
      title: '高级防护模式',
      description: '连接时额外使用 FIP/1 验证站点身份，可能增加等待时间。验证失败时会暂停请求。浏览器和服务器均支持时，可独立协商 TLS 混合密钥交换。',
      idle: '已关闭', waiting: '下次连接时验证', checking: '正在验证站点签名…',
      verified: '站点签名验证通过', tested: '测试通过，验证功能仍处于关闭状态。',
      unprovisioned: '此站点尚未配置受信任的 FIP/1 证书。', failed: '无法验证站点签名，请检查网络和设备时间后重试。',
      storage: '无法保存设置，请允许站点存储后重试。', test: '测试连接', retry: '重试', close: '关闭', paused: '连接已暂停',
      disable: '停用验证', confirm: '要停用此站点的 FIP/1 验证并恢复 RAI 请求吗？'
    },
    'zh-TW': {
      title: '進階防護模式',
      description: '連線時額外使用 FIP/1 驗證網站身分，可能增加等待時間。驗證失敗時會暫停請求。瀏覽器和伺服器皆支援時，可獨立協商 TLS 混合金鑰交換。',
      idle: '已關閉', waiting: '下次連線時驗證', checking: '正在驗證網站簽章…',
      verified: '網站簽章驗證通過', tested: '測試通過，驗證功能仍處於關閉狀態。',
      unprovisioned: '此網站尚未設定受信任的 FIP/1 憑證。', failed: '無法驗證網站簽章，請檢查網路和裝置時間後重試。',
      storage: '無法儲存設定，請允許網站儲存後重試。', test: '測試連線', retry: '重試', close: '關閉', paused: '連線已暫停',
      disable: '停用驗證', confirm: '要停用此網站的 FIP/1 驗證並恢復 RAI 請求嗎？'
    }
  };
  const el = id => document.getElementById('fip' + id);
  const dialog = el('Dialog');
  const labels = () => messages[window.RAILocale?.getLanguage()] || messages.en;
  let preview = false;
  function render() {
    const text = labels();
    const { state, required } = gate;
    const blocked = required && ['unprovisioned', 'failed', 'storage'].includes(state);
    const checking = state === 'checking';
    let status = text[state];
    if (state === 'idle' && required) status = text.waiting;
    if (state === 'verified' && !required) status = text.tested;
    el('Title').textContent = text.title;
    el('Description').textContent = text.description;
    el('Toggle').setAttribute('aria-checked', String(required));
    el('Toggle').firstElementChild.classList.toggle('active', required);
    el('Status').textContent = status;
    el('Status').dataset.state = state;
    el('Test').textContent = text.test;
    el('Test').disabled = checking;
    el('DialogTitle').textContent = blocked ? text.paused : text.title;
    el('DialogStatus').textContent = status;
    el('Audience').textContent = gate.audience;
    el('Retry').textContent = blocked ? text.retry : text.test;
    el('Retry').disabled = checking;
    el('Exit').textContent = required && (blocked || checking) ? text.disable : text.close;
    if (blocked || preview || (checking && required && !['authenticated', 'anonymous'].includes(document.documentElement.dataset.raiAuthState))) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) dialog.close();
  }

  function openTestLink() {
    if (location.hash !== '#fip-check') return;
    preview = true;
    render();
  }

  function disable() {
    if (!confirm(labels().confirm)) return;
    preview = false;
    gate.setRequired(false);
  }

  el('Settings').hidden = false;
  el('Toggle').addEventListener('click', () => gate.required ? disable() : gate.setRequired(true));
  el('Test').addEventListener('click', gate.retry);
  el('Retry').addEventListener('click', gate.retry);
  el('Exit').addEventListener('click', () => {
    if (gate.required && !['idle', 'verified'].includes(gate.state)) return disable();
    preview = false;
    dialog.close();
  });
  dialog.addEventListener('cancel', event => {
    if (gate.required && !['idle', 'verified'].includes(gate.state)) event.preventDefault();
    else preview = false;
  });
  window.addEventListener('rai-fip-change', render);
  window.addEventListener('hashchange', openTestLink);
  window.RAILocale?.subscribe(render);
  render();
  openTestLink();
};
