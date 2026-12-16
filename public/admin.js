// 打开管理员登录
function openAdminLogin() {
  createAdminLoginModal();
  document.getElementById('adminLoginModal').classList.add('active');
}

// 创建管理员登录模态框
function createAdminLoginModal() {
  if (document.getElementById('adminLoginModal')) return;

  const adminLoginLabels = isChineseLanguage(appState.language)
      ? {
        title: '管理员登录',
        username: '管理员用户名或邮箱',
        usernameHint: '使用服务器配置的管理员账号，普通 RAI 账号不能直接用于管理后台。',
        password: '密码',
        totp: 'Authenticator 验证码',
        submit: '登录管理后台'
      }
    : {
        title: 'Admin Login',
        username: 'Admin username or email',
        usernameHint: 'Use the administrator account configured on the server. Regular RAI accounts do not grant admin access.',
        password: 'Password',
        totp: 'Authenticator code',
        submit: 'Log in to Admin'
      };
  const modal = document.createElement('div');
  modal.id = 'adminLoginModal';
  modal.className = 'admin-modal-overlay';
  modal.innerHTML = `
        <div class="admin-login-box">
          <div class="admin-login-header">
            <svg width="32" height="32" viewBox="0 0 24 24" fill="var(--color-saturn-yellow)">
              <path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z"/>
            </svg>
            <h2>${adminLoginLabels.title}</h2>
          </div>
          <form id="adminLoginForm" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-submit="handleAdminLogin(event)">
            <div class="admin-input-group">
              <label>${adminLoginLabels.username}</label>
              <input type="text" id="adminUsername" placeholder="${adminLoginLabels.username}" autocomplete="username" aria-describedby="adminUsernameHint" required>
              <small id="adminUsernameHint">${adminLoginLabels.usernameHint}</small>
            </div>
            <div class="admin-input-group">
              <label>${adminLoginLabels.password}</label>
              <input type="password" id="adminPassword" placeholder="••••••••" autocomplete="current-password" required>
            </div>
            <div class="admin-input-group">
              <label>${adminLoginLabels.totp}</label>
              <input type="text" id="adminTotpCode" inputmode="numeric" maxlength="6" placeholder="123456" autocomplete="one-time-code">
            </div>
            <div id="adminLoginError" class="admin-login-error"></div>
            <button type="submit" class="admin-login-btn">${adminLoginLabels.submit}</button>
          </form>
          <button class="admin-close-btn" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="closeAdminLogin()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </div>
      `;
  document.body.appendChild(modal);
}

// 关闭管理员登录
function closeAdminLogin() {
  const modal = document.getElementById('adminLoginModal');
  if (modal) modal.classList.remove('active');
}

