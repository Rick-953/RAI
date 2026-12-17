'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

const publicRoot = path.resolve(__dirname, '../public');
const origin = 'http://sidebar.test';
const screenshotDir = process.env.RAI_SIDEBAR_SCREENSHOTS;
const folderRow = '.conversation-folder-row';
const folderPanel = '.conversation-folder-sessions';
const levels = [
  { name: 'ordinary', container: '#sessionsContainer' },
  { name: 'pinned', container: '#pinnedSessionsContainer' },
  { name: 'nested', container: folderPanel }
];

function sessions(name) {
  const created_at = new Date().toISOString();
  return [
    { id: `${name}-plain`, title: '对话摘要', created_at },
    { id: `${name}-canvas`, title: '这是一条需要在画布图标和菜单旁截断的对话标题', created_at, has_canvas: 1 }
  ];
}

async function checkSidebarScrollFade(page) {
  const scroll = page.locator('.sidebar-scrollable');
  const folders = page.locator('#conversationFoldersToggle');
  const checkFade = (above, below) => page.waitForFunction(([above, below]) => {
    const wrapper = document.querySelector('.sidebar-scrollable-wrapper');
    const sidebarBackground = getComputedStyle(wrapper.closest('.sidebar')).backgroundColor;
    return ['::before', '::after'].every((pseudo, index) => {
      const style = getComputedStyle(wrapper, pseudo);
      return [above, below][index]
        ? style.content === '""' && style.height === '12px' && style.pointerEvents === 'none'
          && style.backgroundImage.includes(sidebarBackground)
        : style.content === 'none' || style.content === 'normal';
    });
  }, [above, below]).catch(async error => {
    const state = await scroll.evaluate(element => {
      const wrapper = element.parentElement;
      return {
        scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight,
        children: Array.from(element.children, child => [child.id, child.offsetHeight]),
        classes: wrapper.className,
        fades: ['::before', '::after'].map(pseudo => {
          const style = getComputedStyle(wrapper, pseudo);
          return [style.content, style.height, style.backgroundImage];
        })
      };
    });
    throw new Error(`Expected sidebar fades ${above}/${below}: ${JSON.stringify(state)}`, { cause: error });
  });

  await folders.click();
  await checkFade(false, false);
  const shortList = await page.evaluate(() => {
    const original = appState.sessions;
    const created_at = original[0].created_at;
    appState.sessions = Array.from({ length: 60 }, (_, i) => ({ id: `overflow-${i}`, title: `对话 ${i + 1}`, created_at }));
    renderSessions();
    return original;
  });
  await checkFade(false, true);
  assert.equal(await scroll.evaluate(element => element.scrollTop), 0);
  await scroll.evaluate(element => { element.scrollTop = element.clientHeight; });
  await checkFade(true, true);
  await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await checkFade(true, false);
  await page.evaluate(original => { appState.sessions = original; renderSessions(); }, shortList);
  await checkFade(false, false);
  assert.equal(await scroll.evaluate(element => element.scrollTop), 0);
  await folders.click();
  console.log('PASS sidebar fades: short list, long-list top/middle/bottom, and content shrink');
}

