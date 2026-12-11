const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Small DOM adapter; run the actual event handlers, query builders and dictionaries.
function createApp() {
  class Element {
    constructor(tag = '') {
      this.tagName = tag;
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
    querySelectorAll(tag) {
      return this.children.flatMap(child => [
        ...(child.tagName === tag ? [child] : []), ...child.querySelectorAll(tag)
      ]);
    }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
    focus() { document.activeElement = this; }
  }
  const elements = new Map();
  const element = name => {
    if (!elements.has(name)) {
      const node = new Element();
      node.id = name;
      elements.set(name, node);
    }
    return elements.get(name);
  };
  const document = new Element();
  document.getElementById = name => {
    const find = node => node.id === name ? node : node.children.map(find).find(Boolean);
    return [...elements.values()].map(find).find(Boolean) || element(name);
  };
  document.querySelector = element;
  document.createElement = tag => new Element(tag);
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
    element, writes, document,
    generate(domain = 'example.com') {
      element('siteUrl').value = domain;
      element('generateButton').dispatchEvent(new Event('click'));
    },
    copy(index = 0) {
      element('results').children[index].children.find(child => child.className === 'copy-button')
        .dispatchEvent(new Event('click'));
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

test('every Dork has a closed native explanation with a query-specific accessible label', () => {
  const app = createApp();
  app.generate();
  const rows = app.element('results').children;
  assert.equal(rows.length, 30);
  for (const row of rows) {
    const details = row.children.find(child => child.tagName === 'details');
    assert.equal(details.open, false);
    const [summary, description] = details.children;
    assert.equal(summary.tagName, 'summary');
    assert.equal(summary.textContent, '説明');
    assert.equal(summary.getAttribute('aria-label'), row.children[0].textContent + ' の説明');
    assert.ok(description.textContent.length > 0);
    assert.equal(row.getAttribute('data-tooltip'), undefined);
  }
});

test('language changes preserve the open explanation and focused summary while translating its contents', () => {
  const app = createApp();
  app.generate();
  const firstDetails = () => app.element('results').children[0].children.find(child => child.tagName === 'details');
  firstDetails().open = true;
  firstDetails().children[0].focus();
  app.toggleLanguage();
  assert.equal(firstDetails().open, true);
  assert.equal(firstDetails().children[0].textContent, 'Explanation');
  assert.match(firstDetails().children[1].textContent, /^Spreadsheet files/);
  assert.equal(app.document.activeElement, firstDetails().children[0]);
  firstDetails().open = false;
  app.toggleLanguage();
  assert.equal(firstDetails().open, false);
});

test('filtering a Dork out and back keeps its explanation state; a new target resets it', () => {
  const app = createApp();
  app.generate();
  const xls = () => app.element('results').children.find(child => child.dataset.id === 'file-xls');
  const details = () => xls().children.find(child => child.tagName === 'details');
  details().open = true;
  app.element('categoryFilter').value = '管理系';
  app.element('categoryFilter').dispatchEvent(new Event('change'));
  assert.equal(xls(), undefined);
  app.element('categoryFilter').value = 'all';
  app.element('categoryFilter').dispatchEvent(new Event('change'));
  assert.equal(details().open, true);
  app.generate('https://example.com/path');
  assert.equal(details().open, true);
  app.generate('example.org');
  assert.equal(details().open, false);
  details().open = true;
  app.generate('invalid');
  app.generate('example.org');
  assert.equal(details().open, false);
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

test('the current target is normalized and the draft notice compares target domains', () => {
  const app = createApp();
  const input = app.element('siteUrl');
  const pending = app.element('pendingInputNote');
  const target = app.element('generatedTarget');
  app.generate('https://Example.COM/path?q=1');
  assert.equal(target.textContent, '表示中の対象: example.com');
  assert.equal(target.hidden, false);
  for (const value of ['example.com', ' EXAMPLE.com ', 'https://example.com/another']) {
    input.value = value;
    input.dispatchEvent(new Event('input'));
    assert.equal(pending.hidden, true, value);
  }
  for (const value of ['example.org', '', 'unfinished', 'example.com OR site:example.org']) {
    input.value = value;
    input.dispatchEvent(new Event('input'));
    assert.equal(pending.hidden, false, value);
    assert.match(pending.textContent, /まだ反映されていません/);
    assert.equal(app.firstQuery(), 'site:example.com filetype:xls');
  }
  app.generate('日本語.jp');
  input.value = 'xn--wgv71a119e.jp';
  input.dispatchEvent(new Event('input'));
  assert.equal(pending.hidden, true);
  assert.equal(target.textContent, '表示中の対象: xn--wgv71a119e.jp');
});

test('filter and style changes keep the committed target and unfinished input', () => {
  const app = createApp();
  app.generate();
  app.element('siteUrl').value = 'unfinished';
  for (const [id, value] of [
    ['categoryFilter', 'ファイル漏洩'], ['riskFilter', 'high'],
    ['operatorFilter', 'official'], ['operatorStyle', 'ext']
  ]) {
    app.element(id).value = value;
    app.element(id).dispatchEvent(new Event('change'));
    assert.equal(app.element('siteUrl').value, 'unfinished');
    assert.equal(app.element('generatedTarget').textContent, '表示中の対象: example.com');
    assert.equal(app.element('pendingInputNote').hidden, false);
    for (const row of app.element('results').children.filter(child => child.className === 'dork-entry')) {
      assert.match(row.children[0].textContent, /^site:example\.com /);
    }
  }
  assert.ok(app.element('results').children.some(child => child.id === 'resetFiltersButton'));
});

test('clearing zero-result filters preserves draft, target, style and explanations, and moves focus', () => {
  const app = createApp();
  app.generate();
  app.element('results').children[0].children.find(child => child.tagName === 'details').open = true;
  app.element('operatorStyle').value = 'ext';
  app.element('operatorStyle').dispatchEvent(new Event('change'));
  app.element('operatorFilter').value = 'official';
  app.element('operatorFilter').dispatchEvent(new Event('change'));
  app.element('categoryFilter').value = 'ファイル漏洩';
  app.element('categoryFilter').dispatchEvent(new Event('change'));
  app.element('siteUrl').value = 'example.org';
  app.element('siteUrl').dispatchEvent(new Event('input'));
  const reset = () => app.element('results').children.find(child => child.id === 'resetFiltersButton');
  reset().focus();
  app.toggleLanguage();
  assert.equal(app.document.activeElement, reset());
  assert.equal(reset().textContent, 'Clear filters');
  assert.match(app.element('results').children[0].textContent, /No queries match this combination/);
  reset().dispatchEvent(new Event('click'));
  assert.equal(reset(), undefined);
  assert.equal(app.document.activeElement, app.element('categoryFilter'));
  assert.equal(app.element('siteUrl').value, 'example.org');
  assert.equal(app.element('operatorStyle').value, 'ext');
  for (const id of ['categoryFilter', 'riskFilter', 'operatorFilter']) assert.equal(app.element(id).value, 'all');
  assert.equal(app.firstQuery(), 'site:example.com ext:xls');
  assert.equal(app.element('pendingInputNote').hidden, false);
  assert.equal(app.element('results').children[0].children.find(child => child.tagName === 'details').open, true);
});

test('an invalid explicit generation clears context; changing a filter does not commit a corrected draft', () => {
  const app = createApp();
  app.generate();
  app.generate('invalid');
  assert.equal(app.element('generatedTarget').hidden, true);
  assert.equal(app.element('pendingInputNote').hidden, true);
  app.element('siteUrl').value = 'example.org';
  app.element('riskFilter').value = 'high';
  app.element('riskFilter').dispatchEvent(new Event('change'));
  app.toggleLanguage();
  assert.match(app.element('results').children[0].textContent, /Invalid domain/);
  assert.equal(app.element('generatedTarget').hidden, true);
  app.element('siteUrl').dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false,
    keyCode: 13, preventDefault() {} });
  assert.match(app.firstQuery(), /^site:example\.org /);
  assert.equal(app.element('generatedTarget').textContent, 'Current target: example.org');
});

for (const outcome of ['resolve', 'reject']) {
  test(`pending copy ${outcome} cannot remove a draft notice, and a filter invalidates later copies`, async () => {
    const app = createApp();
    app.generate();
    app.copy();
    app.element('siteUrl').value = '';
    app.element('siteUrl').dispatchEvent(new Event('input'));
    app.toggleLanguage();
    app.writes[0][outcome]();
    await new Promise(setImmediate);
    assert.equal(app.status(), outcome === 'resolve' ? 'Copied' : 'Could not copy');
    assert.equal(app.element('pendingInputNote').hidden, false);
    assert.match(app.element('pendingInputNote').textContent, /have not been applied/);
    app.copy();
    app.element('riskFilter').value = 'high';
    app.element('riskFilter').dispatchEvent(new Event('change'));
    const generated = app.status();
    app.writes[1][outcome]();
    await new Promise(setImmediate);
    assert.equal(app.status(), generated);
    assert.equal(app.element('pendingInputNote').hidden, false);
    assert.equal(app.element('siteUrl').value, '');
    assert.match(app.firstQuery(), /^site:example\.com /);
  });
}