// 处理管理员登录
async function handleAdminLogin(e) {
  e.preventDefault();
  const username = document.getElementById('adminUsername').value;
  const password = document.getElementById('adminPassword').value;
  const totpCode = normalizeTwoFactorCode(document.getElementById('adminTotpCode')?.value);
  const errorEl = document.getElementById('adminLoginError');

  try {
    const res = await fetch(`${API_BASE}/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, totpCode })
    });

    const data = await res.json();
    if (res.ok && data.success) {
      adminState.token = data.token;
      adminState.isLoggedIn = true;
      localStorage.setItem('adminToken', data.token);
      updateDeveloperOptionsUI();
      closeAdminLogin();
      openAdminPanel();
    } else {
      errorEl.textContent = localizeServerError(data.error, isChineseLanguage(appState.language) ? '登录失败' : 'Login failed');
    }
  } catch (err) {
    errorEl.textContent = i18nText('network-error', isChineseLanguage(appState.language) ? '网络错误，请重试' : 'Network error, please try again');
  }
}

// 打开管理面板
function openAdminPanel() {
  if (!adminState.isLoggedIn) {
    openAdminLogin();
    return;
  }
  createAdminPanel();
  document.getElementById('adminPanel').classList.add('active');
  loadAdminStats();
  loadAdminTokenUsage();
}

// 创建管理面板
function createAdminPanel() {
  if (document.getElementById('adminPanel')) return;

  const panel = document.createElement('div');
  panel.id = 'adminPanel';
  panel.className = 'admin-panel-overlay';
  panel.innerHTML = `
        <div class="admin-panel">
          <div class="admin-panel-header">
            <h1>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="var(--color-saturn-yellow)">
                <path d="M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z"/>
              </svg>
              RAI 管理后台
            </h1>
            <button class="admin-close-btn" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="closeAdminPanel()">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>

          <div class="admin-panel-tabs">
            <button class="admin-tab active" data-tab="stats" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="switchAdminTab('stats')">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zM9 17H7v-7h2v7zm4 0h-2V7h2v10zm4 0h-2v-4h2v4z"/></svg>
              <span>数据统计</span>
            </button>
            <button class="admin-tab" data-tab="users" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="switchAdminTab('users')">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>
              <span>用户管理</span>
            </button>
            <button class="admin-tab" data-tab="messages" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="switchAdminTab('messages')">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-2 12H6v-2h12v2zm0-3H6V9h12v2zm0-3H6V6h12v2z"/></svg>
              <span>消息浏览</span>
            </button>
            <button class="admin-tab" data-tab="feedback" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="switchAdminTab('feedback')">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M21 8h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2c0-1.1-.9-2-2-2zM1 9h4v12H1z"/></svg>
              <span>用户反馈</span>
            </button>
            <button class="admin-tab" data-tab="models" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="switchAdminTab('models')">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2 2 7l10 5 10-5-10-5Zm0 7.8L6.47 7 12 4.2 17.53 7 12 9.8ZM4 10.27l8 4 8-4V13l-8 4-8-4v-2.73Zm0 5 8 4 8-4V18l-8 4-8-4v-2.73Z"/></svg>
              <span>模型开关</span>
            </button>
            <button class="admin-tab" data-tab="limits" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="switchAdminTab('limits')">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 1 3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm1 6v5h4v2h-6V7h2z"/></svg>
              <span>限制风控</span>
            </button>
            <button class="admin-tab" data-tab="announcements" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="switchAdminTab('announcements')">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 8h-1V6c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v9l3-3h9c1.1 0 2-.9 2-2v-1h1v6l-2.5-2.5H7v1c0 .55.45 1 1 1h6l4 4V10c0-1.1-.9-2-1-2z"/></svg>
              <span>公告管理</span>
            </button>
            <button class="admin-tab" data-tab="broadcast" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="switchAdminTab('broadcast')">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2Zm0 4-8 5-8-5V6l8 5 8-5v2Z"/></svg>
              <span>邮件群发</span>
            </button>
            <button class="admin-tab" data-tab="sessions" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="switchAdminTab('sessions')">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-5 14H7v-2h7v2zm3-4H7v-2h10v2zm0-4H7V7h10v2z"/></svg>
              <span>会话管理</span>
            </button>
            <button class="admin-tab" data-tab="activity" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="switchAdminTab('activity')">用户操作日志</button>
          </div>

          <div class="admin-panel-content">
            <div id="adminActivityTab" class="admin-tab-content">
              <h3>用户操作日志 · 保留最近 30 天</h3>
              <p>时间精确到毫秒；客户端时间与服务器接收时间分别显示。包含账户、IP、环境、模型、技能及请求链路。</p>
              <div class="admin-toolbar">
                <input id="activityAccount" placeholder="用户名或邮箱" aria-label="用户名或邮箱">
                <input id="activitySession" placeholder="对话 ID" aria-label="对话 ID">
                <input id="activityRequest" placeholder="服务器请求 ID" aria-label="服务器请求 ID">
                <input id="activityFrom" type="datetime-local" step="0.001" aria-label="开始时间">
                <input id="activityTo" type="datetime-local" step="0.001" aria-label="结束时间">
                <label><input id="activityErrors" type="checkbox">只看错误</label>
                <button data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="loadAdminActivity()">查询</button>
              </div>
              <div id="adminActivityResults" aria-live="polite"></div>
              <button id="activityMore" hidden data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="loadAdminActivity(true)">更早的记录</button>
            </div>
            <div id="adminStatsTab" class="admin-tab-content active">
              <div class="admin-stats-grid" id="adminStatsGrid">
                <div class="admin-stat-card loading"><div class="admin-stat-skeleton"></div></div>
                <div class="admin-stat-card loading"><div class="admin-stat-skeleton"></div></div>
                <div class="admin-stat-card loading"><div class="admin-stat-skeleton"></div></div>
                <div class="admin-stat-card loading"><div class="admin-stat-skeleton"></div></div>
              </div>
                <div class="admin-chart-card admin-token-usage-card">
                  <h3>Token 用量 · 官方 Luna 额度</h3>
                  <div id="adminTokenUsage" aria-live="polite"></div>
                </div>
              <div class="admin-charts-row">
                <div class="admin-chart-card">
                  <h3>每日消息趋势 (最近30天)</h3>
                  <div id="adminDailyChart" class="admin-chart"></div>
                </div>
                <div class="admin-chart-card">
                  <h3>模型使用分布</h3>
                  <div id="adminModelChart" class="admin-chart"></div>
                </div>
              </div>
              <div class="admin-chart-card">
                <h3>活跃用户排行</h3>
                <div id="adminTopUsersChart" class="admin-chart"></div>
              </div>
            </div>

            <div id="adminUsersTab" class="admin-tab-content">
              <div id="adminUsersTable" class="admin-table-container"></div>
            </div>

            <div id="adminMessagesTab" class="admin-tab-content">
              <div class="admin-search-bar">
                <input type="text" id="adminMessageSearch" placeholder="搜索消息内容..." data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-keyup="if(event.key==='Enter')loadAdminMessages()">
                <button data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="loadAdminMessages()">搜索</button>
              </div>
              <div id="adminMessagesTable" class="admin-table-container"></div>
            </div>

            <div id="adminFeedbackTab" class="admin-tab-content">
              <div class="admin-search-bar admin-feedback-filters">
                <select id="adminFeedbackRating" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-change="loadAdminFeedback()">
                  <option value="">全部反馈</option>
                  <option value="up">点赞</option>
                  <option value="down">倒赞</option>
                </select>
                <input type="text" id="adminFeedbackSearch" placeholder="搜索反馈/回复/用户..." data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-keyup="if(event.key==='Enter')loadAdminFeedback()">
                <button data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="loadAdminFeedback()">搜索</button>
              </div>
              <div id="adminFeedbackTable" class="admin-table-container"></div>
            </div>

            <div id="adminModelsTab" class="admin-tab-content">
              <div id="adminModelsPanel" class="admin-table-container"></div>
            </div>

            <div id="adminLimitsTab" class="admin-tab-content">
              <div id="adminLimitsPanel" class="admin-table-container"></div>
            </div>

            <div id="adminAnnouncementsTab" class="admin-tab-content">
              <div id="adminAnnouncementsPanel" class="admin-table-container"></div>
            </div>

            <div id="adminBroadcastTab" class="admin-tab-content">
              <div id="adminBroadcastPanel" class="admin-table-container"></div>
            </div>

            <div id="adminSessionsTab" class="admin-tab-content">
              <div id="adminSessionsTable" class="admin-table-container"></div>
            </div>
          </div>
        </div>
      `;
  document.body.appendChild(panel);
}

// 关闭管理面板
function closeAdminPanel() {
  const panel = document.getElementById('adminPanel');
  if (panel) panel.classList.remove('active');
}

// 切换标签页
function switchAdminTab(tab) {
  adminState.currentTab = tab;
  document.querySelectorAll('.admin-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.admin-tab-content').forEach(c => c.classList.remove('active'));
  document.querySelector(`.admin-tab[data-tab="${tab}"]`).classList.add('active');
  document.getElementById(`admin${tab.charAt(0).toUpperCase() + tab.slice(1)}Tab`).classList.add('active');

  // 加载对应数据
  if (tab === 'stats') loadAdminStats();
  else if (tab === 'users') loadAdminUsers();
  else if (tab === 'messages') loadAdminMessages();
  else if (tab === 'feedback') loadAdminFeedback();
  else if (tab === 'models') loadAdminModels();
  else if (tab === 'limits') loadAdminLimits();
  else if (tab === 'announcements') loadAdminAnnouncements();
  else if (tab === 'broadcast') renderAdminBroadcastPanel();
  else if (tab === 'sessions') loadAdminSessions();
  else if (tab === 'activity') loadAdminActivity();
}

let activityBefore = null;
async function loadAdminActivity(more = false) {
  const container = document.getElementById('adminActivityResults');
  if (!container || !adminState.isLoggedIn) return;
  const query = new URLSearchParams();
  for (const [field, key] of [['activityAccount','account'],['activitySession','sessionId'],['activityRequest','requestId'],['activityFrom','from'],['activityTo','to']]) {
    const value = document.getElementById(field).value.trim();
    if (value) query.set(key, key === 'from' || key === 'to' ? new Date(value).toISOString() : value);
  }
  if (document.getElementById('activityErrors').checked) query.set('errorsOnly','true');
  if (more && activityBefore) query.set('before', activityBefore);
  try {
    const response = await fetch(`${API_BASE}/admin/user-activity?${query}`, { headers: { 'X-Admin-Token': adminState.token } });
    if (!response.ok) throw new Error('activity_unavailable');
    const data = await response.json();
    if (!more) container.replaceChildren();
    if (!data.events.length && !more) container.textContent = '没有匹配的日志。此版本发布后的操作才会被记录。';
    for (const event of data.events) {
      const details = document.createElement('details'), summary = document.createElement('summary'), pre = document.createElement('pre');
      summary.textContent = `${new Date(event.timeMs).toISOString()} · ${event.username} (${event.userId}) · ${event.source} · ${event.kind}/${event.action} · ${event.control || event.stage || ''} · ${event.sessionId || '无对话'}`;
      pre.textContent = JSON.stringify(event, null, 2); details.append(summary, pre); container.append(details);
    }
    activityBefore = data.nextBefore;
    document.getElementById('activityMore').hidden = !activityBefore;
  } catch (_) { if (!more) container.textContent = '日志查询失败，请重试。'; }
}

// 加载统计数据
async function loadAdminTokenUsage() {
  const container = document.getElementById('adminTokenUsage');
  if (!container || !adminState.isLoggedIn) return;
  try {
    const response = await fetch(`${API_BASE}/admin/token-usage`, { headers: { 'X-Admin-Token': adminState.token } });
    if (!response.ok) throw new Error('token_usage_unavailable');
    const data = await response.json(), quota = data.official;
    const number = value => Number(value || 0).toLocaleString();
    container.replaceChildren();
    const lines = [
      `官方 Luna：${data.officialConfigured ? '已配置' : '未配置'}；每日输入＋输出总额 ${number(quota.limit)}，保留 ${number(quota.safetyMargin)}。`,
      `今日已用／预留 ${number(quota.usedOrReserved)}；可安排 ${number(quota.remaining)}；UTC 00:00（北京时间 08:00）重置。`,
      data.averageDailyTokens === null ? '日均 Token：等待完整统计日。历史 Token 未保存，无法追溯精确值。'
        : `最近 ${data.completeDays} 个完整统计日日均 ${number(data.averageDailyTokens)} Token；未完整计量请求 ${number(data.unmeasuredCalls)}。`,
      '额度涵盖 RAI 已计量请求。组织中其他应用共享同一免费池时，应在服务端配置外部用量预留。',
      '缓存读取和写入仅显示上游实际回传的 Token；未回传不记为 0。命中率只计算已回传缓存统计的输入。免费池额度仍按输入＋输出计算，不扣除缓存读取量。'
    ];
    for (const line of lines) { const paragraph = document.createElement('p'); paragraph.textContent = line; container.appendChild(paragraph); }
    const table = document.createElement('table'); table.className = 'admin-table';
    for (const values of [['UTC 日期', '服务／模型', '输入', '输出', '缓存读取', '缓存写入', '已测输入命中率', '计量请求'], ...(data.daily || []).slice(0, 60).map(row =>
      [row.day, `${row.provider} / ${row.model}`, number(row.input_tokens), number(row.output_tokens),
        row.cache_measured_calls ? `${number(row.cached_tokens)}（${row.cache_measured_calls}/${row.calls}）` : '未回传',
        row.cache_write_measured_calls ? `${number(row.cache_write_tokens)}（${row.cache_write_measured_calls}/${row.calls}）` : '未回传',
        row.cache_measured_input_tokens ? `${(100 * row.cached_tokens / row.cache_measured_input_tokens).toFixed(1)}%` : '—', `${row.measured_calls}/${row.calls}`])]) {
      const row = document.createElement('tr');
      for (const value of values) { const cell = document.createElement('td'); cell.textContent = value; row.appendChild(cell); }
      table.appendChild(row);
    }
    container.appendChild(table);
  } catch (_) { container.textContent = 'Token 用量暂时无法加载。'; }
}

async function loadAdminStats() {
  try {
    const res = await fetch(`${API_BASE}/admin/stats`, {
      headers: { 'X-Admin-Token': adminState.token }
    });
    const data = await res.json();

    // 更新统计卡片
    document.getElementById('adminStatsGrid').innerHTML = `
          <div class="admin-stat-card">
            <div class="admin-stat-icon users">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5z"/></svg>
            </div>
            <div class="admin-stat-info">
              <div class="admin-stat-value">${data.totalUsers || 0}</div>
              <div class="admin-stat-label">总用户数</div>
            </div>
          </div>
          <div class="admin-stat-card">
            <div class="admin-stat-icon sessions">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-5 14H7v-2h7v2zm3-4H7v-2h10v2zm0-4H7V7h10v2z"/></svg>
            </div>
            <div class="admin-stat-info">
              <div class="admin-stat-value">${data.totalSessions || 0}</div>
              <div class="admin-stat-label">总会话数</div>
            </div>
          </div>
          <div class="admin-stat-card">
            <div class="admin-stat-icon messages">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-2 12H6v-2h12v2zm0-3H6V9h12v2zm0-3H6V6h12v2z"/></svg>
            </div>
            <div class="admin-stat-info">
              <div class="admin-stat-value">${data.totalMessages || 0}</div>
              <div class="admin-stat-label">总消息数</div>
            </div>
          </div>
          <div class="admin-stat-card">
            <div class="admin-stat-icon today">
              <svg viewBox="0 0 24 24" fill="currentColor"><path d="M11.99 2C6.47 2 2 6.48 2 12s4.47 10 9.99 10C17.52 22 22 17.52 22 12S17.52 2 11.99 2zM12 20c-4.42 0-8-3.58-8-8s3.58-8 8-8 8 3.58 8 8-3.58 8-8 8zm.5-13H11v6l5.25 3.15.75-1.23-4.5-2.67z"/></svg>
            </div>
            <div class="admin-stat-info">
              <div class="admin-stat-value">${data.todayMessages || 0}</div>
              <div class="admin-stat-label">今日消息</div>
            </div>
          </div>
        `;

    // 绘制每日趋势图
    renderDailyChart(data.dailyStats || []);

    // 绘制模型使用分布
    renderModelChart(data.modelUsage || []);

    // 绘制活跃用户排行
    renderTopUsersChart(data.topUsers || []);

  } catch (err) {
    console.error('加载统计数据失败:', err);
  }
}

// 绘制每日趋势图（简单条形图）
function renderDailyChart(dailyStats) {
  const container = document.getElementById('adminDailyChart');
  if (!dailyStats.length) {
    container.innerHTML = `<div class="admin-no-data">${isChineseLanguage(appState.language) ? '暂无数据' : 'No data'}</div>`;
    return;
  }

  const maxMessages = Math.max(...dailyStats.map(d => d.messages), 1);
  let html = '<div class="admin-bar-chart">';
  dailyStats.slice(-14).forEach(day => {
    const height = (day.messages / maxMessages) * 100;
    const date = day.date.slice(5); // MM-DD
    html += `
          <div class="admin-bar-item">
            <div class="admin-bar" style="height: ${height}%" title="${day.date}: ${day.messages} ${isChineseLanguage(appState.language) ? '条' : 'messages'}"></div>
            <span class="admin-bar-label">${date}</span>
          </div>
        `;
  });
  html += '</div>';
  container.innerHTML = html;
}

// 绘制模型使用分布
function renderModelChart(modelUsage) {
  const container = document.getElementById('adminModelChart');
  if (!modelUsage.length) {
    container.innerHTML = `<div class="admin-no-data">${isChineseLanguage(appState.language) ? '暂无数据' : 'No data'}</div>`;
    return;
  }

  const total = modelUsage.reduce((sum, m) => sum + m.count, 0);
  const colors = ['#f5d547', '#4CAF50', '#2196F3', '#9C27B0', '#FF5722', '#00BCD4', '#FF9800'];

  let html = '<div class="admin-model-list">';
  modelUsage.slice(0, 7).forEach((model, i) => {
    const percent = ((model.count / total) * 100).toFixed(1);
    const color = colors[i % colors.length];
    html += `
          <div class="admin-model-item">
            <div class="admin-model-bar-bg">
              <div class="admin-model-bar" style="width: ${percent}%; background: ${color}"></div>
            </div>
            <span class="admin-model-name">${escapeHtml(model.model || (isChineseLanguage(appState.language) ? '未知' : 'Unknown'))}</span>
            <span class="admin-model-count">${model.count} (${percent}%)</span>
          </div>
        `;
  });
  html += '</div>';
  container.innerHTML = html;
}

// 绘制活跃用户排行
function renderTopUsersChart(topUsers) {
  const container = document.getElementById('adminTopUsersChart');
  if (!topUsers.length) {
    container.innerHTML = `<div class="admin-no-data">${isChineseLanguage(appState.language) ? '暂无数据' : 'No data'}</div>`;
    return;
  }

  const maxCount = Math.max(...topUsers.map(u => u.messageCount), 1);
  let html = '<div class="admin-top-users-list">';
  topUsers.forEach((user, i) => {
    const width = (user.messageCount / maxCount) * 100;
    html += `
          <div class="admin-top-user-item">
            <span class="admin-top-user-rank">#${i + 1}</span>
            <span class="admin-top-user-name">${escapeHtml(getAdminDisplayName(user))}</span>
            <div class="admin-top-user-bar-bg">
              <div class="admin-top-user-bar" style="width: ${width}%"></div>
            </div>
            <span class="admin-top-user-count">${user.messageCount}</span>
          </div>
        `;
  });
  html += '</div>';
  container.innerHTML = html;
}

function getAdminRecordId(record = {}) {
  return record.id ?? record.user_id ?? record.userId ?? '';
}

function isUnsafeAdminDisplayText(value) {
  const text = String(value || '').trim();
  return /[<>]/.test(text) || /(?:style\s*=|on\w+\s*=|javascript:|<\/?[a-z][\s>/])/i.test(text);
}

function getAdminDisplayName(record = {}, fallback = '') {
  const id = getAdminRecordId(record);
  const raw = String(record.username || record.email || record.user_email || fallback || '').trim();
  const idFallback = id ? `${isChineseLanguage(appState.language) ? '用户' : 'User'} #${id}` : (fallback || (isChineseLanguage(appState.language) ? '未知用户' : 'Unknown user'));
  if (!raw || isUnsafeAdminDisplayText(raw)) return idFallback;
  const normalized = raw.replace(/\s+/g, ' ');
  return normalized.length > 80 ? `${normalized.slice(0, 77)}...` : normalized;
}

// 加载用户列表
async function loadAdminUsers() {
  try {
    const res = await fetch(`${API_BASE}/admin/users`, {
      headers: { 'X-Admin-Token': adminState.token }
    });
    const data = await res.json();

    let html = `
          <table class="admin-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>邮箱</th>
                <th>用户名</th>
                <th>会员</th>
                <th>点数</th>
                <th>消息数</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
        `;

    (data.users || []).forEach(user => {
      const membershipBadge = getMembershipBadge(user.membership);
      const totalPoints = (user.points || 0) + (user.purchased_points || 0);
      const safeUsername = getAdminDisplayName({ id: user.id, username: user.username }, '-');
      html += `
            <tr data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="openUserDetailModal(${user.id})" style="cursor:pointer" title="点击查看用户详情">
              <td>${user.id}</td>
              <td>${escapeHtml(user.email || '-')}</td>
              <td>${escapeHtml(safeUsername)}</td>
              <td>${membershipBadge}</td>
              <td>${totalPoints} </td>
              <td>${user.messageCount || 0}</td>
              <td>
                <button class="admin-action-btn view" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="event.stopPropagation();openUserDetailModal(${user.id})">查看</button>
                <button class="admin-action-btn view" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="event.stopPropagation();openMembershipEditor(${user.id}, '${user.membership || 'free'}')">会员</button>
                <button class="admin-action-btn view" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="event.stopPropagation();openPointsEditor(${user.id})">点数</button>
                <button class="admin-action-btn view" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="event.stopPropagation();openAdminPasswordEditor(${user.id})">改密</button>
                <button class="admin-action-btn delete" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="event.stopPropagation();deleteUser(${user.id})">删除</button>
              </td>
            </tr>
          `;
    });

    html += '</tbody></table>';
    document.getElementById('adminUsersTable').innerHTML = html;

  } catch (err) {
    console.error('加载用户列表失败:', err);
  }
}

// 获取会员等级徽章
function getMembershipBadge(membership) {
  switch (membership) {
    case 'Pro': return '<span class="membership-badge pro">Pro</span>';
    case 'MAX': return '<span class="membership-badge max">MAX</span>';
    default: return '<span class="membership-badge free">free</span>';
  }
}

// 打开会员编辑器
function openMembershipEditor(userId, currentMembership) {
  const level = prompt(`设置用户 #${userId} 的会员等级:\n\n输入: free / Pro / MAX`, currentMembership);
  if (!level || !['free', 'Pro', 'MAX'].includes(level)) return;

  let months = 0;
  if (level !== 'free') {
    months = parseInt(prompt('设置会员时长（月数）:', '1')) || 1;
  }

  setUserMembership(userId, level, months);
}

// 设置用户会员
async function setUserMembership(userId, membership, months) {
  try {
    const res = await fetch(`${API_BASE}/admin/users/${userId}/membership`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': adminState.token
      },
      body: JSON.stringify({ membership, months })
    });
    if (res.ok) {
      alert(`成功设置用户 #${userId} 为 ${membership}，时长 ${months} 个月`);
      loadAdminUsers();
    } else {
      const err = await res.json();
      alert((isChineseLanguage(appState.language) ? '设置失败: ' : 'Update failed: ') + localizeServerError(err.error, isChineseLanguage(appState.language) ? '未知错误' : 'Unknown error'));
    }
  } catch (e) {
    alert(i18nText('network-error', isChineseLanguage(appState.language) ? '网络错误' : 'Network error'));
  }
}

