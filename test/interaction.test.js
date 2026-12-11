const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Small DOM adapter; run the actual event handlers, query builders and dictionaries.
function createApp() {
  class Element {
    constructor() {
      this.value = '';
      this.textContent = '';
      this.children = [];
      this.dataset = {};
      this.hidden = true;
      this.events = new Map();
      this.attributes = new Map();
    }
    addEventListener(type, callback) {
      const listeners = this.events.get(type) || [];
      listeners.push(callback);
      this.events.set(type, listeners);
    }
    dispatchEvent(event) {
      for (const callback of this.events.get(event.type) || []) callback(event);
    }
    appendChild(child) { this.children.push(child); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name); }
    querySelectorAll() { return []; }
  }
  const elements = new Map();
  const element = name => {
    if (!elements.has(name)) elements.set(name, new Element());
    return elements.get(name);
  };
  const document = new Element();
  document.getElementById = element;
  document.querySelector = element;
  document.createElement = () => new Element();
  document.documentElement = new Element();
  document.documentElement.setAttribute('data-theme', 'light');
  for (const id of ['categoryFilter', 'riskFilter', 'operatorFilter']) element(id).value = 'all';
  const writes = [];
  const navigator = {
    language: 'ja',
    clipboard: { writeText: query => new Promise((resolve, reject) => writes.push({ query, resolve, reject })) }
  };
  const context = vm.createContext({
    document, navigator, URL, URLSearchParams, Event, location: { search: '?lang=ja' },
    localStorage: { getItem: () => null, setItem: () => {} }
  });
  for (const name of ['i18n.js', 'domain.js', 'query.js', 'dorks.js', 'script.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', name), 'utf8'), context, { filename: name });
  }
  document.dispatchEvent(new Event('DOMContentLoaded'));
  return {
    element, writes,
    generate(domain = 'example.com') {
      element('siteUrl').value = domain;
      element('generateButton').dispatchEvent(new Event('click'));
    },
    copy(index = 0) {
      element('results').children[index].children.at(-1).dispatchEvent(new Event('click'));
    },
    toggleLanguage() { element('langToggle').dispatchEvent(new Event('click')); },
    firstQuery() { return element('results').children.find(child => child.className === 'dork-entry').children[0].textContent; },
    status() { return element('statusMessage').textContent; }
  };
}

test('IME confirmation Enter does not generate; a subsequent ordinary Enter does', () => {
  const app = createApp();
  const input = app.element('siteUrl');
  input.value = '日本語.jp';
  for (const flags of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
    let prevented = false;
    input.dispatchEvent({ type: 'keydown', key: 'Enter', ...flags, preventDefault() { prevented = true; } });
    assert.equal(prevented, false);
    assert.equal(app.element('results').children.length, 0);
  }
  let prevented = false;
  input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false,
    keyCode: 13, preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.match(app.firstQuery(), /^site:xn--wgv71a119e.jp /);
});

for (const outcome of ['resolve', 'reject']) {
  test(`copy ${outcome} after a language change announces in the current language`, async () => {
    const app = createApp();
    app.generate();
    app.copy();
    assert.equal(app.writes[0].query, 'site:example.com filetype:xls');
    app.toggleLanguage();
    app.writes[0][outcome]();
    await new Promise(setImmediate);
    assert.equal(app.status(), outcome === 'resolve' ? 'Copied' : 'Could not copy');
  });
}

test('language changes translate generated results without submitting an unfinished domain edit', () => {
  const app = createApp();
  app.generate();
  app.element('siteUrl').value = 'unfinished';
  app.toggleLanguage();
  assert.equal(app.element('siteUrl').value, 'unfinished');
  assert.equal(app.firstQuery(), 'site:example.com filetype:xls');
  assert.equal(app.status(), 'Generated 30 Dorks');
  app.element('generateButton').dispatchEvent(new Event('click'));
  assert.match(app.element('results').children[0].textContent, /Invalid domain/);
});

for (const outcome of ['resolve', 'reject']) {
  test(`a new generation ignores an older copy ${outcome}`, async () => {
    const app = createApp();
    app.generate();
    app.copy();
    app.generate('example.org');
    app.writes[0][outcome]();
    await new Promise(setImmediate);
    assert.equal(app.firstQuery(), 'site:example.org filetype:xls');
    assert.equal(app.status(), '30件のDorkを生成しました');
  });
}

test('the most recent copy keeps its notice when an older copy finishes later', async () => {
  const app = createApp();
  app.generate();
  app.copy();
  app.copy(1);
  app.writes[1].reject();
  await new Promise(setImmediate);
  assert.equal(app.status(), 'コピーできませんでした');
  app.writes[0].resolve();
  await new Promise(setImmediate);
  assert.equal(app.status(), 'コピーできませんでした');
});
