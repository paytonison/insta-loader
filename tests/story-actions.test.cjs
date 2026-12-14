'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const source = fs.readFileSync(require.resolve('../insta-loader.user.js'), 'utf8');
const url = name => `https://scontent.cdninstagram.com/${name}.jpg`;

// Run the actual userscript startup, click handler, observer refresh, request,
// image validation and download handoff against a small deterministic DOM.
// This proves action lifecycle behavior, not Instagram/Safari compatibility.
function harness(kind = 'story') {
  const downloads = [], opened = [], requests = [], intervals = new Set(), frames = [];
  const pageListeners = new Map(), wrappers = [];
  let observer, nextURL = 0, pendingImage;
  const rect = { left: 100, right: 500, top: 0, bottom: 600, width: 400, height: 600 };
  const element = {
    tagName: 'IMG', nodeType: 1, isConnected: true,
    src: url('original'), currentSrc: url('original'), srcset: '', poster: '',
    naturalWidth: 1080, naturalHeight: 1620, clientWidth: 400,
    getBoundingClientRect: () => rect, closest: () => null,
    setAttribute() {}, removeAttribute() {}, matches: () => false,
  };
  const buttons = ['open', 'all', 'download'].map(action => ({ dataset: { action }, disabled: false }));
  const node = () => ({ style: {}, dataset: {}, append() {}, remove() { this.removed = true; }, addEventListener() {} });
  const root = { ...node(), nodeType: 1, matches: () => false, querySelectorAll: () => [element] };
  const body = { ...node(), parentElement: root, getBoundingClientRect: () => rect };
  element.parentElement = body;
  const record = {
    id: '101', ...(kind === 'post' ? { shortcode: 'PostOne' } : {}), media_type: 1, owner: { username: 'example' },
    image_versions2: { candidates: [{ url: url('original'), width: 1080, height: 1620 }] },
  };
  const document = {
    body, documentElement: root, getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: selector => selector === 'script[type="application/json"]' ? [{ textContent: JSON.stringify(record) }] : [],
    createElement(tag) {
      const value = node();
      if (tag === 'div') {
        value.attachShadow = () => node();
        value.querySelectorAll = () => buttons;
        value.status = { textContent: '', dataset: {} };
        value.querySelector = () => value.status;
        value.addEventListener = (type, callback) => { if (type === 'click') value.clickHandler = callback; };
        wrappers.push(value);
      }
      if (tag === 'template') value.content = { cloneNode: () => node() };
      if (tag === 'a') value.click = () => downloads.push(value.download);
      if (tag === 'script') value.textContent = '';
      return value;
    },
  };
  const location = { hostname: 'www.instagram.com', href: kind === 'story'
    ? 'https://www.instagram.com/stories/example/101/' : 'https://www.instagram.com/p/PostOne/' };
  class TestURL extends URL {
    static createObjectURL() { return `blob:test-${nextURL++}`; }
    static revokeObjectURL() {}
  }
  const sandbox = {
    document, location, window: {}, URL: TestURL, Blob, AbortController, TextEncoder,
    setTimeout, clearTimeout,
    setInterval: fn => { intervals.add(fn); return fn; }, clearInterval: fn => intervals.delete(fn),
    requestAnimationFrame: fn => { frames.push(fn); return frames.length; }, cancelAnimationFrame() {},
    addEventListener: (type, fn) => { const list = pageListeners.get(type) || []; list.push(fn); pageListeners.set(type, list); },
    innerWidth: 600, innerHeight: 800,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', overflow: 'visible', overflowX: 'visible', overflowY: 'visible' }),
    MutationObserver: class { constructor(fn) { observer = fn; } observe() {} disconnect() {} },
    Image: class { constructor() { this.naturalWidth = 1080; this.naturalHeight = 1620; } set src(value) { if (value) pendingImage = this; } },
    GM: {
      xmlHttpRequest(options) { requests.push(options); return { abort() { options.onabort(); } }; },
      openInTab(source) { opened.push(source); },
    },
  };
  sandbox.window.top = sandbox.window.self = sandbox.window;
  vm.runInNewContext(source, sandbox);
  const wrapper = wrappers.find(value => value.clickHandler);
  return {
    downloads, opened, requests, wrapper, element, location, buttons,
    click(action = 'download') {
      const button = buttons.find(b => b.dataset.action === action);
      return wrapper.clickHandler({ target: { closest: () => button }, stopPropagation() {}, preventDefault() {} });
    },
    advance(detach = false) {
      location.href = 'https://www.instagram.com/stories/next-owner/202/';
      element.src = element.currentSrc = url('next');
      element.srcset = `${url('next-larger')} 2160w`;
      if (detach) element.isConnected = false;
      observer([]);
      while (frames.length) frames.shift()();
      for (const fn of intervals) fn();
    },
    respond() {
      requests.at(-1).onload({ status: 200, finalUrl: requests.at(-1).url,
        response: Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]).buffer });
    },
    decode(width = 1080, height = 1620) {
      assert.ok(pendingImage);
      pendingImage.naturalWidth = width; pendingImage.naturalHeight = height;
      pendingImage.onload();
    },
    hide() { for (const fn of pageListeners.get('pagehide') || []) fn(); },
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const action of ['download', 'open', 'all']) {
  test(`post ${action} accepts a readable photo narrower than advertised and reports its actual size`, async t => {
    const h = harness('post');
    t.after(() => h.hide());
    const job = h.click(action);
    h.respond(); await tick(); h.decode(720, 1080); await job;
    assert.deepEqual(h.requests.map(r => r.url), [url('original')]);
    assert.deepEqual(h.downloads, action === 'open' ? [] : ['example-PostOne-01.jpg']);
    assert.deepEqual(h.opened, action === 'open' ? [url('original')] : []);
    assert.match(h.wrapper.status.textContent, /720 × 1080/);
    assert.equal(h.wrapper.status.dataset.error, 'false');
  });
}