// 打开点数编辑器
function openPointsEditor(userId) {
  const points = parseInt(prompt(`给用户 #${userId} 添加点数:\n\n输入正数添加，负数扣减`, '100'));
  if (isNaN(points)) return;

  const type = confirm(isChineseLanguage(appState.language)
    ? '是购买点数(2年有效)？\n\n确定 = 购买点数\n取消 = 每日点数'
    : 'Use purchased points with a 2-year validity?\n\nOK = purchased points\nCancel = daily points') ? 'purchased' : 'daily';

  addUserPoints(userId, points, type);
}

// 添加用户点数
async function addUserPoints(userId, points, type) {
  try {
    const res = await fetch(`${API_BASE}/admin/users/${userId}/points`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': adminState.token
      },
      body: JSON.stringify({ points, type, expireYears: type === 'purchased' ? 2 : 0 })
    });
    if (res.ok) {
      alert(`成功给用户 #${userId} 添加 ${points} ${type === 'purchased' ? '购买' : '每日'}点数`);
      loadAdminUsers();
    } else {
      const err = await res.json();
      alert((isChineseLanguage(appState.language) ? '添加失败: ' : 'Add failed: ') + localizeServerError(err.error, isChineseLanguage(appState.language) ? '未知错误' : 'Unknown error'));
    }
  } catch (e) {
    alert(i18nText('network-error', isChineseLanguage(appState.language) ? '网络错误' : 'Network error'));
  }
}

