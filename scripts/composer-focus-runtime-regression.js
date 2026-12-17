'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium, webkit } = require('playwright');
const engine = process.env.RAI_BROWSER_ENGINE === 'webkit' ? webkit : chromium;
const root = path.resolve(__dirname, '../public');
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (pathname.startsWith('/api/')) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{}'); return;
  }
  const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!file.startsWith(root + path.sep)) { res.writeHead(404); res.end(); return; }
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
  res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
  fs.createReadStream(file).on('error', () => { res.writeHead(404); res.end(); }).pipe(res);
});
const cases = [
  { platform: 'windows', width: 1280, height: 800, ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130 Safari/537.36' },
  { platform: 'macos', width: 1280, height: 800, ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/18 Safari/605.1.15' },
  { platform: 'android', width: 412, height: 915, ua: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/130 Mobile Safari/537.36' },
  { platform: 'ios', width: 393, height: 852, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1' },
  { platform: 'ios', width: 393, height: 852, standalone: true, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1' }
];
async function checkKeyboardFollowup(page) {
  const input = page.locator('#messageInput');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  let requests = 0;
  const respond = async route => {
    const followup = ++requests > 1;
    const events = [{ type: 'content', content: '可以，先看看明早的天气和日出时间。' }, { type: 'done' }];
    if (followup) events.unshift({ type: 'reasoning', content: '先确定路线。' });
    await new Promise(resolve => setTimeout(resolve, followup ? 145 : 620));
    await route.fulfill({ contentType: 'text/event-stream', body: events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') });
  };
  await page.route('**/api/chat/stream', respond);
  await page.evaluate(() => {
    appState.messages = [];
    renderMessages();
    Object.defineProperties(visualViewport, {
      height: { value: 407, configurable: true }, offsetTop: { value: 160, configurable: true }
    });
  });
  for (const [index, question] of ['明天适合徒步吗？', '你确定吗？', '再看看其他路线'].entries()) {
    await input.tap();
    await page.evaluate(() => {
      appState.thinkingMode = appState.messages.length > 0;
      visualViewport.dispatchEvent(new Event('resize'));
    });
    await input.fill(question);
    await page.waitForTimeout(100);
    await page.locator('#sendBtn').tap();
    await page.locator('.draft-flight').waitFor({ state: 'attached', timeout: 750 });
    assert.equal(await page.locator('#modelDropdownMenu.active').count(), 0, 'send tap must not activate the re-docked model picker');
    if (index === 2) {
      await page.waitForFunction(() => !appState.isStreaming);
      await page.waitForTimeout(50);
      await page.evaluate(() => {
        const chat = getChatScrollElement();
        for (const [type, clientY] of [['touchstart', 330], ['touchmove', 365], ['touchend', 365]]) {
          const event = new Event(type, { bubbles: true });
          Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [{ clientX: 100, clientY }] });
          chat.dispatchEvent(event);
          if (type === 'touchmove') chat.scrollTop = 0;
        }
      });
      await page.locator('.draft-flight').waitFor({ state: 'detached', timeout: 450 });
      assert.equal(await page.evaluate(() => appState.scrollFollowMode), 'pausedByUser');
    } else {
      await page.waitForTimeout(750);
      assert.equal(await page.locator('.draft-flight').count(), 1, 'WebKit hint relocation must not interrupt flight');
      assert.equal(await page.evaluate(() => appState.scrollFollowMode), 'following');
      await page.locator('.draft-flight').waitFor({ state: 'detached', timeout: 550 });
    }
  }
  assert.equal(requests, 3);
  await page.unroute('**/api/chat/stream', respond);
  await page.evaluate(() => {
    appState.thinkingMode = false;
    delete visualViewport.height;
    delete visualViewport.offsetTop;
    visualViewport.dispatchEvent(new Event('resize'));
  });
}

async function checkChatCapsule(page) {
  const samples = await page.evaluate(() => {
    const plate = document.querySelector('#inputContainer .composer-plate');
    const input = document.getElementById('messageInput');
    const stop = document.getElementById('stopBtn');
    const send = document.getElementById('sendBtn');
    const sendDisplay = send.style.display;
    const display = stop.style.display;
    const measure = (state, value) => {
      input.value = value;
      autoResizeInput();
      const box = plate.getBoundingClientRect();
      const left = document.getElementById('moreBtn').getBoundingClientRect();
      const right = (stop.offsetWidth ? stop : send).getBoundingClientRect();
      return { state, height: box.height, radius: getComputedStyle(plate).borderRadius, offsets: [
        left.x + left.width / 2 - box.left, box.bottom - left.y - left.height / 2,
        box.right - right.x - right.width / 2, box.bottom - right.y - right.height / 2
      ] };
    };
    const results = [measure('empty', ''), measure('typing', '追问')];
    stop.style.display = 'flex';
    send.style.display = 'none';
    results.push(measure('streaming', ''));
    stop.style.display = display;
    send.style.display = sendDisplay;
    results.push(measure('expanded', '第一行\n第二行\n第三行'));
    currentAttachments.push({ type: 'file', fileName: 'report.txt', size: 140 });
    updateAttachmentUI();
    const card = document.querySelector('#attachmentPreview .attachment-preview');
    for (const animation of card.getAnimations()) animation.finish();
    const rect = card.getBoundingClientRect();
    const outer = plate.getBoundingClientRect();
    const radius = parseFloat(getComputedStyle(card).borderTopLeftRadius);
    const cardMetrics = [rect.height / 2, radius, 30 - (rect.left - outer.left),
      30 - (rect.top - outer.top), 30 - (outer.right - rect.right)];
    currentAttachments.pop();
    updateAttachmentUI();
    results.push(measure('collapsed', ''));
    return { results, cardMetrics };
  });
  const { results, cardMetrics } = samples;
  assert.ok(cardMetrics.every(value => Math.abs(value - cardMetrics[0]) < 0.5), JSON.stringify(cardMetrics));
  for (const sample of results) {
    assert.equal(sample.radius, '30px');
    assert.ok(sample.state === 'expanded' ? sample.height > 60 : sample.height === 60, JSON.stringify(sample));
    assert.ok(sample.offsets.every(distance => Math.abs(distance - 30) < 0.5), JSON.stringify(sample));
  }
}

async function testCase(browser, url, fixture) {
  const mobile = fixture.width <= 768;
  const ctx = await browser.newContext({ viewport: { width: fixture.width, height: fixture.height }, userAgent: fixture.ua, hasTouch: mobile, serviceWorkers: 'block' });
  try {
    await ctx.addInitScript(({ platform, standalone }) => {
      const platforms = { windows: 'Win32', macos: 'MacIntel', android: 'Linux armv8l', ios: 'iPhone' };
      Object.defineProperty(navigator, 'platform', { get: () => platforms[platform], configurable: true });
      Object.defineProperty(navigator, 'userAgentData', { get: () => undefined, configurable: true });
      if (standalone) Object.defineProperty(navigator, 'standalone', { get: () => true, configurable: true });
    }, fixture);
    const page = await ctx.newPage();
    // No account, provider request or paid model is involved, even against live assets.
    const chatCalls = [];
    await page.route('**/api/**', route => {
      if (/\/chat(?:\/|\?|$)/.test(new URL(route.request().url()).pathname)) chatCalls.push(route.request().url());
      return route.fulfill({ status: 401, contentType: 'application/json', body: '{}' });
    });
    await page.goto(url);
    await page.waitForFunction(() => typeof handleInputContainerClick === 'function' && document.documentElement.dataset.raiAuthState === 'anonymous');
    await page.evaluate(() => showApp());
    const input = page.locator('#messageInput');
    let checked = 0;
    let firstSendRequests = 0;
    await page.route('**/api/chat/stream', async route => {
      firstSendRequests++;
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body:
        'data: {"type":"content","content":"沿运河散步，沿途停下看一看。"}\n\ndata: {"type":"done"}\n\n' });
    });
    for (const reduced of [false, true]) {
      await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
      await input.fill(reduced ? '减少动态时发送一条消息' : '第一条消息从中央输入框发送');
      const trace = await page.evaluate(() => {
        const composer = document.getElementById('inputContainer');
        const before = composer.getBoundingClientRect();
        const sample = [];
        const origin = document.getElementById('messageInput').getBoundingClientRect();
        window.flightFrames = [];
        const started = performance.now();
        const frame = () => {
          const bounds = composer.getBoundingClientRect();
          const bubble = document.querySelector('.draft-flight');
          if (bubble) {
            const target = document.querySelector('.message.user .draft-in-flight');
            const rect = bubble.getBoundingClientRect();
            const style = getComputedStyle(bubble);
            const destination = target?.getBoundingClientRect();
            flightFrames.push({
              plateTransform: getComputedStyle(composer.querySelector('.composer-plate')).transform,
              time: performance.now(),
              replyVisible: !!document.querySelector('.message.assistant .message-text')?.innerText.trim(),
              x: rect.left + parseFloat(style.paddingLeft), y: rect.top + parseFloat(style.paddingTop),
              distance: destination && Math.hypot(rect.left - destination.left, rect.top - destination.top),
              perspective: !new DOMMatrix(style.transform).is2D,
              single: target && getComputedStyle(target).opacity === '0' && bubble.inert && style.pointerEvents === 'none'
            });
          }
          sample.push([Math.round(performance.now() - started), Math.round(bounds.top), Math.round(bounds.height)]);
          window.firstSendSamples = sample;
          if (bubble || (!flightFrames.length && performance.now() - started < 1200)) requestAnimationFrame(frame);
        };
        requestAnimationFrame(frame);
        appState.user = { id: 99001, username: 'Mira', name: 'Mira', nickname: 'Mira', display_name: 'Mira', email: 'mira@example.org' };
        appState.confirmedCacheUserId = String(appState.user.id);
        appState.token = 'composer-fixture-only';
        appState.currentSession = null;
        appState.currentSessionMemoryMode = 'classic-temp';
        appState.isStreaming = false;
        appState.sendStarting = false;
        appState.messages = [];
        window.messageInputBeforeFirstSend = document.getElementById('messageInput');
        window.ensureCurrentSessionPromptIdentity = async () => {};
        window.firstSendCompletion = sendMessage();
        return { start: Math.round(before.top), x: origin.left, y: origin.top };
      });
      await page.evaluate(() => window.firstSendCompletion);
      await page.waitForFunction(() => !document.querySelector('.draft-flight, .draft-in-flight'), null, { timeout: 3000 });
      if (reduced) await page.waitForTimeout(340);
      const outcome = await page.evaluate(() => ({
        bottom: Math.round(document.getElementById('inputContainer').getBoundingClientRect().top),
        stableInput: document.getElementById('messageInput') === window.messageInputBeforeFirstSend,
        home: document.body.classList.contains('home-screen-active'),
        roles: appState.messages.map(message => message.role)
      }));
      const finalTop = await page.locator('#inputContainer').evaluate(element => Math.round(element.getBoundingClientRect().top));
      const frames = await page.evaluate(() => window.firstSendSamples || []);
      const flight = await page.evaluate(() => flightFrames);
      const sampleCount = frames.length;
      assert.equal(firstSendRequests, reduced ? 2 : 1, 'each accepted first message sends once');
      assert.deepEqual(outcome.roles, ['user', 'assistant']);
      assert.equal(await page.locator('#messagesList .loading-status').count(), 0, 'completed replies release their loading indicator');
      assert.equal(outcome.home, false);
      assert.equal(outcome.stableInput, true);
      if (reduced) {
        assert.equal(flight.length, 0);
        assert.equal(finalTop, outcome.bottom);
        assert.ok(sampleCount >= 1);
      } else {
        assert.ok(flight.length >= 3 && flight.every(frame => frame.single), JSON.stringify(flight));
        assert.ok(flight.every(frame => frame.plateTransform === 'none'), 'docking keeps circular corners');
        await checkChatCapsule(page);
        const flightMs = flight.at(-1).time - flight[0].time;
        assert.ok(flightMs >= 850 && flightMs <= 1150, 'one second including the settling tail: ' + flightMs);
        assert.ok(flight.some(frame => frame.replyVisible), 'fast responses render before landing');
        assert.ok(Math.hypot(flight[0].x - trace.x, flight[0].y - trace.y) < 3, JSON.stringify({ trace, flight }));
        assert.ok(flight.some(frame => frame.perspective) && flight.at(-1).distance < 10, JSON.stringify(flight));
        const movement = [...new Set(frames.map(frame => frame[1]))];
        assert.ok(sampleCount >= 6, 'first send samples the composer across animation frames');
        assert.ok(movement.length >= 5, JSON.stringify({ trace, frames, outcome, finalTop }));
        assert.ok(finalTop >= trace.start + 120, JSON.stringify({ trace, outcome, finalTop }));
        assert.equal(finalTop, outcome.bottom);
        const assistant = page.locator('#messagesList .message.assistant').last();
        const more = assistant.locator('.message-more');
        assert.equal(await more.getAttribute('aria-expanded'), 'false');
        await more.focus();
        await page.keyboard.press('Enter');
        assert.equal(await more.getAttribute('aria-expanded'), 'true');
        assert.equal(await assistant.locator('.message-extra-actions .delete-btn').count(), 1);
        await page.keyboard.press('Escape');
        assert.equal(await more.getAttribute('aria-expanded'), 'false');
        const detailsToggle = assistant.locator('.message-details-toggle');
        assert.ok(await detailsToggle.getAttribute('aria-label'));
        const detailsId = await detailsToggle.getAttribute('aria-controls');
        assert.equal(await page.locator('#' + detailsId).getAttribute('hidden'), '');
        await detailsToggle.click();
        assert.equal(await detailsToggle.getAttribute('aria-expanded'), 'true');
        assert.equal(await page.locator('#' + detailsId).isVisible(), true);
        await page.keyboard.press('Escape');
        await page.locator('#' + detailsId).waitFor({ state: 'hidden' });
        console.log('PASS first-send center-to-dock, message tools, keyboard dismiss and details', fixture.platform);
      }
      if (reduced && fixture.platform === 'ios' && !fixture.standalone) {
        await checkKeyboardFollowup(page);
      }
      if (reduced && fixture.platform === 'windows') {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        for (const draft of ['First follow-up', 'Second follow-up']) {
          await input.fill(draft);
          await page.evaluate(() => sendMessage());
          assert.equal(await page.locator('.draft-flight').count(), 1);
          assert.equal(await page.locator('.draft-in-flight').count(), 1);
          assert.equal(await page.locator('.draft-flight').innerText(), draft);
        }
        await page.evaluate(() => advanceSessionNavigation());
        await page.waitForFunction(() => !document.querySelector('.draft-flight, .draft-in-flight'), null, { timeout: 500 });
      }
      await page.evaluate(() => {
        appState.messages = [];
        appState.currentSessionMemoryMode = null;
        showWelcome();
        renderMessages();
        document.getElementById('messageInput').blur();
      });
    }
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' });
    for (const theme of ['light', 'dark']) {
      for (const hand of ['left', 'right']) {
        await page.evaluate(({ theme, hand }) => {
          document.documentElement.setAttribute('data-theme', theme);
          appState.handednessEnabled = true; appState.handedness = hand; applyHandednessLayout();
          document.getElementById('messageInput').value = '';
          autoResizeInput();
        }, { theme, hand });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const points = await page.evaluate(mobile => {
          const container = document.getElementById('inputContainer');
          const rect = container.getBoundingClientRect();
          const candidates = [];
          // Surface padding, the input row and button-to-button gaps are hit-tested.
          for (const y of [rect.top + 12, rect.top + rect.height / 2, rect.bottom - 12]) {
            for (const fraction of [0.03, 0.15, 0.25, 0.35, 0.5, 0.65, 0.75, 0.85, 0.97]) candidates.push({ x: rect.left + rect.width * fraction, y });
          }
          const model = container.querySelector('.model-selector');
          if (model?.getBoundingClientRect().width) {
            const r = model.getBoundingClientRect();
            candidates.push({ x: r.left + r.width / 2, y: r.bottom - 1 });
          }
          const interactive = 'button, a, input, textarea, select, [role="button"], [role="menuitem"], [role="slider"], [data-rai-click], .more-menu, .model-dropdown-menu';
          // Mobile engines deliberately snap touches near buttons to those controls.
          // Keep touch fixtures outside that native hit-slop, while mouse tests cover all gaps.
          const controls = mobile ? Array.from(container.querySelectorAll('button,[role="button"]')).map(el => el.getBoundingClientRect()).filter(r => r.width && r.height) : [];
          return candidates.map(point => ({ ...point, target: document.elementFromPoint(point.x, point.y) })).filter(point => point.target && container.contains(point.target) && !point.target.closest(interactive) && !controls.some(r => point.x >= r.left - 24 && point.x <= r.right + 24 && point.y >= r.top - 24 && point.y <= r.bottom + 24)).map(({ x, y, target }) => ({ x, y, target: target.className }));
        }, mobile);
        assert.ok(points.length >= 5, JSON.stringify({ fixture, theme, hand, points }));
        for (const point of points) {
          await page.evaluate(() => document.getElementById('messageInput').blur());
          if (mobile) {
            await page.touchscreen.tap(point.x, point.y);
          } else {
            await page.mouse.move(point.x, point.y);
            await page.mouse.down();
            assert.equal(await input.evaluate(el => document.activeElement === el), true, 'focus within pointer gesture: ' + JSON.stringify(point));
            await page.mouse.up();
          }
          assert.equal(await input.evaluate(el => document.activeElement === el), true, 'blank hit: ' + JSON.stringify({ fixture, theme, hand, point }));
          await page.keyboard.insertText('输入');
          assert.ok((await input.inputValue()).endsWith('输入'));
          checked++;
        }
      }
    }
    // Entry autofocus can still be pending when the user selects text to delete.
    // Exercise the actual timer, then native deletion, so a caret reset is visible.
    await page.evaluate(() => {
      const target = document.getElementById('messageInput');
      target.value = 'new draft';
      target.focus({ preventScroll: true });
      focusEntryTextInput('selected-text-regression', { delay: 0 });
      target.setSelectionRange(0, target.value.length);
    });
    await page.waitForFunction(() => appState.entryAutofocusTimer === null);
    assert.deepEqual(await input.evaluate(el => [el.selectionStart, el.selectionEnd]), [0, 9], 'entry timer preserves user selection');
    await page.keyboard.press('Backspace');
    assert.equal(await input.inputValue(), '', 'native deletion after entry timer clears the selected draft');

    // The reasoning range must align capability labels, ticks, native stops and request settings.
    await page.evaluate(() => {
      appState.handednessEnabled = false; applyHandednessLayout();
      appState.selectedModel = 'gpt-6-luna'; appState.thinkingMode = true; setReasoningProfile('low');
      updateModelControls(); appState.thinkingMode = false; updateToolbarUI();
    });
    await page.locator('#moreBtn').click();
    const choices = page.locator('#reasoningProfileChoices');
    const slider = page.locator('#reasoningProfileSlider');
    assert.equal(await slider.isDisabled(), true, 'reasoning range is disabled while thinking is off');
    assert.equal(await choices.getAttribute('aria-hidden'), 'true');
    await page.locator('.reasoning-profile-header').click();
    await slider.waitFor({ state: 'visible' });
    await page.evaluate(() => { appState.selectedModel = 'gpt-6.2-sol'; appState.thinkingMode = true; appState.reasoningProfile = 'low'; updateModelControls(); });
    const profiles = ['low','medium','high','xhigh','max','ultra','ultra-plus','ultra-max'];
    assert.deepEqual(await page.locator('#reasoningProfileTicks [data-profile]').evaluateAll(ticks => ticks.map(tick => tick.dataset.profile)), profiles);
    assert.equal(await slider.getAttribute('min'), '0');
    assert.equal(await slider.getAttribute('max'), String(profiles.length - 1));
    const alignment = await page.evaluate(() => {
      const slider = document.getElementById('reasoningProfileSlider');
      const rect = slider.getBoundingClientRect();
      const thumb = parseFloat(getComputedStyle(slider).getPropertyValue('--reasoning-thumb-size'));
      return Array.from(document.querySelectorAll('#reasoningProfileTicks [data-profile]')).map((tick, index, ticks) => {
        const bounds = element => element.getBoundingClientRect();
        const center = element => bounds(element).left + bounds(element).width / 2;
        const expected = rect.left + thumb / 2 + index / (ticks.length - 1) * (rect.width - thumb);
        return { profile: tick.dataset.profile, tick: center(tick), expected };
      });
    });
    for (const stop of alignment) {
      assert.ok(Math.abs(stop.tick - stop.expected) < 1.5, JSON.stringify({ fixture, stop }));
    }
    for (const [index, profile] of profiles.entries()) {
      await slider.press(index === 0 ? 'Home' : 'ArrowRight');
      const state = await page.evaluate(() => ({ profile: appState.reasoningProfile,
        label: document.querySelector('#reasoningProfileValue')?.dataset.profile,
        tick: document.querySelector('#reasoningProfileTicks .active')?.dataset.profile,
        request: resolveSendRequestConfig(), value: document.getElementById('reasoningProfileSlider').getAttribute('aria-valuetext') }));
      assert.equal(await slider.inputValue(), String(index));
      assert.equal(state.profile, profile); assert.equal(state.label, profile); assert.equal(state.tick, profile);
      const handle = await choices.locator('.reasoning-profile-handle').boundingBox();
      assert.ok(Math.abs(handle.x + handle.width - alignment[index].expected) < 1.5,
        'the painted handle aligns with the native stop for ' + profile);
      assert.equal(state.request.researchMode, index < 5 ? 'off' : index === 5 ? 'fast' : 'deep');
      assert.equal(state.value, await page.locator('#reasoningProfileValue').textContent());
      assert.equal(await page.locator('#moreMenu').evaluate(menu => menu.classList.contains('active')), true);
    }
    await slider.press('Home');
    if (mobile) {
      const rect = await slider.boundingBox();
      await page.evaluate(() => {
        const slider = document.getElementById('reasoningProfileSlider');
        const originalSetReasoningProfile = setReasoningProfile;
        window.reasoningSliderCommits = [];
        setReasoningProfile = profile => {
          window.reasoningSliderCommits.push(profile);
          return originalSetReasoningProfile(profile);
        };
        window.reasoningSliderEvents = [];
        ['touchstart', 'touchend', 'pointerdown', 'pointerup', 'click', 'input', 'change'].forEach(type => {
          slider.addEventListener(type, event => window.reasoningSliderEvents.push({
            type, clientX: event.clientX, value: slider.value
          }));
        });
      });
      await page.touchscreen.tap(rect.x + rect.width - 2, rect.y + rect.height / 2);
      await page.waitForFunction(() => appState.reasoningProfile === 'ultra-max');
      const selectedProfile = await page.evaluate(() => ({
        profile: appState.reasoningProfile,
        sliderValue: document.getElementById('reasoningProfileSlider').value,
        commits: window.reasoningSliderCommits,
        events: window.reasoningSliderEvents
      }));
      assert.equal(selectedProfile.profile, 'ultra-max', 'touch picks the highest research stop ' + JSON.stringify(selectedProfile));
      assert.deepEqual(selectedProfile.commits, ['ultra-max'], 'one tap commits one profile');

      const touchSequence = await page.evaluate(async () => {
        const slider = document.getElementById('reasoningProfileSlider');
        const bounds = slider.getBoundingClientRect();
        const y = bounds.top + bounds.height / 2;
        const touch = (type, x, touchY) => {
          const point = { identifier: 1, target: slider, clientX: x, clientY: touchY };
          const event = new Event(type, { bubbles: true, cancelable: true });
          Object.defineProperties(event, {
            touches: { value: type === 'touchend' ? [] : [point] },
            changedTouches: { value: [point] }
          });
          slider.dispatchEvent(event);
          return event.defaultPrevented;
        };
        const afterFallback = () => new Promise(resolve => requestAnimationFrame(resolve));
        const left = bounds.left + 2;
        const right = bounds.right - 2;
        window.reasoningSliderCommits = [];

        // Mimic a native range drag that reports input but omits change on release.
        touch('touchstart', right, y);
        touch('touchmove', left, y);
        slider.value = '2';
        slider.dispatchEvent(new Event('input', { bubbles: true }));
        const preview = {
          active: document.querySelector('#reasoningProfileValue')?.dataset.profile,
          profile: appState.reasoningProfile,
          commits: window.reasoningSliderCommits.slice()
        };
        touch('touchend', left, y);
        await afterFallback();
        slider.dispatchEvent(new Event('change', { bubbles: true }));
        slider.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: right }));
        const drag = { value: slider.value, commits: window.reasoningSliderCommits.slice() };

        window.reasoningSliderCommits = [];
        const prevented = [touch('touchstart', right, y), touch('touchmove', right, y + 60), touch('touchend', right, y + 60)];
        slider.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: right }));
        await afterFallback();
        return { preview, drag, pan: { prevented, value: slider.value, commits: window.reasoningSliderCommits.slice() } };
      });
      assert.deepEqual(touchSequence, {
        preview: { active: profiles[2], profile: 'ultra-max', commits: [] },
        drag: { value: '2', commits: [profiles[2]] },
        pan: { prevented: [false, false, false], value: '2', commits: [] }
      });
      await slider.press('End');
    } else {
      const rect = await slider.boundingBox();
      await page.mouse.move(rect.x + 2, rect.y + rect.height / 2); await page.mouse.down();
      await page.mouse.move(rect.x + rect.width - 2, rect.y + rect.height / 2, { steps: 6 }); await page.mouse.up();
      assert.equal(await page.evaluate(() => appState.reasoningProfile), 'ultra-max', 'pointer drag picks the highest research stop');
    }
    const researchControls = await page.evaluate(() => {
      const select = document.getElementById('researchMasterModelSelect');
      const style = getComputedStyle(select);
      const controls = [select, ...document.querySelectorAll('#researchAgentModelList button')];
      const family = getComputedStyle(document.getElementById('moreMenu')).fontFamily;
      return {
        nativeArrow: style.appearance,
        chevron: select.nextElementSibling?.matches('.disclosure-chevron[aria-hidden="true"]'),
        legible: controls.every(control => {
          const css = getComputedStyle(control);
          return control.offsetHeight >= 44 && css.fontFamily === family && parseFloat(css.fontSize) >= 14
            && css.color !== css.backgroundColor;
        })
      };
    });
    assert.deepEqual(researchControls, { nativeArrow: 'none', chevron: true, legible: true });
    await slider.press('ArrowLeft'); await slider.press('ArrowLeft'); await slider.press('ArrowLeft');
    const names = ['DeepSeek V4.1 Flash', 'GPT 6.2 Sol', 'GPT 6 Luna', 'GPT 6.3 Astra'];
    for (const [lang, label] of [['zh-CN', '最大'], ['zh-TW', '最大'], ['en', 'Max']]) {
      const localized = await page.evaluate(lang => {
        setLanguage(lang); updateToolbarUI(); renderResearchModelControls();
        return {
          label: document.querySelector('#reasoningProfileValue').textContent,
          unclipped: Array.from(document.querySelectorAll('.reasoning-profile-readout')).every(row =>
            row.scrollWidth <= row.clientWidth && row.firstElementChild.offsetTop === row.lastElementChild.offsetTop),
          value: document.querySelector('#reasoningProfileValue')?.dataset.profile,
          profile: appState.reasoningProfile,
          normalized: ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'mixed', ' MAX ', 'bad'].map(normalizeReasoningProfile),
          models: Array.from(document.querySelectorAll('#modelDropdownMenu [data-model]')).filter(el => el.querySelector('.model-menu-name') && ['deepseek-v4.1-flash','gpt-6.2-sol','gpt-6-luna','gpt-6.3-astra'].includes(el.dataset.model)).map(el => ({ name: el.querySelector('.model-menu-name').textContent.trim(), extras: !!el.querySelector('.model-badge,.model-menu-desc') })),
          audio: document.querySelector('#modelDropdownMenu [data-model="gpt-6.3-astra"]').textContent,
          agents: Array.from(document.querySelectorAll('#researchAgentModelList button')).map(el => el.textContent.trim()),
          masters: Array.from(document.querySelectorAll('#researchMasterModelSelect option')).map(el => el.textContent.trim())
        };
      }, lang);
      assert.equal(localized.label, label);
      assert.equal(localized.unclipped, true, 'slider labels stay inside their wrapper in every locale');
      assert.equal(localized.value, 'max'); assert.equal(localized.profile, 'max');
      assert.deepEqual(localized.normalized, ['auto', 'low', 'medium', 'high', 'xhigh', 'max', 'max', 'max', 'low']);
      assert.deepEqual(localized.models, names.map(name => ({ name, extras: false })));
      assert.match(localized.audio, /WAV .*MP3.*20 MiB/, 'Astra audio guidance remains visible in each locale');
      const researchNames = ['DeepSeek V4.1 Flash', 'GPT 6.2 Sol', 'GPT 6.3 Astra'];
      assert.deepEqual(localized.agents, researchNames); assert.deepEqual(localized.masters, researchNames);
    }
    const requestProfiles = await page.evaluate(() => {
      const manual = getRequestReasoningProfileForCurrentMode();
      toggleThinkingFromMenu({stopPropagation(){}});
      const required = { thinking: appState.thinkingMode, profile: getRequestReasoningProfileForCurrentMode() };
      appState.selectedModel = 'gpt-6-luna';
      toggleThinkingFromMenu({stopPropagation(){}}); toggleThinkingFromMenu({stopPropagation(){}});
      return {manual, required, restored: getRequestReasoningProfileForCurrentMode(), thinking: getModeRequestConfig('think').reasoningProfile};
    });
    assert.deepEqual(requestProfiles, {manual:'max', required:{thinking:true,profile:'max'}, restored:'low', thinking:'auto'});
    if (mobile) await page.touchscreen.tap(4, 4);
    else await page.locator('#moreBtn').click();
    assert.equal(await page.locator('#moreBtn').getAttribute('aria-expanded'), 'false');

    // Deferred menu focus cannot override a newer gesture, edit, or focused control.
    if (mobile) {
      const restores = await page.evaluate(async () => {
        const input = document.getElementById('messageInput');
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        input.focus(); input.value = 'abcdef'; input.setSelectionRange(6, 6);
        mobileKeyboardHandler.restoreInputFocus();
        input.setSelectionRange(0, 1);
        await frame();
        const selection = { start: input.selectionStart, end: input.selectionEnd };
        input.setSelectionRange(2, 4);
        mobileKeyboardHandler.restoreInputFocus();
        input.value = 'updated';
        await frame();
        const edit = { value: input.value, start: input.selectionStart, end: input.selectionEnd };
        input.setSelectionRange(1, 3, 'backward');
        mobileKeyboardHandler.restoreInputFocus();
        document.getElementById('moreBtn').focus();
        await frame();
        const control = document.activeElement.id;
        input.focus(); input.setSelectionRange(1, 3, 'backward');
        mobileKeyboardHandler.restoreInputFocus();
        await frame();
        const unchanged = { focused: document.activeElement === input, start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection };
        return { selection, edit, control, unchanged };
      });
      assert.deepEqual(restores, {
        selection: { start: 0, end: 1 },
        edit: { value: 'updated', start: 7, end: 7 },
        control: 'moreBtn',
        unchanged: { focused: true, start: 1, end: 3, direction: 'backward' }
      }, 'queued mobile focus restore yields to newer selection, editing and focus');
      const timers = await page.evaluate(async () => {
        const input = document.getElementById('messageInput'), control = document.getElementById('moreBtn');
        const settle = () => new Promise(resolve => setTimeout(resolve, 260));
        input.focus(); input.value = 'abcdef'; input.setSelectionRange(6, 6);
        focusMessageInputForNewChat(true);
        input.setSelectionRange(0, 1);
        await settle();
        const selection = { start: input.selectionStart, end: input.selectionEnd };
        focusMessageInputForNewChat(true);
        control.focus();
        await settle();
        const newerControl = document.activeElement.id;
        // The intended unfocused new-chat path still focuses and places the caret once.
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => { input.removeEventListener('focus', focused); reject(new Error('new-chat input was not focused')); }, 2000);
          function focused() { clearTimeout(timeout); resolve(); }
          input.addEventListener('focus', focused, { once: true });
          focusMessageInputForNewChat(true);
        });
        const initialFocus = document.activeElement === input;
        input.setSelectionRange(1, 2);
        control.focus();
        await settle();
        const retry = { control: document.activeElement.id, start: input.selectionStart, end: input.selectionEnd };
        appState.mobileHomeAutoFocusUsed = false;
        maybeAutoFocusMobileHomeInput();
        input.focus(); input.setSelectionRange(2, 4);
        await new Promise(resolve => setTimeout(resolve, 360));
        const home = { start: input.selectionStart, end: input.selectionEnd };
        return { selection, newerControl, initialFocus, retry, home };
      });
      assert.deepEqual(timers, {
        selection: { start: 0, end: 1 }, newerControl: 'moreBtn', initialFocus: true,
        retry: { control: 'moreBtn', start: 1, end: 2 }, home: { start: 2, end: 4 }
      }, 'new-chat retries and home autofocus never override subsequent input or control focus');
    }
    // Click fallback, selection preservation, and native textarea caret placement.
    const fallback = await page.evaluate(() => {
      const input = document.getElementById('messageInput');
      input.value = 'abcdef'; input.setSelectionRange(2, 4); input.blur();
      document.querySelector('.input-toolbar').click();
      return { focused: document.activeElement === input, start: input.selectionStart, end: input.selectionEnd };
    });
    assert.deepEqual(fallback, { focused: true, start: 2, end: 4 });
    await input.fill('abcdef');
    await input.evaluate(el => el.setSelectionRange(0, 1));
    await page.keyboard.insertText('Z');
    assert.equal(await input.inputValue(), 'Zbcdef');
    await input.click();
    assert.equal(await input.evaluate(el => document.activeElement === el), true);
    // More/model controls really open; the blank-surface handler must not steal their actions.
    await input.evaluate(el => el.blur());
    await page.locator('#moreBtn').click();
    assert.equal(await page.locator('#moreMenu').evaluate(el => el.classList.contains('active')), true);
    const controlFocus = await page.evaluate(() => {
      const input = document.getElementById('messageInput');
      const original = input.focus; let count = 0; input.focus = () => count++;
      try {
        for (const control of document.querySelectorAll('#inputContainer button, #inputContainer [role="button"], #reasoningProfileSlider')) {
          handleInputContainerClick({target:control, type:'pointerdown',button:0,isPrimary:true,preventDefault(){throw new Error('control pointer was cancelled');}});
        }
        return count;
      } finally { input.focus = original; }
    });
    assert.equal(controlFocus, 0);
    if (mobile) await page.touchscreen.tap(4, 4);
    else await page.locator('#moreBtn').click();
    await page.evaluate(() => { appState.handednessEnabled = false; applyHandednessLayout(); });
    const modelButton = page.locator('#modelSelectCustom');
    await modelButton.click();
    assert.equal(await page.locator('#modelDropdownMenu').evaluate(el => el.classList.contains('active')), true);
    await page.evaluate(() => closeModelModal());
    if (fixture.standalone) {
      await page.evaluate(() => {
        const input = document.getElementById('messageInput');
        const handler = window.mobileKeyboardHandler;
        window.nativeViewport = window.visualViewport;
        const viewport = new EventTarget();
        viewport.height = 514; viewport.offsetTop = 0;
        Object.defineProperty(window, 'visualViewport', { value: viewport, configurable: true });
        handler.visualViewport = viewport;
        input.focus(); handler.activeInput = input; handler.updateViewportVars();
      });
      await page.locator('#moreBtn').tap();
      await page.locator('#moreMenu.active').waitFor({ timeout: 2000 });
      assert.equal(await page.locator('#moreMenu').evaluate(el => el.classList.contains('active')), true,
        'plus menu opens from the keyboard without a moved-target race');
      assert.equal(await input.evaluate(el => document.activeElement === el), true,
        'opening the plus menu preserves the composing caret');
      assert.equal(await page.locator('#moreBtn').getAttribute('aria-expanded'), 'true');
      assert.equal(await page.locator('.home-action-rail').isVisible(), false,
        'home shortcuts stay out of the keyboard viewport');
      const popover = await page.locator('#moreMenu').boundingBox();
      assert.ok(popover && popover.y >= 0 && popover.y + popover.height <= 514, JSON.stringify(popover));
      await page.touchscreen.tap(4, 4);
      assert.equal(await page.locator('#moreMenu').evaluate(el => el.classList.contains('active')), false,
        'plus menu closes from the scrim while the keyboard remains open');
      await modelButton.tap();
      await page.locator('#modelDropdownMenu [data-toggle="all-models"]').tap();
      assert.equal(await input.evaluate(el => document.activeElement === el), true,
        'the model submenu retains the composing caret');
      await page.touchscreen.tap(4, 4);
      assert.equal(await input.evaluate(el => document.activeElement === el), true,
        'an outside tap closes the picker without dismissing the keyboard');
      await page.evaluate(() => {
        const input = document.getElementById('messageInput');
        const handler = window.mobileKeyboardHandler;
        input.blur(); handler.activeInput = null;
        Object.defineProperty(window, 'visualViewport', { value: window.nativeViewport, configurable: true });
        handler.visualViewport = window.nativeViewport;
        handler.updateViewportVars();
      });
    }
    // SVG children of send/stop must keep their action; never make real chat calls.
    await page.evaluate(() => {
      window.composerFixtureActions = [];
      window.handleSendButtonClick = () => window.composerFixtureActions.push('send');
      window.stopGeneration = () => window.composerFixtureActions.push('stop');
    });
    await input.evaluate(el => el.blur());
    await page.locator('#sendBtn svg').click();
    await page.evaluate(() => {
      document.getElementById('sendBtn').style.display = 'none';
      document.getElementById('stopBtn').style.display = 'flex';
    });
    await page.locator('#stopBtn svg').click();
    assert.deepEqual(await page.evaluate(() => window.composerFixtureActions), ['send', 'stop']);
    // Disabled/read-only fields and thinking controls must not steal input focus by bubbling.
    const guards = await page.evaluate(() => {
      const input = document.getElementById('messageInput'), toolbar = document.querySelector('.input-toolbar');
      input.blur(); input.disabled = true; toolbar.click(); const disabled = document.activeElement !== input;
      input.disabled = false; input.readOnly = true; toolbar.click(); const readOnly = document.activeElement !== input;
      input.readOnly = false;
      const thinkingChoice = document.getElementById('reasoningProfileSlider');
      if (!thinkingChoice) throw new Error('thinking choice missing');
      thinkingChoice.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: true }));
      const control = document.activeElement !== input;
      toolbar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 2, isPrimary: true }));
      const secondary = document.activeElement !== input;
      toolbar.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, isPrimary: false }));
      const multiTouch = document.activeElement !== input;
      const event = new MouseEvent('click', { bubbles: true, cancelable: true }); event.preventDefault(); toolbar.dispatchEvent(event);
      return { disabled, readOnly, control, secondary, multiTouch, cancelled: document.activeElement !== input };
    });
    for (const [guard, passed] of Object.entries(guards)) assert.equal(passed, true, guard);
    // Native picker responds from its icon, text, padding and far right, not text only.
    await page.evaluate(() => {
      document.getElementById('sendBtn').style.display = 'flex';
      document.getElementById('stopBtn').style.display = 'none';
    });
    for (const hit of ['left', 'icon', 'text', 'right']) {
      await page.locator('#moreBtn').click();
      await page.waitForTimeout(160);
      const button = page.locator('#attachmentUploadBtn');
      const r = await button.boundingBox();
      const chooserPromise = page.waitForEvent('filechooser', {timeout:10000});
      const x = hit === 'left' ? 4 : hit === 'icon' ? 20 : hit === 'text' ? 85 : r.width - 4;
      if (mobile) await button.tap({position:{x,y:r.height/2}});
      else await button.click({position:{x,y:r.height/2}});
      const chooser = await chooserPromise;
      assert.equal(chooser.isMultiple(), true);
      await chooser.setFiles([]);
      assert.equal(await page.locator('#moreMenu').evaluate(el => el.classList.contains('active')), false);
    }
    // Real FileList -> fetch upload-session -> multipart XHR -> preview -> chat metadata.
    let uploadIndex = 0;
    const uploads = new Map(), namesUploaded = [];
    await page.route('**/api/uploads/sessions', async route => {
      const payload = route.request().postDataJSON();
      const id = 'upl_' + String(++uploadIndex).padStart(32, '0'); uploads.set(id, payload);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success:true, uploadId:id }) });
    });
    await page.route('**/api/upload', async route => {
      const file = uploads.get(route.request().headers()['x-rai-upload-id']);
      assert.ok(file, 'every multipart transfer uses its own upload session');
      assert.match(route.request().headers()['content-type'], /multipart\/form-data/);
      await page.waitForTimeout(40);
      namesUploaded.push(file.fileName);
      await route.fulfill({ status:200, contentType:'application/json', body:JSON.stringify({ success:true,status:'completed',file:{ filename:'owned-' + file.fileName, filePath:'/api/uploads/owned-' + file.fileName } }) });
    });
    const captured = [];
    await page.route('**/api/chat/stream', async route => {
      captured.push(route.request().postDataJSON());
      await route.fulfill({status:200,contentType:'text/event-stream',body:'data: {"type":"done","actualModel":"gpt-6.2-sol"}\n\ndata: [DONE]\n\n'});
    });
    await page.evaluate(() => { appState.token = 'fixture-only-not-a-real-credential'; appState.currentSession={id:'composer-fixture',model:'gpt-6.2-sol'}; });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/yUAAAAASUVORK5CYII=', 'base64');
    const files = [
      { name:'first.png',mimeType:'image/png',buffer:png },
      { name:'second.png',mimeType:'image/png',buffer:png },
      { name:'notes.txt',mimeType:'text/plain',buffer:Buffer.from('fixture notes') }
    ];
    await page.locator('#fileInput').setInputFiles(files);
    await page.waitForFunction(() => !pendingAttachmentUpload && currentAttachments.length === 3);
    assert.equal(await page.locator('#attachmentPreview .attachment-preview').count(),3);
    assert.equal(await page.locator('#attachmentPreview .attachment-thumbnail').count(),2);
    await page.locator('#attachmentPreview .attachment-remove').nth(1).click();
    assert.deepEqual(await page.evaluate(() => currentAttachments.map(a=>a.fileName)),['first.png','notes.txt']);
    await page.locator('#fileInput').setInputFiles([{name:'third.png',mimeType:'image/png',buffer:png},{name:'extra.txt',mimeType:'text/plain',buffer:Buffer.from('fixture extra')}]);
    // Append another batch while the previous one is still in flight, then send immediately.
    await page.locator('#fileInput').setInputFiles([{name:'queued.txt',mimeType:'text/plain',buffer:Buffer.from('queued fixture')}]);
    // Use actual sending code, with only session identity mocked in this no-account fixture.
    await page.evaluate(() => {
      window.ensureCurrentSessionPromptIdentity = async () => {};
      appState.selectedModel='gpt-6.2-sol'; appState.currentSessionMemoryMode='classic-temp';
      appState.isStreaming=false; appState.sendStarting=false; appState.messages=[];
      document.getElementById('messageInput').value='请比较图片并结合两个文件回答';
      window.composerFixtureSend = sendMessage();
    });
    await page.waitForFunction(() => currentAttachments.length === 0);
    await page.evaluate(() => window.composerFixtureSend);
    assert.equal(await page.evaluate(() => appState.isStreaming),false,'attachment send finishes before later input and gesture checks');
    assert.equal(captured.length,1,'one question carries all selected attachments');
    const message=captured[0].messages.findLast(m=>m.role==='user');
    assert.deepEqual(message.attachments.map(a=>a.fileName),['first.png','notes.txt','third.png','extra.txt','queued.txt']);
    assert.ok(message.attachments.every(a=>a.fileId&&a.filePath&&!('localThumbnail' in a)&&!('data' in a)));
    assert.equal(captured[0].reasoningProfile,'low');
    assert.ok(message.content.includes('请比较图片并结合两个文件回答'));
    assert.deepEqual(namesUploaded,['first.png','second.png','notes.txt','third.png','extra.txt','queued.txt']);
    const cancelled = await page.evaluate(async () => {
      const task=processUploadedFiles([new File(['one'],'discard-a.txt',{type:'text/plain'}),new File(['two'],'discard-b.txt',{type:'text/plain'})]);
      removeAttachment(); await task;
      return currentAttachments.length;
    });
    assert.equal(cancelled,0);
    assert.ok(!namesUploaded.includes('discard-b.txt'),'remaining cancelled files are not uploaded');
    const accountChanged = await page.evaluate(async () => {
      const task=processUploadedFiles([new File(['fixture'],'old-account.txt',{type:'text/plain'})]);
      appState.authEpoch++; appState.token='another-fixture-only-token'; removeAttachment(); await task;
      return currentAttachments.length;
    });
    assert.equal(accountChanged,0);
    if (mobile) {
      await page.evaluate(async () => {
        closeMoreMenu(); closeModelModal(); document.getElementById('messageInput').blur();
        appState.messages=Array.from({length:18},(_,i)=>({role:i%2?'assistant':'user',content:i%2 ? ('回复正文用于上下滑动查看历史。\n\n'.repeat(35)) : '问题 '+i}));
        renderMessages(); await new Promise(resolve=>setTimeout(resolve,120)); cancelPendingAutoScroll();
        const chat=getChatScrollElement(); chat.scrollTop=chat.scrollHeight;
        appState.lastScrollTop=chat.scrollTop; appState.isProgrammaticScroll=false;setScrollFollowMode('following');
      });
      const before=await page.evaluate(()=>getChatScrollElement().scrollTop);
      const target=await page.evaluate(()=>{const el=document.elementFromPoint(window.innerWidth/2,400);return {text:!!el?.closest('.message.assistant'),tag:el?.tagName};});
      assert.equal(target.text,true,'gesture originates on an assistant reply: '+JSON.stringify(target));
      if(engine===chromium) {
        const cdp=await ctx.newCDPSession(page);
        try {
          const x=fixture.width/2;
          await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y:400}]});
          for(let step=1;step<=12;step++){
            await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+step*0.2,y:400+step*20}]});
            await page.evaluate(()=>scrollToBottom()); await page.waitForTimeout(16);
          }
          await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
        }finally{await cdp.detach();}
      } else {
        // WebKit has no native touch-move driver. Verify unconsumed touch listeners
        // and then browser scrolling; physical iOS acceptance remains separate.
        const passive=await page.evaluate(()=>{
          const target=document.elementFromPoint(window.innerWidth/2,400);
          const touch=(type,y)=>{const t={identifier:1,target,clientX:window.innerWidth/2,clientY:y};const e=new Event(type,{bubbles:true,cancelable:true});Object.defineProperty(e,'touches',{value:type==='touchend'?[]:[t]});Object.defineProperty(e,'changedTouches',{value:[t]});target.dispatchEvent(e);return e.defaultPrevented;};
          touch('touchstart',400);const blocked=touch('touchmove',640);const paused=appState.scrollFollowMode==='pausedByUser';touch('touchend',640);return {blocked,paused};
        });
        assert.deepEqual(passive,{blocked:false,paused:true});await page.mouse.move(fixture.width/2,400);await page.mouse.wheel(0,-300);
      }
      await page.waitForTimeout(160);
      const after=await page.evaluate(()=>({top:getChatScrollElement().scrollTop,mode:appState.scrollFollowMode,sidebar:appState.sidebarOpen,streaming:appState.isStreaming,touchScrolling:appState.chatTouchScrolling,programmatic:appState.isProgrammaticScroll}));
      assert.ok(after.top < before-60,JSON.stringify({fixture,before,after}));assert.equal(after.mode,'pausedByUser');assert.equal(after.sidebar,false);
      await page.evaluate(()=>scrollToBottom());await page.waitForTimeout(100);
      assert.ok(await page.evaluate(()=>getChatScrollElement().scrollTop) < before-60,'stream updates do not drag readers back to the bottom');
      const jump = page.locator('#scrollResumeBtn');
      await jump.waitFor({ state: 'visible' });
      // Stop any remaining kinetic scrolling in the empty message gutter first.
      if (engine === chromium) await page.touchscreen.tap(4, 350);
      await page.locator('#moreBtn').tap();
      await page.locator('#moreMenu.active').waitFor({ timeout: 2000 });
      assert.equal(await jump.isVisible(), false, 'the jump button yields to the open menu');
      await page.keyboard.press('Escape');
      await jump.tap();
      await page.waitForFunction(() => isNearBottom(4) && appState.scrollFollowMode === 'following');
      assert.equal(await jump.evaluate(button => button.inert), true);
      await page.evaluate(() => { getChatScrollElement().scrollTop -= 48; });
      await page.waitForFunction(() => appState.scrollFollowMode === 'pausedByUser');
      await page.evaluate(() => scrollToBottom());
      assert.ok(await page.evaluate(() => !isNearBottom(24)), 'short scrolls also keep the reader in control');
    }
    assert.deepEqual(chatCalls, []);

    console.log('composer-focus-runtime PASS', fixture.platform, fixture.standalone ? 'PWA' : 'browser', checked, 'blank-surface hits');
  } finally { await ctx.close(); }
}
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await engine.launch({ headless: true, ...(process.env.RAI_QR_BROWSER_EXECUTABLE ? { executablePath: process.env.RAI_QR_BROWSER_EXECUTABLE } : {}) });
    const url = process.env.RAI_UI_BASE_URL || 'http://127.0.0.1:' + server.address().port;
    for (const fixture of cases.filter(x=>!process.env.RAI_FOCUS_CASE||x.platform===process.env.RAI_FOCUS_CASE)) await testCase(browser, url, fixture);
  } finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