async function checkFileEntry(page, activate, mobile, engineName) {
  const entry = page.locator('#fileLibraryEntry');
  const library = page.locator('#fileLibraryPage');
  const close = library.getByRole('button', { name: '关闭文件库' });
  const waitForOpen = async () => {
    await library.getByText('验收样例.txt', { exact: true }).waitFor();
    await library.locator('.file-library-close:focus').waitFor();
    assert.equal(await entry.getAttribute('aria-expanded'), 'true');
  };
  const waitForClose = async selector => {
    await library.waitFor({ state: 'hidden' });
    await page.locator(`${selector}:focus`).waitFor();
    assert.equal(await entry.getAttribute('aria-expanded'), 'false');
  };

  if (mobile) {
    await activate(entry);
    await waitForOpen();
    assert.equal(await page.locator('#sidebar.active').count(), 0, 'files close the mobile drawer');
    await page.waitForFunction(() => getComputedStyle(document.getElementById('mobileOverlay')).visibility === 'hidden');
    await activate(close);
    await waitForClose('.hamburger-btn');
    console.log('PASS 393×852: touch opens/closes files and returns focus to the menu');
    return;
  }

  assert.equal(await entry.getAttribute('aria-controls'), 'fileLibraryPage');
  assert.equal(await entry.locator('xpath=..').getAttribute('class'), 'sidebar-user-actions');

  const background = locator => locator.evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished));
    return getComputedStyle(element).backgroundColor;
  });
  const screenshot = async (theme, state) => {
    if (!screenshotDir) return;
    const file = `sidebar-files-${engineName}-${theme}-${state}.png`;
    await page.locator('#sidebar').screenshot({ path: path.join(screenshotDir, file), animations: 'disabled' });
  };

  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => setTheme(theme), theme);
    await page.mouse.move(0, 0);
    await entry.evaluate(button => button.blur());
    const idle = await background(entry);
    assert.equal(idle, 'rgba(0, 0, 0, 0)');
    await screenshot(theme, 'idle');

    const captureDarkStates = engineName === 'chromium' && theme === 'dark';
    await entry.hover();
    const hover = await background(entry);
    assert.notEqual(hover, idle);
    const tooltip = entry.locator('.sidebar-action-tooltip');
    await tooltip.waitFor();
    assert.equal(await tooltip.textContent(), '文件');
    const tip = await tooltip.boundingBox();
    const drawer = await page.locator('#sidebar').boundingBox();
    assert.ok(tip.x >= drawer.x && tip.x + tip.width <= drawer.x + drawer.width, 'file tooltip stays within the drawer');
    if (captureDarkStates) await screenshot(theme, 'hover');
    await page.mouse.move(0, 0);

    await page.locator('#sidebarNotificationBtn').focus();
    await page.keyboard.press('Tab');
    const focused = page.locator('#fileLibraryEntry:focus-visible');
    await focused.waitFor();
    await tooltip.waitFor();
    assert.equal(await focused.evaluate(button => getComputedStyle(button).outlineWidth), '2px');
    if (captureDarkStates) await screenshot(theme, 'focus');
    await page.keyboard.press(theme === 'dark' ? 'Enter' : 'Space');
    await waitForOpen();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(() => appState.entryAutofocusTimer === null);
    assert.equal(await library.locator('.file-library-close:focus-visible').count(), 1, 'composer autofocus leaves focus in files');
    await page.keyboard.press('Enter');
    await waitForClose('#fileLibraryEntry');
    await entry.click();
    await waitForOpen();
    await close.click();
    await waitForClose('#fileLibraryEntry');
    console.log(`PASS ${theme} files: idle ${idle}, hover ${hover}, keyboard and mouse round trips`);
    await checkSidebarScrollFade(page);
  }

  const collapse = page.locator('#decisionSidebarToggle');
  await entry.click();
  await waitForOpen();
  await collapse.evaluate(button => button.click());
  const rail = page.locator('.decision-sidebar-rail');
  await rail.waitFor();
  assert.equal(await rail.locator('[data-rail-action="files"]:visible').count(), 0);
  assert.equal(await entry.isVisible(), false);
  await close.click();
  await waitForClose('#decisionSidebarToggle');
  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => setTheme(theme), theme);
    const logo = await rail.evaluate(node => {
      const style = getComputedStyle(node, '::before');
      return { image: style.backgroundImage, position: style.backgroundPosition, align: getComputedStyle(node).alignItems };
    });
    assert.ok(logo.image.includes(theme === 'dark' ? 'rai-app-icon-dark.svg' : 'rai-app-icon.svg'));
    assert.equal(logo.position, '50% 50%');
    assert.equal(logo.align, 'center');
    await screenshot(theme, 'collapsed');
  }
  await collapse.click();
  await entry.waitFor();
  assert.match(await page.locator('.sidebar-header-top .brand-wordmark').evaluate(node => getComputedStyle(node).backgroundImage), /rai-wordmark/);
  await page.waitForFunction(() => !document.getElementById('appContainer').classList.contains('decision-toggling'));
  const resize = page.locator('.decision-resize-sidebar');
  await resize.press('Home');
  await page.evaluate(() => setLanguage('en', { persist: false }));
  const sidebar = page.locator('#sidebar');
  assert.equal((await sidebar.boundingBox()).width, 200);
  for (const selector of ['.new-chat-btn', '.user-section', '.sidebar-header-bottom']) {
    assert.ok(await sidebar.locator(selector).evaluate(node => node.scrollWidth <= node.clientWidth), selector);
  }
  await screenshot('light', 'narrow');
  await resize.dblclick();
  await page.evaluate(() => setLanguage('zh-CN', { persist: false }));
  console.log('PASS collapsed rail shows the brand, hides files and receives focus after library close');
}

