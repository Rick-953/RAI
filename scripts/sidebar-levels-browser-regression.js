'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

const publicRoot = path.resolve(__dirname, '../public');
const origin = 'http://sidebar.test';
const folderRow = '.conversation-folder-row';
const folderPanel = '.conversation-folder-sessions';
const levels = [
  { name: 'ordinary', container: '#sessionsContainer' },
  { name: 'pinned', container: '#pinnedSessionsContainer' },
  { name: 'nested', container: folderPanel }
];

function sessions(name) {
  return [
    { id: `${name}-plain`, title: 'Short chat', created_at: new Date().toISOString() },
    { id: `${name}-canvas`, title: 'A long conversation title that must fit beside the menu', has_canvas: 1 }
  ];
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
  await last.hover();
  await checkTransition('[data-index="2"]', 'width');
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
  await checkTransition('[data-index="2"]', 'width');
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

async function checkSidebar(browser, viewport, mobile) {
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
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
      if (pathname.startsWith('/api/')) return route.fulfill({ status: 401, json: {} });
      const file = path.resolve(publicRoot, '.' + (pathname === '/' ? '/index.html' : pathname));
      if (file.startsWith(publicRoot + path.sep) && fs.existsSync(file)) return route.fulfill({ path: file });
      return route.fulfill({ status: 404 });
    });
    await page.goto(origin);
    await page.waitForFunction(() => document.documentElement.dataset.raiAuthState === 'anonymous');
    await page.evaluate(({ ordinary, pinned }) => {
      appState.user = { id: 1 };
      appState.token = 'sidebar-fixture';
      appState.sessions = ordinary;
      appState.pinnedSessions = pinned;
      appState.conversationFolders = [{ id: 'inbox', name: 'Inbox folder', sessionCount: 2 }];
      showApp();
      renderSessions();
      renderConversationFolders();
    }, { ordinary: sessions('ordinary'), pinned: sessions('pinned') });

    const activate = locator => mobile ? locator.tap() : locator.click();
    if (mobile) await activate(page.locator('.hamburger-btn'));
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
      '#conversationFoldersToggle .sidebar-group-title, .sidebar-group-header:has(#sessionsToggle) .sidebar-group-title'
    ).evaluateAll(titles => titles.map(title => title.getBoundingClientRect().left));
    const titleX = async locator => {
      const bounds = await locator.boundingBox();
      assert.ok(bounds?.width > 0 && bounds.height > 0, 'title must have a visible box');
      return bounds.x;
    };
    const folderX = await titleX(page.locator(`${folderRow} > span`));
    assert.equal(groupTitles.length, 2);
    for (const groupX of groupTitles) assert.ok(groupX < folderX, 'level one precedes the folder title');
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
      if (name === 'nested') assert.ok(plainX > folderX, 'folder conversations must start deeper');
      else assert.ok(Math.abs(plainX - folderX) <= 0.5, `${name}: direct titles must line up with the folder`);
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
    if (!mobile) await checkChatIndex(page);
  } finally {
    await context.close();
  }
}

async function main() {
  const engine = process.env.RAI_BROWSER_ENGINE === 'webkit' ? webkit : chromium;
  const browser = await engine.launch();
  try {
    await checkSidebar(browser, { width: 1440, height: 900 }, false);
    await checkSidebar(browser, { width: 393, height: 852 }, true);
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