function openAdminPasswordEditor(userId, userLabel = '') {
  const isZh = isChineseLanguage(appState.language);
  let modal = document.getElementById('adminPasswordModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'adminPasswordModal';
    modal.className = 'admin-modal-overlay admin-password-modal';
    document.body.appendChild(modal);
  }

  modal.innerHTML = `
    <div class="admin-password-box">
      <button class="admin-close-btn" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="closeAdminPasswordEditor()" aria-label="${isZh ? '关闭' : 'Close'}">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
      <div class="admin-password-header">
        <h3>${isZh ? '更改用户密码' : 'Change User Password'}</h3>
        <p>${escapeHtml(userLabel || `${isZh ? '用户' : 'User'} #${userId}`)}</p>
      </div>
      <div class="admin-input-group">
        <label for="adminNewUserPassword">${isZh ? '新密码' : 'New password'}</label>
        <input type="password" id="adminNewUserPassword" maxlength="128" autocomplete="new-password" placeholder="${isZh ? '至少 8 位字符' : 'At least 8 characters'}">
      </div>
      <div class="admin-input-group">
        <label for="adminConfirmUserPassword">${isZh ? '确认新密码' : 'Confirm password'}</label>
        <input type="password" id="adminConfirmUserPassword" maxlength="128" autocomplete="new-password" placeholder="${isZh ? '再次输入新密码' : 'Enter it again'}">
      </div>
      <div class="admin-password-error" id="adminPasswordError"></div>
      <button class="admin-login-btn" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="saveAdminUserPassword(${userId})">${isZh ? '保存新密码' : 'Save password'}</button>
    </div>
  `;
  modal.classList.add('active');
  modal.querySelector('#adminNewUserPassword')?.focus();
}

function closeAdminPasswordEditor() {
  document.getElementById('adminPasswordModal')?.classList.remove('active');
}

async function saveAdminUserPassword(userId) {
  const isZh = isChineseLanguage(appState.language);
  const passwordInput = document.getElementById('adminNewUserPassword');
  const confirmInput = document.getElementById('adminConfirmUserPassword');
  const errorEl = document.getElementById('adminPasswordError');
  const newPassword = passwordInput?.value || '';
  const confirmPassword = confirmInput?.value || '';
  const setError = (message) => {
    if (errorEl) errorEl.textContent = message;
  };

  if (newPassword.length < USER_PASSWORD_MIN_LENGTH) {
    setError(isZh ? '新密码至少需要 8 位字符' : 'New password must be at least 8 characters');
    return;
  }
  if (newPassword !== confirmPassword) {
    setError(isZh ? '两次输入的新密码不一致' : 'The new passwords do not match');
    return;
  }

  try {
    const res = await fetch(`${API_BASE}/admin/users/${userId}/password`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': adminState.token
      },
      body: JSON.stringify({ newPassword })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'update_failed');
    closeAdminPasswordEditor();
    showToast(isZh ? `用户 #${userId} 密码已更新` : `Password updated for user #${userId}`);
  } catch (error) {
    setError(localizeServerError(error.message, isZh ? '更改密码失败' : 'Password update failed'));
  }
}

// 查看用户消息


// 删除用户
async function deleteUser(userId) {
  if (!confirm(`确定要删除用户 #${userId} 及其所有数据吗？此操作不可撤销！`)) return;

  try {
    const res = await fetch(`${API_BASE}/admin/users/${userId}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Token': adminState.token }
    });
    if (res.ok) {
      loadAdminUsers();
    } else {
      alert(isChineseLanguage(appState.language) ? '删除失败' : 'Delete failed');
    }
  } catch (err) {
    alert(i18nText('network-error', isChineseLanguage(appState.language) ? '网络错误' : 'Network error'));
  }
}

// 加载消息列表
async function loadAdminMessages() {
  const search = document.getElementById('adminMessageSearch')?.value || '';
  try {
    const res = await fetch(`${API_BASE}/admin/messages?search=${encodeURIComponent(search)}`, {
      headers: { 'X-Admin-Token': adminState.token }
    });
    const data = await res.json();

    let html = `
          <table class="admin-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>用户</th>
                <th>角色</th>
                <th>内容</th>
                <th>模型</th>
                <th>时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
        `;

    (data.messages || []).forEach(msg => {
      const content = (msg.content || '').substring(0, 80) + (msg.content?.length > 80 ? '...' : '');
      html += `
            <tr>
              <td>${msg.id}</td>
              <td>${escapeHtml(getAdminDisplayName(msg, '-'))}</td>
              <td>${msg.role === 'user' ? '' : ''}</td>
              <td class="admin-msg-content">${escapeHtml(content)}</td>
              <td>${escapeHtml(msg.model || '-')}</td>
              <td>${formatDate(msg.created_at)}</td>
              <td><button class="admin-action-btn delete" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="deleteAdminMessage(${msg.id})">删除</button></td>
            </tr>
          `;
    });

    html += '</tbody></table>';
    document.getElementById('adminMessagesTable').innerHTML = html;

  } catch (err) {
    console.error('加载消息列表失败:', err);
  }
}

// 删除消息
async function loadAdminFeedback() {
  const rating = document.getElementById('adminFeedbackRating')?.value || '';
  const search = document.getElementById('adminFeedbackSearch')?.value || '';
  const table = document.getElementById('adminFeedbackTable');
  if (!table) return;

  try {
    table.innerHTML = `<div class="admin-loading">${isChineseLanguage(appState.language) ? '加载反馈中...' : 'Loading feedback...'}</div>`;
    const params = new URLSearchParams();
    if (rating) params.set('rating', rating);
    if (search) params.set('search', search);
    const res = await fetch(`${API_BASE}/admin/feedback?${params.toString()}`, {
      headers: { 'X-Admin-Token': adminState.token }
    });
    const data = await res.json();

    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    const rows = data.feedback || [];
    if (!rows.length) {
      table.innerHTML = `<div class="admin-empty-state">${isChineseLanguage(appState.language) ? '暂无用户反馈' : 'No user feedback'}</div>`;
      return;
    }

    let html = `
      <table class="admin-table admin-feedback-table">
        <thead>
          <tr>
            <th>ID</th>
            <th>类型</th>
            <th>用户</th>
            <th>反馈</th>
            <th>AI回复</th>
            <th>会话</th>
            <th>模型</th>
            <th>时间</th>
          </tr>
        </thead>
        <tbody>
    `;

    rows.forEach((item) => {
      const isPositive = item.rating === 'up';
      const comment = item.comment || '-';
      const messageContent = item.message_content || '';
      const messagePreview = messageContent.substring(0, 180) + (messageContent.length > 180 ? '...' : '');
      html += `
        <tr>
          <td>${item.id}</td>
          <td><span class="feedback-rating-badge ${isPositive ? 'positive' : 'negative'}">${isPositive ? (isChineseLanguage(appState.language) ? '点赞' : 'Positive') : (isChineseLanguage(appState.language) ? '倒赞' : 'Negative')}</span></td>
          <td>${escapeHtml(getAdminDisplayName(item, `#${item.user_id}`))}</td>
          <td class="admin-feedback-comment">${escapeHtml(comment)}</td>
          <td class="admin-msg-content">${escapeHtml(messagePreview)}</td>
          <td class="admin-session-id" title="${escapeHtml(item.session_id || '')}">${escapeHtml(item.session_title || item.session_id || '-')}</td>
          <td>${escapeHtml(item.message_model || '-')}</td>
          <td>${formatDate(item.updated_at || item.created_at)}</td>
        </tr>
      `;
    });

    html += '</tbody></table>';
    table.innerHTML = html;
  } catch (err) {
    console.error('加载用户反馈失败:', err);
    table.innerHTML = `<div class="admin-error">${isChineseLanguage(appState.language) ? '加载反馈失败：' : 'Failed to load feedback: '}${escapeHtml(err.message || 'unknown')}</div>`;
  }
}

let adminModelsCache = [];

async function loadAdminModels() {
  const container = document.getElementById('adminModelsPanel');
  if (!container) return;
  container.textContent = isChineseLanguage(appState.language) ? '加载模型中…' : 'Loading models…';
  try {
    const res = await fetch(`${API_BASE}/admin/models`, { headers: { 'X-Admin-Token': adminState.token } });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Load failed');
    adminModelsCache = Array.isArray(data.models) ? data.models : [];
    const zh = isChineseLanguage(appState.language);
    container.innerHTML = `
      <div class="admin-model-switch-list">
        <p class="admin-model-switch-note">${zh ? '关闭模型后会从用户列表隐藏。内置模型可关闭，自定义模型可删除。' : 'Disabled models disappear from user menus. Built-in models can be disabled; custom models can be deleted.'}</p>
        ${adminModelsCache.map((model, index) => `
          <div class="admin-model-switch-item">
            <div><div class="admin-model-switch-name">${escapeHtml(model.name || model.id)}</div>
              <div class="admin-model-switch-meta">${escapeHtml(model.id)} · ${escapeHtml(model.provider || '')} · ${model.builtin ? (zh ? '内置' : 'Built in') : (zh ? '自定义' : 'Custom')}</div></div>
            <div class="admin-model-actions">
              <label class="admin-switch"><input type="checkbox" aria-label="${escapeHtml(model.name || model.id)}" ${model.enabled ? 'checked' : ''} data-admin-model-toggle="${index}"><span></span></label>
              ${model.builtin ? '' : `<button type="button" data-admin-model-delete="${index}">${zh ? '删除' : 'Delete'}</button>`}
            </div>
          </div>`).join('')}
      </div>
      <form id="adminModelCreateForm" class="admin-model-create-form">
        <h4>${zh ? '添加自定义模型' : 'Add a custom model'}</h4>
        <div class="admin-limits-grid">
          <label class="admin-limit-field"><span>Model ID</span><input name="id" required maxlength="160" autocomplete="off"></label>
          <label class="admin-limit-field"><span>${zh ? '显示名称' : 'Display name'}</span><input name="name" required maxlength="120"></label>
          <label class="admin-limit-field"><span>${zh ? '服务商' : 'Provider'}</span><select name="provider"><option value="rai_gpt_gateway">GPT gateway</option><option value="rai_fast_gateway">Fast gateway</option><option value="deepseek">DeepSeek</option></select></label>
          <label class="admin-limit-field"><span>${zh ? '上下文窗口' : 'Context window'}</span><input type="number" name="contextWindow" min="1000" max="2000000" value="272000" required></label>
          <label class="admin-limit-field"><span>${zh ? '自动压缩阈值' : 'Compression threshold'}</span><input type="number" name="compressionThreshold" min="1000" max="2000000" value="258000" required></label>
          <label class="admin-limit-field"><span>${zh ? '每次积分' : 'Points per turn'}</span><input type="number" name="pointCost" min="0" max="10000" value="5" required></label>
          ${['free','pro','max'].map(tier => `<label class="admin-limit-field"><span>${tier.toUpperCase()} ${zh ? '每日次数' : 'daily turns'}</span><input type="number" name="limit_${tier}" min="0" max="1000000" value="0" required></label>`).join('')}
        </div>
        <div class="admin-model-capabilities">
          <label><input type="checkbox" name="vision"> ${zh ? '支持图片' : 'Vision'}</label>
          <label><input type="checkbox" name="supportsThinking" checked> ${zh ? '支持思考' : 'Thinking'}</label>
          <label><input type="checkbox" name="canDisableThinking"> ${zh ? '允许关闭思考' : 'Thinking can be disabled'}</label>
          <label>${zh ? '支持档位' : 'Thinking levels'} <input name="thinkingProfiles" value="auto,low,medium,high,xhigh,max"></label>
        </div>
        <button type="submit">${zh ? '添加模型' : 'Add model'}</button><p role="status" id="adminModelFormStatus"></p>
      </form>`;
    container.querySelectorAll('[data-admin-model-toggle]').forEach(input => input.addEventListener('change', () => toggleAdminModel(adminModelsCache[Number(input.dataset.adminModelToggle)].id, input.checked, input)));
    container.querySelectorAll('[data-admin-model-delete]').forEach(button => button.addEventListener('click', () => deleteAdminCustomModel(adminModelsCache[Number(button.dataset.adminModelDelete)].id)));
    container.querySelector('#adminModelCreateForm').addEventListener('submit', submitAdminCustomModel);
  } catch (error) { container.textContent = (isChineseLanguage(appState.language) ? '加载模型失败：' : 'Failed to load models: ') + error.message; }
}

async function submitAdminCustomModel(event) {
  event.preventDefault();
  const form = event.currentTarget, fields = new FormData(form);
  const get = name => String(fields.get(name) || '').trim();
  const payload = { id: get('id'), name: get('name'), provider: get('provider'), enabled: true,
    vision: fields.has('vision'), supportsThinking: fields.has('supportsThinking'), canDisableThinking: fields.has('canDisableThinking'),
    thinkingProfiles: get('thinkingProfiles').split(',').map(value => value.trim()).filter(Boolean),
    contextWindow: Number(get('contextWindow')), compressionThreshold: Number(get('compressionThreshold')), pointCost: Number(get('pointCost')),
    limits: Object.fromEntries(['free','pro','max'].map(tier => [tier, Number(get('limit_' + tier))])) };
  const status = form.querySelector('[role="status"]');
  const button = form.querySelector('[type="submit"]'); button.disabled = true;
  try {
    const response = await fetch(`${API_BASE}/admin/models`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Token': adminState.token }, body: JSON.stringify(payload) });
    const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Save failed');
    await fetchModelAvailability(); await loadAdminModels();
    showToast(isChineseLanguage(appState.language) ? '模型已添加' : 'Model added');
  } catch (error) { status.textContent = error.message; button.disabled = false; }
}

async function deleteAdminCustomModel(modelId) {
  if (!confirm(isChineseLanguage(appState.language) ? '删除这个自定义模型？' : 'Delete this custom model?')) return;
  try {
    const response = await fetch(`${API_BASE}/admin/models/${encodeURIComponent(modelId)}`, { method: 'DELETE', headers: { 'X-Admin-Token': adminState.token } });
    const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Delete failed');
    await fetchModelAvailability(); await loadAdminModels();
  } catch (error) { alert(error.message); }
}

async function toggleAdminModel(modelId, enabled, inputEl) {
  if (inputEl) inputEl.disabled = true;
  try {
    const res = await fetch(`${API_BASE}/admin/models/${encodeURIComponent(modelId)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': adminState.token
      },
      body: JSON.stringify({ enabled })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '更新失败');
    await fetchModelAvailability();
    loadAdminModels();
  } catch (err) {
    if (inputEl) {
      inputEl.checked = !enabled;
      inputEl.disabled = false;
    }
    alert((isChineseLanguage(appState.language) ? '更新模型开关失败: ' : 'Model switch update failed: ') + (err.message || (isChineseLanguage(appState.language) ? '未知错误' : 'Unknown error')));
  }
}