async function checkChatIndex(page) {
  const index = page.locator('#chatIndexNavigator');
  const buttons = index.locator('.chat-index-nav-btn');
  const next = page.locator('#chatIndexNextBtn');
  const lines = index.locator('.chat-index-line');
  const active = position => index.locator(`.chat-index-line.active[data-index="${position}"]`);
  const leaveIndex = () => page.mouse.move(0, 0);
  const hoverPadding = () => index.hover({ position: { x: 2, y: 2 } });
  const checkButtons = async (opacities, disabled) => {
    const states = await buttons.evaluateAll(async elements => {
      await Promise.all(elements.flatMap(button => button.getAnimations().map(animation => animation.finished)));
      return elements.map(button => {
        const style = getComputedStyle(button);
        return [Number(style.opacity), button.disabled, style.pointerEvents];
      });
    });
    const expected = opacities.map((opacity, i) => [opacity, disabled[i], opacity ? 'auto' : 'none']);
    assert.deepEqual(states, expected, 'arrow opacity, disabled state, and pointer events');
  };
  const checkTransition = (target, propertyName) => page.waitForFunction(({ target, propertyName }) => {
    const { transitions } = document.getElementById('chatIndexNavigator').regression;
    return transitions.some(event => event.target.matches(target) && event.propertyName === propertyName);
  }, { target, propertyName });

  await leaveIndex();
  await page.evaluate(() => {
    appState.messages = ['user', 'assistant', 'user'].map((role, i) => ({
      id: `index-${i}`,
      role,
      content: 'Conversation index fixture.\n\n'.repeat(32).trim()
    }));
    renderMessages({ preserveScroll: true });
  });
  await active(0).waitFor({ state: 'attached' });
  const startingAppearance = await index.evaluate(async element => {
    const lines = [...element.querySelectorAll('.chat-index-line')];
    const animations = [element, ...lines].flatMap(node => node.getAnimations());
    await Promise.all(animations.map(animation => animation.finished));
    element.regression = { lines, transitions: [] };
    element.addEventListener('transitionend', event => element.regression.transitions.push(event));
    return {
      opacity: getComputedStyle(element).opacity,
      widths: lines.map(line => getComputedStyle(line).width)
    };
  });
  assert.deepEqual(startingAppearance, { opacity: '1', widths: ['28px', '16px', '8px'] });
  await checkButtons([0, 0], [true, false]);

  await hoverPadding();
  await checkButtons([0.3, 1], [true, false]);
  await checkTransition('#chatIndexPrevBtn', 'opacity');
  await checkTransition('#chatIndexNextBtn', 'opacity');
  const last = lines.last();
  const lineTransitions = await last.evaluate(line => getComputedStyle(line).transitionProperty.split(', '));
  assert.deepEqual(lineTransitions, ['background-color', 'color', 'opacity', 'transform'], 'index changes do not animate layout geometry');
  await last.hover();
  await checkTransition('[data-index="2"]', 'background-color');
  assert.equal(await last.evaluate(line => getComputedStyle(line).width), '28px');

  await index.evaluate(element => { element.regression.transitions.length = 0; });
  await next.click();
  await leaveIndex();
  await page.waitForFunction(() => !appState.isProgrammaticScroll && getCurrentChatIndex() === 1);
  await active(1).waitFor({ state: 'attached' });
  await checkButtons([0, 0], [false, false]);
  await checkTransition('#chatIndexNextBtn', 'opacity');

  await page.locator('#messageInput').focus();
  const focusedPrevious = index.locator('#chatIndexPrevBtn:focus-visible');
  for (let i = 0; i < 12 && !(await focusedPrevious.count()); i++) await page.keyboard.press('Tab');
  assert.equal(await focusedPrevious.count(), 1, 'Tab traversal must reach the previous arrow');
  await checkButtons([1, 1], [false, false]);
  assert.equal(await focusedPrevious.evaluate(button => getComputedStyle(button).outlineWidth), '2px');
  await page.keyboard.press('Tab');
  // Chromium can also put the scrollable timeline in the tab order.
  if (await index.locator('#chatIndexTimeline:focus-visible').count()) {
    await checkButtons([1, 1], [false, false]);
    await page.keyboard.press('Tab');
  }
  assert.equal(await index.locator('#chatIndexNextBtn:focus-visible').count(), 1);
  await page.keyboard.press('Tab');
  await checkButtons([0, 0], [false, false]);

  await index.evaluate(element => { element.regression.transitions.length = 0; });
  await page.locator('#chatContainer').evaluate(chat => { chat.scrollTop = chat.scrollHeight; });
  await active(2).waitFor({ state: 'attached' });
  await checkTransition('[data-index="2"]', 'background-color');
  assert.equal(await last.evaluate(line => line === line.closest('#chatIndexNavigator').regression.lines[2]), true);
  assert.equal(await last.evaluate(line => getComputedStyle(line).width), '28px');
  await checkButtons([0, 0], [false, true]);
  await hoverPadding();
  await checkButtons([1, 0.3], [false, true]);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const durations = await page.locator([
    '#chatIndexNavigator', '.chat-index-nav-btn', '.chat-index-line', '.chat-index-tooltip', '.chat-index-nav-tooltip'
  ].join(', ')).evaluateAll(elements => elements.flatMap(element => getComputedStyle(element).transitionDuration.split(', ')));
  const durationsMs = durations.map(duration => parseFloat(duration) * (duration.endsWith('ms') ? 1 : 1000));
  assert.ok(durationsMs.every(duration => duration <= 1), `reduced-motion transition times in ms: ${durationsMs}`);
  await leaveIndex();
  await checkButtons([0, 0], [false, true]);
  console.log('PASS chat index: region hover, keyboard focus, boundary arrows, and line transitions');
}

