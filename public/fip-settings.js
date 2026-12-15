window.initRaiFipSettings = function initRaiFipSettings(gate) {
  'use strict';
  const messages = {
    en: {
      title: 'Advanced protection mode',
      description: 'FIP/1 checks the site signature and may add a few seconds. TLS encrypts network traffic. Requests pause if the identity check fails.',
      idle: 'Off', waiting: 'Required on the next connection', checking: 'Checking the site signature…',
      verified: 'Site signature verified', tested: 'Test passed. Verification is off.',
      unprovisioned: 'FIP/1 is unavailable on this deployment. A trusted site certificate, valid server signer, and matching deployment audience are required.',
      unavailable: 'Could not confirm FIP/1 availability. Verification remains off until the deployment can be checked.', checkingAvailability: 'Checking deployment configuration…',
      failed: 'Could not verify the site signature. Check your connection and device clock, then retry.',
      storage: 'Could not save this setting. Allow site storage and try again.',
      test: 'Test connection', retry: 'Retry', close: 'Close', paused: 'Connection paused',
      recheck: 'Recheck configuration', disable: 'Turn off verification', confirm: 'Turn off FIP/1 verification for this site and resume RAI requests?'
    },
    'zh-CN': {
      title: '高级防护模式',
      description: 'FIP/1 用站点签名验证部署身份，可能增加连接等待时间。TLS 负责加密网络通信。验证失败时会暂停请求。',
      idle: '已关闭', waiting: '下次连接时验证', checking: '正在验证站点签名…',
      verified: '站点签名验证通过', tested: '测试通过，验证功能仍处于关闭状态。',
      unprovisioned: '此站点尚未配置好 FIP/1。启用前需要可信证书、签名服务和匹配的站点地址。',
      unavailable: '暂时无法确认 FIP/1 配置，验证已保持关闭。请检查部署连接后重试。', checkingAvailability: '正在检查部署配置…', failed: '无法验证站点签名，请检查网络和设备时间后重试。',
      storage: '无法保存设置，请允许站点存储后重试。', test: '测试连接', retry: '重试', close: '关闭', paused: '连接已暂停',
      recheck: '重新检查配置', disable: '停用验证', confirm: '要停用此站点的 FIP/1 验证并恢复 RAI 请求吗？'
    },
    'zh-TW': {
      title: '進階防護模式',
      description: 'FIP/1 以網站簽章驗證部署身分，可能增加連線等待時間。TLS 負責加密網路通訊。驗證失敗時會暫停請求。',
      idle: '已關閉', waiting: '下次連線時驗證', checking: '正在驗證網站簽章…',
      verified: '網站簽章驗證通過', tested: '測試通過，驗證功能仍處於關閉狀態。',
      unprovisioned: '此網站尚未設定好 FIP/1。啟用前需要受信任的憑證、簽章服務與相符的網站網址。',
      unavailable: '暫時無法確認 FIP/1 設定，驗證已保持關閉。請檢查部署連線後重試。', checkingAvailability: '正在檢查部署設定…', failed: '無法驗證網站簽章，請檢查網路和裝置時間後重試。',
      storage: '無法儲存設定，請允許網站儲存後重試。', test: '測試連線', retry: '重試', close: '關閉', paused: '連線已暫停',
      recheck: '重新檢查設定', disable: '停用驗證', confirm: '要停用此網站的 FIP/1 驗證並恢復 RAI 請求嗎？'
    }
  };
  const el = id => document.getElementById('fip' + id);
  const dialog = el('Dialog');
  const labels = () => messages[window.RAILocale?.getLanguage()] || messages.en;
  let preview = false;
  let checkingAvailability = true;
  function render() {
    const text = labels();
    const { state, required } = gate;
    const isProvisioned = gate.provisioned === true;
    const blocked = required && ['unprovisioned', 'unavailable', 'failed', 'storage'].includes(state);
    const checking = state === 'checking';
    let status = text[state];
    if (state === 'idle' && required) status = text.waiting;
    if (state === 'verified' && !required) status = text.tested;
    if (!required && checkingAvailability) status = text.checkingAvailability;
    else if (!required && !isProvisioned && state === 'idle') status = text.unprovisioned;
    el('Title').textContent = text.title;
    el('Description').textContent = text.description;
    el('Toggle').setAttribute('aria-checked', String(required));
    el('Toggle').disabled = !required && (checkingAvailability || !isProvisioned);
    el('Toggle').firstElementChild.classList.toggle('active', required);
    el('Status').textContent = status;
    el('Status').dataset.state = state;
    el('Test').textContent = isProvisioned ? text.test : text.recheck;
    el('Test').disabled = checking || checkingAvailability;
    el('DialogTitle').textContent = blocked ? text.paused : text.title;
    el('DialogStatus').textContent = status;
    el('Audience').textContent = gate.audience;
    el('Retry').textContent = blocked ? text.retry : text.test;
    el('Retry').disabled = checking || (!required && checkingAvailability);
    if (!required && !isProvisioned) el('Retry').textContent = text.recheck;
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
  el('Toggle').addEventListener('click', () => {
    if (el('Toggle').disabled) return;
    if (gate.required) disable();
    else gate.setRequired(true);
  });
  async function refreshAvailability() {
    checkingAvailability = true;
    render();
    await gate.checkProvisioning();
    checkingAvailability = false;
    render();
  }
  function testConnection() {
    if (gate.required || gate.provisioned) gate.retry();
    else void refreshAvailability();
  }
  el('Test').addEventListener('click', testConnection);
  el('Retry').addEventListener('click', testConnection);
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
  void refreshAvailability();
  openTestLink();
};