async function loadAdminLimits() {
  const container = document.getElementById('adminLimitsPanel');
  if (!container) return;
  container.innerHTML = `<div class="admin-loading">加载限制配置中...</div>`;

  try {
    const res = await fetch(`${API_BASE}/admin/runtime-settings`, {
      headers: { 'X-Admin-Token': adminState.token }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '加载失败');
    const s = data.settings || {};

    const numberField = (key, label, min, max, suffix = '') => `
      <label class="admin-limit-field">
        <span>${label}</span>
        <input type="number" min="${min}" max="${max}" step="1" data-admin-limit="${key}" value="${Number(s[key] ?? 0)}">
        ${suffix ? `<small>${suffix}</small>` : ''}
      </label>
    `;
    const switchField = (key, label) => `
      <label class="admin-limit-switch">
        <span>${label}</span>
        <input type="checkbox" data-admin-limit="${key}" ${Number(s[key] || 0) === 1 ? 'checked' : ''}>
      </label>
    `;

    const routingCandidates = Object.entries(MODELS)
      .filter(([id, m]) => id !== 'auto' && !m.imageGeneration && !isModelDisabledByAdmin(id))
      .map(([id, m]) => ({ id, name: escapeHtml((m.displayName && m.displayName[appState.language]) || m.name || id) }));
    const visionCandidates = routingCandidates.filter((m) => MODELS[m.id]?.supportsVision === true);
    const selectionExplanationModelIds = new Set([
      'deepseek-flash-siliconflow', 'deepseek-v4.1-flash',
      'gemini-3.6-flash-low', 'kimi-k2.6',
      'qwen3.6-35b-a3b', 'nemotron-3-ultra'
    ]);
    const selectionExplanationCandidates = [
      { id: 'deepseek-flash-siliconflow', name: 'DeepSeek V4.1 Flash（硅基流动）' },
      ...routingCandidates.filter((model) => selectionExplanationModelIds.has(model.id))
    ].filter((model, index, list) => list.findIndex((candidate) => candidate.id === model.id) === index);
    const modelSelectField = (key, label, candidates, current, hint = '') => {
      const matched = candidates.find((m) => m.id === current);
      const placeholder = matched ? '' : `<option value="" selected>${escapeHtml(current || '') || '（当前值不可用）'}</option>`;
      return `
        <label class="admin-limit-field admin-model-select-field">
          <span>${label}</span>
          <select data-admin-limit="${key}">
            ${placeholder}${candidates.map((m) => `<option value="${m.id}" ${m.id === current ? 'selected' : ''}>${m.name}</option>`).join('')}
          </select>
          ${hint ? `<small>${hint}</small>` : ''}
        </label>
      `;
    };
    const profileSelectField = (key, label, modelId, current, fallback) => {
      const model = MODELS[modelId] || {};
      const profiles = [...(model.canDisableThinking !== false ? ['none'] : []), ...(model.thinkingProfiles || REASONING_PROFILE_ORDER)];
      const chosen = profiles.includes(current) ? current : fallback;
      return `<label class="admin-limit-field"><span>${label}</span><select data-admin-limit="${key}">${profiles.map(profile => `<option value="${escapeHtml(profile)}" ${profile === chosen ? 'selected' : ''}>${escapeHtml(profile === 'none' ? (isChineseLanguage(appState.language) ? '关闭' : 'Off') : i18nText('reasoning-' + profile, profile))}</option>`).join('')}</select></label>`;
    };

    container.innerHTML = `
      <div class="admin-limits-panel">
        <div class="admin-model-switch-note">这里的配置会立即影响后端运行限制；填 0 表示关闭对应窗口额度。</div>
        <div class="admin-limits-section">
          <h4>模型路由</h4>
          <div class="admin-limits-grid admin-model-routing-grid">
            ${modelSelectField('smart_default_model', '智能模式默认模型', routingCandidates, s.smart_default_model || 'gpt-6-luna')}
            ${profileSelectField('smart_reasoning_profile', '智能模式思考等级', s.smart_default_model || 'gpt-6-luna', s.smart_reasoning_profile, 'none')}
            ${modelSelectField('fast_default_model', '关闭思考时默认模型', routingCandidates, s.fast_default_model || 'gpt-6-luna')}
            ${profileSelectField('fast_reasoning_profile', '关闭思考时等级', s.fast_default_model || 'gpt-6-luna', s.fast_reasoning_profile, 'none')}
            ${modelSelectField('thinking_default_model', '兼容思考模式默认模型', routingCandidates, s.thinking_default_model || 'gpt-6.2-sol')}
            ${profileSelectField('thinking_reasoning_profile', '兼容思考模式等级', s.thinking_default_model || 'gpt-6.2-sol', s.thinking_reasoning_profile, 'auto')}
            ${modelSelectField('selection_explanation_model', '划词解释首选模型', selectionExplanationCandidates, s.selection_explanation_model, '默认使用硅基流动 DeepSeek V4.1 Flash；4 秒无首字时自动切换备用模型')}
          </div>
          <div class="admin-model-switch-note">智能/快速/思考首选若被关闭、凭据缺失或上游失败，会自动回落到内置备用链；隐藏模型请在「模型管理」中关闭对应开关。</div>
        </div>
        <div class="admin-limits-section">
          <h4>聊天并发与额度</h4>
          <div class="admin-limits-grid">
            ${numberField('concurrent_requests_free', 'Free 最大并发', 1, 20, '默认 2')}
            ${numberField('concurrent_requests_pro_max', 'Pro / MAX 最大并发', 1, 20, '默认 5')}
            ${numberField('chat_per_minute', '每分钟聊天额度', 0, 1000)}
            ${numberField('chat_per_5h', '5 小时聊天额度', 0, 10000)}
            ${numberField('chat_per_week', '每周聊天额度', 0, 100000)}
          </div>
        </div>
        <div class="admin-limits-section">
          <h4>上传风控</h4>
          <div class="admin-limits-grid">
            ${numberField('upload_per_minute', '每分钟上传次数', 0, 1000)}
            ${numberField('upload_max_file_mb', '单文件上限', 1, 50, 'MB')}
            ${numberField('upload_user_total_mb', '文件库全局硬上限', 0, 102400, 'MB，0 使用会员额度')}
            ${numberField('upload_user_max_files', '每用户文件数', 0, 100000, '0 不限制')}
          </div>
        </div>
        <div class="admin-limits-section">
          <h4>积分奖励风控</h4>
          <div class="admin-limits-grid">
            ${switchField('pwa_reward_enabled', '允许 PWA 奖励')}
            ${numberField('pwa_reward_min_account_age_minutes', 'PWA 奖励账号冷却', 0, 10080, '分钟')}
            ${switchField('invite_reward_immediate_enabled', '邮箱验证后双方奖励')}
          </div>
        </div>
        <div class="admin-announcement-form-actions">
          <button type="button" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="saveAdminLimits()">保存限制配置</button>
        </div>
      </div>
    `;
    for (const mode of ['smart', 'fast', 'thinking']) {
      const modelSelect = container.querySelector(`[data-admin-limit="${mode}_default_model"]`);
      modelSelect?.addEventListener('change', () => {
        const profile = container.querySelector(`[data-admin-limit="${mode}_reasoning_profile"]`);
        const holder = document.createElement('div');
        holder.innerHTML = profileSelectField(`${mode}_reasoning_profile`, '', modelSelect.value, profile?.value, mode === 'fast' ? 'none' : 'auto');
        profile?.replaceChildren(...holder.querySelector('select').childNodes);
      });
    }
  } catch (err) {
    container.innerHTML = `<div class="admin-error">加载限制配置失败：${escapeHtml(err.message || 'unknown')}</div>`;
  }
}

async function saveAdminLimits() {
  const panel = document.getElementById('adminLimitsPanel');
  if (!panel) return;
  const payload = {};
  panel.querySelectorAll('[data-admin-limit]').forEach((input) => {
    const key = input.getAttribute('data-admin-limit');
    if (input.tagName === 'SELECT') {
      payload[key] = String(input.value || '').trim();
    } else {
      payload[key] = input.type === 'checkbox' ? (input.checked ? 1 : 0) : Number(input.value || 0);
    }
  });

  try {
    const res = await fetch(`${API_BASE}/admin/runtime-settings`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'X-Admin-Token': adminState.token
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '保存失败');
    showToast('限制配置已保存');
    await fetchModelAvailability();
    await loadAdminLimits();
  } catch (err) {
    alert(`保存限制配置失败：${err.message || 'unknown'}`);
  }
}

// ==================== 管理端公告管理 ====================
let adminAnnouncementsCache = [];

function announcementDeliveryLabel(mode) {
  const isZh = isChineseLanguage(appState.language);
  if (mode === 'popup') return isZh ? '弹窗提醒' : 'Popup';
  if (mode === 'toast') return isZh ? '右下角提醒' : 'Bottom-right';
  return isZh ? '静默通知' : 'Silent';
}

function isoToLocalInputValue(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatAnnouncementWindow(announcement) {
  const isZh = isChineseLanguage(appState.language);
  const fmt = (v) => {
    if (!v) return '';
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(isZh ? 'zh-CN' : 'en-US');
  };
  const start = fmt(announcement.startAt);
  const end = fmt(announcement.endAt);
  if (!start && !end) return isZh ? '长期展示' : 'Always';
  return `${start || (isZh ? '不限' : 'Any')} → ${end || (isZh ? '不限' : 'Any')}`;
}

async function loadAdminAnnouncements() {
  const container = document.getElementById('adminAnnouncementsPanel');
  if (!container) return;
  const isZh = isChineseLanguage(appState.language);
  container.innerHTML = `<div class="admin-loading">${isZh ? '加载公告中...' : 'Loading announcements...'}</div>`;

  try {
    const res = await fetch(`${API_BASE}/admin/announcements`, {
      headers: { 'X-Admin-Token': adminState.token }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '加载失败');
    adminAnnouncementsCache = data.announcements || [];
    renderAdminAnnouncements();
  } catch (err) {
    container.innerHTML = `<div class="admin-error">${isZh ? '加载公告失败：' : 'Failed to load announcements: '}${escapeHtml(err.message || 'unknown')}</div>`;
  }
}

function renderAdminAnnouncements() {
  const container = document.getElementById('adminAnnouncementsPanel');
  if (!container) return;
  const isZh = isChineseLanguage(appState.language);
  const rows = adminAnnouncementsCache.map((a) => `
    <div class="admin-announcement-item">
      <div class="admin-announcement-info">
        <div class="admin-announcement-title">${escapeHtml(a.title)} ${a.enabled ? '' : `<span class="admin-announcement-tag-off">${isZh ? '已停用' : 'Off'}</span>`}</div>
        <div class="admin-announcement-meta">${escapeHtml(announcementDeliveryLabel(a.deliveryMode))} · ${escapeHtml(formatAnnouncementWindow(a))}</div>
        <div class="admin-announcement-body">${escapeHtml(a.body || '')}</div>
        ${a.titleEn || a.bodyEn ? `<div class="admin-announcement-body admin-announcement-body-en">EN: ${escapeHtml(a.titleEn || a.title)}${a.bodyEn ? ` · ${escapeHtml(a.bodyEn)}` : ''}</div>` : ''}
      </div>
      <div class="admin-announcement-actions">
        <button class="membership-task-action secondary" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="editAdminAnnouncement(${a.id})">${isZh ? '编辑' : 'Edit'}</button>
        <button class="membership-task-action secondary" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="deleteAdminAnnouncement(${a.id})">${isZh ? '删除' : 'Delete'}</button>
      </div>
    </div>
  `).join('');

  container.innerHTML = `
    <div class="admin-announcement-toolbar">
      <button class="membership-task-action" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="showAdminAnnouncementForm()">${isZh ? '+ 新建公告' : '+ New announcement'}</button>
    </div>
    <div class="admin-announcement-list">
      ${rows || `<div class="admin-empty">${isZh ? '暂无公告' : 'No announcements yet'}</div>`}
    </div>
    <div id="adminAnnouncementFormWrap"></div>
  `;
}

function editAdminAnnouncement(id) {
  const announcement = adminAnnouncementsCache.find((a) => Number(a.id) === Number(id));
  showAdminAnnouncementForm(announcement || null);
}

function showAdminAnnouncementForm(announcement = null) {
  const wrap = document.getElementById('adminAnnouncementFormWrap');
  if (!wrap) return;
  const isZh = isChineseLanguage(appState.language);
  const a = announcement || {};
  const mode = a.deliveryMode || 'toast';
  wrap.innerHTML = `
    <div class="admin-announcement-form">
      <h4>${a.id ? (isZh ? '编辑公告' : 'Edit announcement') : (isZh ? '新建公告' : 'New announcement')}</h4>
      <label>${isZh ? '标题' : 'Title'}
        <input type="text" id="annTitle" maxlength="200" value="${escapeHtml(a.title || '')}">
      </label>
      <label>${isZh ? '正文' : 'Body'}
        <textarea id="annBody" rows="3" maxlength="4000">${escapeHtml(a.body || '')}</textarea>
      </label>
      <label>${isZh ? '英文标题（可空）' : 'English title (optional)'}
        <input type="text" id="annTitleEn" maxlength="200" value="${escapeHtml(a.titleEn || '')}">
      </label>
      <label>${isZh ? '英文正文（可空）' : 'English body (optional)'}
        <textarea id="annBodyEn" rows="3" maxlength="4000">${escapeHtml(a.bodyEn || '')}</textarea>
      </label>
      <label>${isZh ? '投放方式' : 'Delivery mode'}
        <select id="annMode">
          <option value="popup" ${mode === 'popup' ? 'selected' : ''}>${isZh ? '弹窗提醒' : 'Popup'}</option>
          <option value="toast" ${mode === 'toast' ? 'selected' : ''}>${isZh ? '右下角提醒' : 'Bottom-right'}</option>
          <option value="silent" ${mode === 'silent' ? 'selected' : ''}>${isZh ? '静默通知' : 'Silent'}</option>
        </select>
      </label>
      <div class="admin-announcement-form-row">
        <label>${isZh ? '开始时间（可空）' : 'Start (optional)'}
          <input type="datetime-local" id="annStart" value="${isoToLocalInputValue(a.startAt)}">
        </label>
        <label>${isZh ? '结束时间（可空）' : 'End (optional)'}
          <input type="datetime-local" id="annEnd" value="${isoToLocalInputValue(a.endAt)}">
        </label>
      </div>
      <label class="admin-announcement-enable">
        <input type="checkbox" id="annEnabled" ${a.id === undefined || a.enabled ? 'checked' : ''}>
        <span>${isZh ? '启用' : 'Enabled'}</span>
      </label>
      <div class="admin-announcement-form-actions">
        <button class="membership-task-action" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="saveAdminAnnouncement(${a.id || 0})">${isZh ? '保存' : 'Save'}</button>
        <button class="membership-task-action secondary" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="renderAdminAnnouncements()">${isZh ? '取消' : 'Cancel'}</button>
      </div>
    </div>
  `;
  wrap.querySelector('#annTitle')?.focus();
}

async function saveAdminAnnouncement(id) {
  const isZh = isChineseLanguage(appState.language);
  const title = document.getElementById('annTitle')?.value || '';
  const body = document.getElementById('annBody')?.value || '';
  const titleEn = document.getElementById('annTitleEn')?.value || '';
  const bodyEn = document.getElementById('annBodyEn')?.value || '';
  const deliveryMode = document.getElementById('annMode')?.value || 'silent';
  const startRaw = document.getElementById('annStart')?.value || '';
  const endRaw = document.getElementById('annEnd')?.value || '';
  const enabled = document.getElementById('annEnabled')?.checked !== false;

  const payload = {
    title,
    body,
    titleEn,
    bodyEn,
    deliveryMode,
    startAt: startRaw ? new Date(startRaw).toISOString() : null,
    endAt: endRaw ? new Date(endRaw).toISOString() : null,
    enabled
  };

  const url = id ? `${API_BASE}/admin/announcements/${id}` : `${API_BASE}/admin/announcements`;
  const method = id ? 'PUT' : 'POST';
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': adminState.token },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '保存失败');
    await loadAdminAnnouncements();
  } catch (err) {
    alert((isZh ? '保存公告失败: ' : 'Save failed: ') + (err.message || 'unknown'));
  }
}

async function deleteAdminAnnouncement(id) {
  const isZh = isChineseLanguage(appState.language);
  if (!confirm(isZh ? '确定删除这条公告吗？' : 'Delete this announcement?')) return;
  try {
    const res = await fetch(`${API_BASE}/admin/announcements/${id}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Token': adminState.token }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '删除失败');
    await loadAdminAnnouncements();
  } catch (err) {
    alert((isZh ? '删除公告失败: ' : 'Delete failed: ') + (err.message || 'unknown'));
  }
}

// ==================== 管理端邮件群发 ====================
function renderAdminBroadcastPanel() {
  const container = document.getElementById('adminBroadcastPanel');
  if (!container) return;
  const isZh = isChineseLanguage(appState.language);
  container.innerHTML = `
    <div class="admin-announcement-form admin-broadcast-form">
      <h4>${isZh ? '邮件群发' : 'Email broadcast'}</h4>
      <div class="admin-broadcast-hint">
        ${isZh ? '先发送测试邮件确认样式，再群发给所有已验证邮箱用户。' : 'Send a test first, then broadcast to all verified email users.'}
      </div>
      <label>${isZh ? '主题' : 'Subject'}
        <input type="text" id="adminBroadcastSubject" maxlength="180" placeholder="${isZh ? '例如：RAI 本周更新' : 'Example: RAI weekly update'}">
      </label>
      <label>${isZh ? '测试邮箱（发送测试时必填）' : 'Test email (required for test send)'}
        <input type="email" id="adminBroadcastTestEmail" maxlength="255" placeholder="name@example.com">
      </label>
      <label>${isZh ? 'HTML 正文' : 'HTML body'}
        <textarea id="adminBroadcastHtml" rows="10" maxlength="100000" placeholder="${isZh ? '&lt;h2&gt;RAI 更新&lt;/h2&gt;&lt;p&gt;本次更新内容...&lt;/p&gt;' : '&lt;h2&gt;RAI update&lt;/h2&gt;&lt;p&gt;What changed...&lt;/p&gt;'}"></textarea>
      </label>
      <label>${isZh ? '纯文本正文（可空）' : 'Plain text body (optional)'}
        <textarea id="adminBroadcastText" rows="5" maxlength="100000" placeholder="${isZh ? '给不显示 HTML 的邮箱客户端使用' : 'Fallback for mail clients that do not render HTML'}"></textarea>
      </label>
      <div class="admin-announcement-form-actions admin-broadcast-actions">
        <button class="membership-task-action secondary" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="sendAdminBroadcastTest()">${isZh ? '发送测试' : 'Send test'}</button>
        <button class="membership-task-action" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="sendAdminBroadcastAll()">${isZh ? '发送给已验证用户' : 'Broadcast to verified users'}</button>
      </div>
      <div id="adminBroadcastResult" class="admin-broadcast-result" aria-live="polite"></div>
    </div>
  `;
}

function setAdminBroadcastResult(message, type = 'info') {
  const result = document.getElementById('adminBroadcastResult');
  if (!result) return;
  result.className = `admin-broadcast-result is-${type}`;
  result.innerHTML = message;
}

function getAdminBroadcastPayload(testOnly = false) {
  const isZh = isChineseLanguage(appState.language);
  const subject = document.getElementById('adminBroadcastSubject')?.value.trim() || '';
  const html = document.getElementById('adminBroadcastHtml')?.value.trim() || '';
  const text = document.getElementById('adminBroadcastText')?.value.trim() || '';
  const testEmail = document.getElementById('adminBroadcastTestEmail')?.value.trim() || '';

  if (!subject || !html) {
    alert(isZh ? '请输入主题和 HTML 正文' : 'Enter a subject and HTML body');
    return null;
  }
  if (testOnly && !testEmail) {
    alert(isZh ? '发送测试需要填写测试邮箱' : 'Enter a test email first');
    return null;
  }
  if (!testOnly) {
    const ok = confirm(isZh
      ? '确定向所有已验证邮箱用户发送这封邮件吗？请先确认已发过测试邮件。'
      : 'Broadcast this email to all verified users? Confirm that you already sent a test.');
    if (!ok) return null;
  }

  return testOnly
    ? { subject, html, text, testEmail }
    : { subject, html, text, confirm: 'SEND' };
}

async function sendAdminBroadcast(testOnly = false) {
  const payload = getAdminBroadcastPayload(testOnly);
  if (!payload) return;
  const isZh = isChineseLanguage(appState.language);
  setAdminBroadcastResult(isZh ? '发送中...' : 'Sending...', 'info');

  try {
    const res = await fetch(`${API_BASE}/admin/broadcast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Admin-Token': adminState.token },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || (isZh ? '发送失败' : 'Send failed'));

    if (data.mode === 'test') {
      setAdminBroadcastResult(isZh ? '测试邮件已发送。' : 'Test email sent.', 'success');
      return;
    }

    const failureRows = Array.isArray(data.failures)
      ? data.failures.slice(0, 5).map((failure) => (
        `${escapeHtml(failure.email || '-')}: ${escapeHtml(failure.error || 'unknown')}`
      )).join('<br>')
      : '';
    const summary = isZh
      ? `群发完成：成功 ${Number(data.sent || 0)}，失败 ${Number(data.failed || 0)}，总计 ${Number(data.total || 0)}。`
      : `Broadcast complete: ${Number(data.sent || 0)} sent, ${Number(data.failed || 0)} failed, ${Number(data.total || 0)} total.`;
    setAdminBroadcastResult(
      failureRows ? `${summary}<br><span>${isZh ? '失败样例：' : 'Failure samples:'}</span><br>${failureRows}` : summary,
      data.failed ? 'warning' : 'success'
    );
  } catch (err) {
    setAdminBroadcastResult(`${isZh ? '发送失败：' : 'Send failed: '}${escapeHtml(err.message || 'unknown')}`, 'error');
  }
}

function sendAdminBroadcastTest() {
  sendAdminBroadcast(true);
}

function sendAdminBroadcastAll() {
  sendAdminBroadcast(false);
}

async function deleteAdminMessage(messageId) {
  if (!confirm(isChineseLanguage(appState.language) ? '确定要删除这条消息吗？' : 'Delete this message?')) return;

  try {
    const res = await fetch(`${API_BASE}/admin/messages/${messageId}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Token': adminState.token }
    });
    if (res.ok) {
      loadAdminMessages();
    }
  } catch (err) {
    console.error('删除消息失败:', err);
  }
}

// 加载会话列表
async function loadAdminSessions() {
  try {
    const res = await fetch(`${API_BASE}/admin/sessions`, {
      headers: { 'X-Admin-Token': adminState.token }
    });
    const data = await res.json();

    let html = `
          <table class="admin-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>用户</th>
                <th>标题</th>
                <th>模型</th>
                <th>消息数</th>
                <th>更新时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
        `;

    (data.sessions || []).forEach(session => {
      html += `
            <tr>
              <td class="admin-session-id">${session.id.substring(0, 15)}...</td>
              <td>${escapeHtml(getAdminDisplayName(session, '-'))}</td>
              <td>${escapeHtml(session.title || '新对话')}</td>
              <td>${escapeHtml(session.model || '-')}</td>
              <td>${session.messageCount || 0}</td>
              <td>${formatDate(session.updated_at)}</td>
              <td><button class="admin-action-btn delete" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="deleteAdminSession('${session.id}')">删除</button></td>
            </tr>
          `;
    });

    html += '</tbody></table>';
    document.getElementById('adminSessionsTable').innerHTML = html;

  } catch (err) {
    console.error('加载会话列表失败:', err);
  }
}

// 删除会话
async function deleteAdminSession(sessionId) {
  if (!confirm(isChineseLanguage(appState.language) ? '确定要删除这个会话及其所有消息吗？' : 'Delete this session and all of its messages?')) return;

  try {
    const res = await fetch(`${API_BASE}/admin/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { 'X-Admin-Token': adminState.token }
    });
    if (res.ok) {
      loadAdminSessions();
    }
  } catch (err) {
    console.error('删除会话失败:', err);
  }
}

// 格式化日期
function formatDate(dateStr) {
  if (!dateStr) return '-';
  const d = new Date(dateStr);
  const locale = getCurrentLocale();
  return d.toLocaleDateString(locale) + ' ' + d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

// ==================== 用户详情弹窗 ====================

// 用户详情状态
const userDetailState = {
  userId: null,
  currentSessionId: null
};

// 打开用户详情弹窗
async function openUserDetailModal(userId) {
  userDetailState.userId = userId;
  userDetailState.currentSessionId = null;

  // 创建弹窗结构
  let modal = document.getElementById('userDetailModal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'userDetailModal';
    modal.className = 'admin-modal-overlay user-detail-modal';
    document.body.appendChild(modal);
  }

  modal.innerHTML = `
    <div class="user-detail-container">
      <div class="user-detail-header">
        <h2> 用户详情</h2>
        <button class="admin-close-btn" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="closeUserDetailModal()">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>
      <div class="user-detail-body">
        <div class="user-detail-loading">加载中...</div>
      </div>
    </div>
  `;
  modal.classList.add('active');

  try {
    const res = await fetch(`${API_BASE}/admin/users/${userId}/detail`, {
      headers: { 'X-Admin-Token': adminState.token }
    });
    const data = await res.json();

    if (!res.ok) {
      throw new Error(data.error || '获取用户详情失败');
    }

    renderUserDetail(data.user, data.sessions);
  } catch (err) {
    console.error(' 获取用户详情失败:', err);
    modal.querySelector('.user-detail-body').innerHTML = `
      <div class="user-detail-error"> ${escapeHtml(err.message || '')}</div>
    `;
  }
}

// 渲染用户详情
function renderUserDetail(user, sessions) {
  const modal = document.getElementById('userDetailModal');
  const body = modal.querySelector('.user-detail-body');

  const membershipBadge = getMembershipBadge(user.membership);
  const totalPoints = (user.points || 0) + (user.purchased_points || 0);

  body.innerHTML = `
    <div class="user-detail-content">
      <!-- 用户信息卡片 -->
      <div class="user-info-card">
        <h3> 基本信息</h3>
        <div class="user-info-grid">
          <div class="user-info-item">
            <span class="label">用户ID</span>
            <span class="value">${user.id}</span>
          </div>
          <div class="user-info-item">
            <span class="label">邮箱</span>
            <span class="value">${escapeHtml(user.email || '-')}</span>
          </div>
          <div class="user-info-item">
            <span class="label">用户名</span>
            <span class="value">${escapeHtml(getAdminDisplayName({ id: user.id, username: user.username }, isChineseLanguage(appState.language) ? '未设置' : 'Not set'))}</span>
          </div>
          <div class="user-info-item">
            <span class="label">会员等级</span>
            <span class="value">${membershipBadge}</span>
          </div>
          <div class="user-info-item">
            <span class="label">当前点数</span>
            <span class="value">${totalPoints} </span>
          </div>
          <div class="user-info-item">
            <span class="label">会话数</span>
            <span class="value">${user.sessionCount || 0}</span>
          </div>
          <div class="user-info-item">
            <span class="label">消息总数</span>
            <span class="value">${user.messageCount || 0}</span>
          </div>
          <div class="user-info-item">
            <span class="label">注册时间</span>
            <span class="value">${formatDate(user.created_at)}</span>
          </div>
          <div class="user-info-item">
            <span class="label">最后登录</span>
            <span class="value">${formatDate(user.last_login)}</span>
          </div>
          <div class="user-info-item">
            <span class="label">最后签到</span>
            <span class="value">${user.last_checkin || '从未'}</span>
          </div>
        </div>
        <div class="user-info-actions">
          <button class="admin-action-btn view" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="openAdminPasswordEditor(${user.id})">${isChineseLanguage(appState.language) ? '更改密码' : 'Change password'}</button>
        </div>
      </div>

      <!-- 会话列表和消息查看区域 -->
      <div class="user-sessions-area">
        <div class="user-sessions-list">
          <h3> 对话列表 (${sessions.length})</h3>
          <div class="sessions-scroll">
            ${sessions.length === 0 ? '<div class="no-sessions">该用户暂无对话</div>' : sessions.map(s => `
              <div class="ud-session-item ${userDetailState.currentSessionId === s.id ? 'active' : ''}"
                   data-session-id="${s.id}"
                   data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="loadSessionMessages('${s.id}')">
                <div class="ud-session-title">${escapeHtml(s.title || '新对话')}</div>
                <div class="ud-session-meta">
                  <span>${s.messageCount || 0} 条消息</span>
                  <span>${formatDate(s.updated_at)}</span>
                </div>
              </div>
            `).join('')}
          </div>
        </div>

        <div class="user-messages-area" id="userMessagesArea">
          <div class="ud-messages-placeholder">
            <svg viewBox="0 0 24 24" fill="currentColor" width="48" height="48">
              <path d="M20 2H4c-1.1 0-1.99.9-1.99 2L2 22l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm-2 12H6v-2h12v2zm0-3H6V9h12v2zm0-3H6V6h12v2z"/>
            </svg>
            <p>点击左侧对话查看完整消息</p>
          </div>
        </div>
      </div>
    </div>
  `;
}

// 加载会话消息
async function loadSessionMessages(sessionId) {
  userDetailState.currentSessionId = sessionId;

  // 更新选中状态
  document.querySelectorAll('.ud-session-item').forEach(el => {
    el.classList.toggle('active', el.dataset.sessionId === sessionId);
  });

  const messagesArea = document.getElementById('userMessagesArea');
  messagesArea.innerHTML = `<div class="ud-messages-loading">${isChineseLanguage(appState.language) ? '加载消息中...' : 'Loading messages...'}</div>`;

  try {
    const res = await fetch(`${API_BASE}/admin/sessions/${sessionId}/messages?limit=200`, {
      headers: { 'X-Admin-Token': adminState.token }
    });
    const data = await res.json();

    if (!res.ok) {
      throw new Error(data.error || (isChineseLanguage(appState.language) ? '获取消息失败' : 'Failed to get messages'));
    }

    renderSessionMessages(data.session, data.messages, data.totalCount);
  } catch (err) {
    console.error(' 获取会话消息失败:', err);
    messagesArea.innerHTML = `<div class="ud-messages-error"> ${escapeHtml(err.message || '')}</div>`;
  }
}

function formatAdminPromptTimeDetails(processTrace) {
  if (!processTrace || processTrace === 'null') return '';

  let parsedTrace = processTrace;
  if (typeof parsedTrace === 'string') {
    try {
      parsedTrace = JSON.parse(parsedTrace);
    } catch (error) {
      return '';
    }
  }

  const promptContext = parsedTrace?.prompt_context || parsedTrace?.promptContext || null;
  const requestTimeContext = promptContext?.requestTimeContext || null;
  if (!requestTimeContext?.datetime) return '';

  const detailLines = [
    `datetime: ${requestTimeContext.datetime}`,
    `timezone: ${requestTimeContext.timezone || 'unknown'}`,
    `timeOfDay: ${requestTimeContext.timeOfDay || 'unknown'}`,
    `locale: ${requestTimeContext.locale || 'unknown'}`
  ];

  if (promptContext?.injectedAt) {
    detailLines.push(`injectedAt: ${promptContext.injectedAt}`);
  }

  return `
    <details class="ud-message-reasoning">
      <summary>Prompt 时间注入</summary>
      <pre>${escapeHtml(detailLines.join('\n'))}</pre>
    </details>
  `;
}

// 渲染会话消息
function renderSessionMessages(session, messages, totalCount) {
  const messagesArea = document.getElementById('userMessagesArea');

  if (messages.length === 0) {
    messagesArea.innerHTML = `<div class="ud-messages-placeholder"><p>${isChineseLanguage(appState.language) ? '该对话暂无消息' : 'No messages in this conversation'}</p></div>`;
    return;
  }

  let html = `
    <div class="ud-messages-header">
      <h4>${escapeHtml(session.title || (isChineseLanguage(appState.language) ? '对话详情' : 'Conversation Details'))}</h4>
      <span class="ud-messages-count">${isChineseLanguage(appState.language) ? `共 ${totalCount} 条消息` : `${totalCount} messages`}</span>
    </div>
    <div class="ud-messages-list">
  `;

  messages.forEach(msg => {
    const isUser = msg.role === 'user';
    const roleLabel = isUser ? ' 用户' : ' AI';
    const roleClass = isUser ? 'user-msg' : 'ai-msg';

    // 完整显示消息内容，不截断
    const content = msg.content || '(空消息)';

    html += `
      <div class="ud-message-item ${roleClass}">
        <div class="ud-message-header">
          <span class="ud-message-role">${roleLabel}</span>
          <span class="ud-message-time">${formatDate(msg.created_at)}</span>
          ${msg.model ? `<span class="ud-message-model">${escapeHtml(msg.model)}</span>` : ''}
        </div>
        <div class="ud-message-content" data-rai-binding-token="${RAI_EVENT_BINDING_TOKEN}" data-rai-click="this.classList.toggle('expanded')">
          <pre>${escapeHtml(content)}</pre>
        </div>
        ${msg.reasoning_content ? `
          <details class="ud-message-reasoning">
            <summary> 思考过程 (点击展开)</summary>
            <pre>${escapeHtml(msg.reasoning_content)}</pre>
          </details>
        ` : ''}
        ${formatAdminPromptTimeDetails(msg.process_trace)}
      </div>
    `;
  });

  html += '</div>';
  messagesArea.innerHTML = html;
}

// 关闭用户详情弹窗
function closeUserDetailModal() {
  const modal = document.getElementById('userDetailModal');
  if (modal) {
    modal.classList.remove('active');
  }
  userDetailState.userId = null;
  userDetailState.currentSessionId = null;
}