async function checkSidebarChrome(page, mobile, engineName) {
  const header = page.locator('#sidebar .sidebar-header-top');
  const searchBox = header.locator('.search-box');
  const idle = await searchBox.boundingBox();
  const brand = await header.locator('.logo-section').boundingBox();
  assert.ok(brand.x < idle.x && Math.abs(brand.y + brand.height / 2 - idle.y - idle.height / 2) < 1);
  await searchBox.locator('svg').click();
  await page.waitForFunction(() => document.activeElement.id === 'searchInput');
  await page.waitForFunction(width => document.querySelector('.search-box').offsetWidth >= width + 16, idle.width);
  await page.locator('#searchInput').fill('未找到');
  assert.equal(await page.locator('#sessionsContainer .session-item:visible').count(), 0);
  await page.locator('#searchInput').fill('');
  await page.locator('#searchInput').blur();
  const actions = await page.locator('.sidebar-header-bottom button').evaluateAll(buttons => buttons.map(button => {
    const rect = button.getBoundingClientRect();
    const svg = button.querySelector('svg').getBoundingClientRect();
    return { x: rect.x, y: rect.y + rect.height / 2, width: rect.width, height: rect.height,
      radius: getComputedStyle(button).borderRadius, iconWidth: svg.width };
  }));
  assert.equal(actions.length, 3);
  assert.ok(actions.every(action => Math.abs(action.y - actions[0].y) < 1));
  assert.ok(actions.every(action => action.height === 42 && action.radius === actions[0].radius));
  assert.equal(actions[1].x - actions[0].x - actions[0].width, 8);
  assert.equal(actions[2].x - actions[1].x - actions[1].width, 8);
  assert.equal(actions[1].width, actions[2].width);
  assert.equal(actions[2].iconWidth, 15);

  const dimensions = () => page.evaluate(() => {
    const footer = document.querySelector('.sidebar-footer-fixed');
    const rect = footer.getBoundingClientRect();
    const name = document.getElementById('userName');
    const avatar = document.getElementById('userAvatar').getBoundingClientRect();
    const chip = document.getElementById('sidebarCheckinBtn');
    const chipBox = chip.getBoundingClientRect();
    const notifications = document.getElementById('sidebarNotificationBtn').getBoundingClientRect();
    return { height: rect.height, avatar: avatar.width, ellipsis: getComputedStyle(name).textOverflow,
      overflowing: name.scrollWidth > name.clientWidth, sameLine: Math.abs(chipBox.y + chipBox.height / 2 - notifications.y - notifications.height / 2) < 1,
      chipInPlace: name.getBoundingClientRect().right <= chipBox.left && chipBox.right <= notifications.left,
      buttons: [...footer.querySelectorAll('.sidebar-footer-action')].map(button => [button.id, button.offsetWidth, button.offsetHeight, getComputedStyle(button).borderRadius]) };
  });
  const footerHeight = (await dimensions()).height;
  await page.evaluate(() => {
    appState.user.username = 'Long example account name '.repeat(5);
    updateUserIdentityUI();
    userMembershipState.canCheckin = true;
    updateUserAreaWithMembership();
  });
  const button = page.locator('#sidebarCheckinBtn');
  const checkin = Promise.withResolvers();
  await page.route('**/api/user/checkin', async route => {
    await checkin.promise;
    await route.fulfill({ status: 503, json: { error: 'Retry later' } });
  }, { times: 1 });
  assert.match(await button.getAttribute('aria-label'), /\+20/);
  await Promise.all([
    page.waitForRequest(request => request.url().endsWith('/api/user/checkin') && request.method() === 'POST'),
    button.click()
  ]);
  for (const [language, files, settings, pending] of [
    ['en', 'Files', 'Settings', 'Checking in…'], ['zh-TW', '檔案', '設定', '簽到中…'], ['zh-CN', '文件', '设置', '签到中…']
  ]) {
    await page.evaluate(language => setLanguage(language, { persist: false }), language);
    const measure = await dimensions();
    assert.equal(measure.height, footerHeight);
    assert.ok(footerHeight >= 48 && footerHeight <= 54);
    assert.equal(measure.avatar, 32);
    assert.ok(measure.overflowing && measure.sameLine && measure.chipInPlace);
    assert.equal(measure.ellipsis, 'ellipsis');
    assert.deepEqual(measure.buttons, ['sidebarNotificationBtn', 'fileLibraryEntry', 'sidebarSettingsBtn'].map(id => [id, 36, 36, '50%']));
    assert.equal(await page.locator('#fileLibraryEntry').getAttribute('aria-label'), files);
    assert.equal(await page.locator('#sidebarSettingsBtn').getAttribute('aria-label'), settings);
    assert.equal(await button.getAttribute('aria-label'), pending);
    assert.equal(await button.getAttribute('aria-busy'), 'true');
    assert.equal(await button.isDisabled(), true);
    assert.equal(await button.textContent().then(value => value.trim()), '+20');
    assert.deepEqual(await dimensions(), measure);
  }
  checkin.resolve();
  await page.locator('#raiCheckinDialogConfirm').click();
  await page.locator('#raiCheckinDialogBackdrop').waitFor({ state: 'hidden' });
  assert.equal(await button.getAttribute('aria-busy'), null);
  assert.equal(await button.isEnabled(), true);
  assert.match(await button.getAttribute('aria-label'), /\+20/);
  assert.equal(await page.locator('.home-action-rail, [data-home-action]').count(), 0);
  if (screenshotDir && mobile) {
    for (const theme of ['dark', 'light']) {
      await page.evaluate(theme => setTheme(theme), theme);
      await page.screenshot({ path: path.join(screenshotDir, 'sidebar-mobile-' + engineName + '-' + theme + '.png'), animations: 'disabled' });
    }
  }
  console.log('PASS sidebar header/search, single-line footer, and localized check-in geometry');
}

