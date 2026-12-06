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