test('a photo without usable decoded dimensions is not opened or downloaded', async t => {
  const h = harness('post');
  t.after(() => h.hide());
  const job = h.click('open');
  h.respond(); await tick(); h.decode(1080, 0); await job;
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.downloads, []);
  assert.equal(h.wrapper.status.dataset.error, 'true');
  assert.match(h.wrapper.status.textContent, /dimensions|readable/);
});

for (const detach of [false, true]) {
  test(`Story download survives autoplay with ${detach ? 'a replaced' : 'a reused'} element`, async t => {
    const h = harness();
    t.after(() => h.hide());
    const job = h.click(); await tick();
    assert.equal(h.requests.length, 1);
    assert.ok(h.buttons.every(b => b.disabled));
    h.advance(detach);
    await h.click(); // Repeated clicks cannot start another job.
    assert.equal(h.requests.length, 1);
    h.respond(); await tick(); h.decode(); await job;
    assert.deepEqual(h.downloads, ['example-101-01.jpg']);
    assert.equal(h.requests[0].url, url('original'));
    assert.ok(h.buttons.every(b => !b.disabled));
    h.hide();
  });
}

test('Story Download all also finishes its original item after advancing during decode', async t => {
  const h = harness();
  t.after(() => h.hide());
  const job = h.click('all'); await tick();
  h.respond(); await tick(); h.advance(true); h.decode(); await job;
  assert.deepEqual(h.downloads, ['example-101-01.jpg']);
  h.hide();
});

test('pagehide still cancels a captured Story request without downloading', async t => {
  const h = harness();
  t.after(() => h.hide());
  const job = h.click(); h.hide(); await job;
  assert.deepEqual(h.downloads, []);
  assert.match(h.wrapper.status.textContent, /cancelled/);
});

test('post actions still cancel when their selected item changes', async t => {
  const h = harness('post');
  t.after(() => h.hide());
  const job = h.click(); h.advance(); await job;
  assert.deepEqual(h.downloads, []);
  assert.match(h.wrapper.status.textContent, /cancelled/);
  h.hide();
});


test('a failed Story request restores controls and never downloads a replacement slide', async t => {
  const h = harness();
  t.after(() => h.hide());
  const job = h.click();
  h.advance();
  h.requests[0].onload({ status: 403 });
  await job;
  assert.deepEqual(h.downloads, []);
  assert.match(h.wrapper.status.textContent, /HTTP 403/);
  assert.ok(h.buttons.every(b => !b.disabled));
});