async function checkMobileDrawer(page, activate) {
  const menu = page.locator('.hamburger-btn');
  const newChat = page.locator('.mobile-new-chat-btn');
  const drawer = page.locator('#sidebar');
  const scrim = page.locator('#mobileOverlay');
  const waitForRest = () => page.waitForFunction(() => ['sidebar', 'mobileOverlay'].every(id => !document.getElementById(id).getAnimations().length));
  assert.equal(await page.locator('#mobileHeader button').count(), 2);
  for (const right of [false, true]) {
    await page.evaluate(right => document.documentElement.classList.toggle('hand-right', right), right);
    const [menuBox, newBox] = await Promise.all([menu.boundingBox(), newChat.boundingBox()]);
    assert.equal(menuBox.width, menuBox.height);
    assert.equal(menuBox.width, newBox.width);
    assert.equal(menuBox.x > newBox.x, right);
    await activate(menu);
    await waitForRest();
    assert.equal(await menu.getAttribute('aria-expanded'), 'true');
    const [panel, backdrop, app] = await Promise.all([drawer.boundingBox(), scrim.boundingBox(), page.locator('#appContainer').boundingBox()]);
    assert.deepEqual(backdrop, app);
    assert.ok(Math.abs(right ? panel.x + panel.width - app.x - app.width : panel.x - app.x) < 1);
    const x = right ? 6 : app.width - 6;
    const y = app.height / 2;
    await page.evaluate(({ x, y }) => {
      window.backgroundTaps = 0;
      const target = document.createElement('button');
      target.style.cssText = 'position:absolute;z-index:20;width:20px;height:20px;left:' + (x - 3) + 'px;top:' + (y - 3) + 'px';
      target.addEventListener('click', () => window.backgroundTaps++);
      document.getElementById('appContainer').appendChild(target);
      target.id = 'drawerClickThroughProbe';
    }, { x, y });
    await page.touchscreen.tap(x, y);
    assert.equal(await menu.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.evaluate(() => backgroundTaps), 0);
    await waitForRest();
    assert.equal(await scrim.evaluate(element => getComputedStyle(element).visibility), 'hidden');
    await page.touchscreen.tap(x, y);
    assert.equal(await page.evaluate(() => backgroundTaps), 1, 'background click resumes after the drawer closes');
    await page.locator('#drawerClickThroughProbe').evaluate(button => button.remove());
  }

  const testDrag = (right, cancel) => page.evaluate(async ({ right, cancel }) => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('mobileOverlay');
    const target = document.querySelector('.chat-container');
    const from = right ? innerWidth - 32 : 32;
    const to = from + (right ? -1 : 1) * (cancel ? 44 : 120);
    function touch(type, x) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', { value: /touch(?:end|cancel)/.test(type) ? [] : [{ clientX: x, clientY: 340 }] });
      target.dispatchEvent(event);
    }
    touch('touchstart', from);
    touch('touchmove', to);
    await frame();
    const width = sidebar.getBoundingClientRect().width;
    const track = Number(getComputedStyle(overlay).opacity);
    const offset = Math.abs(new DOMMatrix(getComputedStyle(sidebar).transform).m41);
    touch(cancel ? 'touchcancel' : 'touchend', to);
    const settle = sidebar.getAnimations().find(animation => animation.transitionProperty === 'transform');
    const fade = overlay.getAnimations().find(animation => animation.transitionProperty === 'opacity');
    await Promise.all([settle?.finished, fade?.finished]);
    const out = { synchronized: Math.abs(track - (1 - offset / width)) < .01, duration: settle?.effect.getTiming().duration,
      fadeDuration: fade?.effect.getTiming().duration, open: appState.sidebarOpen, right: sidebar.classList.contains('swipe-from-right') };
    closeSidebar();
    return out;
  }, { right, cancel });
  for (const right of [false, true]) for (const cancel of [false, true]) {
    assert.deepEqual(await testDrag(right, cancel), { synchronized: true, duration: 290, fadeDuration: 290, open: !cancel, right });
    await waitForRest();
  }
  await page.evaluate(() => document.documentElement.classList.remove('hand-right'));
  await activate(menu);
  await menu.focus();
  await page.keyboard.press('Escape');
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  await waitForRest();
  await activate(menu);
  await waitForRest();
  console.log('PASS mobile drawer: mirrored controls, full scrim, no click-through, drag and settle, Escape');
}

async function checkSidebar(browser, viewport, mobile, engineName) {
  const context = await browser.newContext({ viewport, locale: 'zh-CN', isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
  try {
    await context.addInitScript(() => localStorage.setItem('rai.sidebar.folders.open', '1'));
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const { promise: folderResponse, resolve: releaseFolderResponse } = Promise.withResolvers();
    await page.route('**/*', async route => {
      const { origin: requestOrigin, pathname } = new URL(route.request().url());
      if (requestOrigin !== origin) return route.abort();
      if (pathname === '/api/conversation-folders/inbox/sessions') {
        await folderResponse;
        return route.fulfill({ json: { sessions: sessions('nested') } });
      }
      if (pathname === '/api/files') {
        return route.fulfill({ json: { success: true, files: [{ id: 'sample', fileName: '验收样例.txt', size: 1024 }] } });
      }
      if (pathname.startsWith('/api/')) return route.fulfill({ status: 401, json: {} });
      const file = path.resolve(publicRoot, '.' + (pathname === '/' ? '/index.html' : pathname));
      if (file.startsWith(publicRoot + path.sep) && fs.existsSync(file)) return route.fulfill({ path: file });
      return route.fulfill({ status: 404 });
    });
    await page.goto(origin);
    await page.waitForFunction(() => document.documentElement.dataset.raiAuthState === 'anonymous');
    await page.evaluate(({ ordinary, pinned }) => {
      appState.user = { id: 1 };
      appState.confirmedCacheUserId = '1';
      appState.token = 'sidebar-fixture';
      appState.sessions = ordinary;
      appState.sessionsPagination.hasMore = false;
      appState.pinnedSessions = pinned;
      appState.conversationFolders = [{ id: 'inbox', name: '收纳文件夹', sessionCount: 2 }];
      showApp();
      renderSessions();
      renderConversationFolders();
    }, { ordinary: sessions('ordinary'), pinned: sessions('pinned') });

    const activate = locator => mobile ? locator.tap() : locator.click();
    if (mobile) await checkMobileDrawer(page, activate);
    await checkSidebarChrome(page, mobile, engineName);
    const panel = page.locator(folderPanel);
    await activate(page.locator(folderRow));
    await page.locator(`${folderPanel}.expanded`).waitFor({ state: 'attached' });
    await activate(page.locator(folderRow));
    releaseFolderResponse();
    await panel.locator('.session-item').last().waitFor({ state: 'attached' });
    const closedHeight = await panel.evaluate(async element => {
      await Promise.all(element.getAnimations().map(animation => animation.finished));
      return element.getBoundingClientRect().height;
    });
    assert.equal(closedHeight, 0, 'a late response must leave the collapsed folder closed');

    await activate(page.locator(folderRow));
    await page.waitForFunction(selector => {
      const panel = document.querySelector(selector);
      return panel.children.length === 2 && panel.clientHeight > 0 && panel.clientHeight === panel.scrollHeight;
    }, folderPanel);

    const groupTitles = await page.locator(
      '#conversationFoldersToggle .sidebar-group-title, #sessionsGroupToggle .sidebar-group-title'
    ).evaluateAll(titles => titles.map(title => title.getBoundingClientRect().left));
    const titleX = async locator => {
      const bounds = await locator.boundingBox();
      assert.ok(bounds?.width > 0 && bounds.height > 0, `${locator}: title must have a visible box`);
      return bounds.x;
    };
    const folder = page.locator(folderRow);
    const folderX = await titleX(folder.locator('span'));
    assert.equal(groupTitles.length, 2);
    assert.equal(groupTitles[0], groupTitles[1], 'top-level headings share one title column');
    if (mobile) {
      assert.ok(groupTitles[0] < folderX, 'mobile retains the indented folder title');
    } else {
      assert.equal(folderX - (await folder.boundingBox()).x, 12, 'desktop folder titles use the compact 12px inset');
      assert.ok(folderX < groupTitles[0], 'desktop titles reclaim the top-level icon column');
    }
    for (const { name, container } of levels) {
      const plain = page.locator(`${container} [data-session-id="${name}-plain"]`);
      const canvas = page.locator(`${container} [data-session-id="${name}-canvas"]`);
      assert.equal(await plain.locator('.session-canvas-marker').count(), 0);
      await canvas.locator('.session-canvas-marker').waitFor();
      await canvas.getByRole('button', { name: 'Conversation menu' }).waitFor();
      const plainX = await titleX(plain.locator('.session-title'));
      const canvasX = await titleX(canvas.locator('.session-title'));
      const canvasXWithoutMenu = await canvas.evaluate(row => {
        const menu = row.querySelector('.session-menu-btn');
        menu.style.display = 'none';
        const { left } = row.querySelector('.session-title').getBoundingClientRect();
        menu.style.removeProperty('display');
        return left;
      });
      assert.ok(Math.abs(plainX - canvasX) <= 0.5, `${name}: icon must preserve the title start`);
      assert.ok(Math.abs(canvasX - canvasXWithoutMenu) <= 0.5, `${name}: menu must preserve the title start`);
      if (name === 'nested') {
        if (mobile) assert.ok(plainX > folderX, 'mobile folder conversations must start deeper');
        else assert.equal(plainX - folderX, 8, 'desktop folder conversations use a single 8px nesting step');
      } else {
        assert.ok(Math.abs(plainX - folderX) <= 0.5, `${name}: direct titles must line up with the folder`);
      }
    }

    await activate(page.locator(folderRow));
    await page.waitForFunction(selector => {
      const panel = document.querySelector(selector);
      return panel.getBoundingClientRect().height === 0 && getComputedStyle(panel).visibility === 'hidden';
    }, folderPanel);
    assert.equal(await page.locator(folderPanel).getByRole('button', { name: 'Conversation menu' }).count(), 0);
    await activate(page.locator(folderRow));
    await page.waitForFunction(selector => document.querySelector(selector).getBoundingClientRect().height > 0, folderPanel);
    console.log(`PASS ${viewport.width}×${viewport.height}: sidebar title alignment and folder collapse/reopen`);
    await checkFileEntry(page, activate, mobile, engineName);
    if (!mobile) await checkChatIndex(page);
  } finally {
    await context.close();
  }
}

async function main() {
  const engine = process.env.RAI_BROWSER_ENGINE === 'webkit' ? webkit : chromium;
  if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });
  const browser = await engine.launch();
  try {
    console.log(`Running headless ${engine.name()} ${browser.version()}`);
    await checkSidebar(browser, { width: 1440, height: 900 }, false, engine.name());
    await checkSidebar(browser, { width: 393, height: 852 }, true, engine.name());
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
