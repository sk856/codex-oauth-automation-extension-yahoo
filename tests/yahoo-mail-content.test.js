const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const source = fs.readFileSync('content/yahoo-mail.js', 'utf8');

function loadYahooMailHelpers() {
  class FakeHTMLElement {
    constructor(attrs = {}, options = {}) {
      this._attrs = { ...attrs };
      this.dataset = { ...(options.dataset || {}) };
      this._query = options.query || {};
      this.innerText = options.innerText || '';
      this.textContent = options.textContent || this.innerText;
    }

    getAttribute(name) {
      return this._attrs[name] ?? null;
    }

    querySelector(selector) {
      return this._query[selector] || null;
    }

    querySelectorAll() {
      return [];
    }

    getBoundingClientRect() {
      return { width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 };
    }
  }

  class FakeHTMLInputElement extends FakeHTMLElement {}
  class FakeHTMLTextAreaElement extends FakeHTMLElement {}
  class FakeSVGElement extends FakeHTMLElement {}
  class FakeMouseEvent {}
  class FakeInputEvent {}

  const fakeChrome = { runtime: { onMessage: { addListener: () => {} } } };
  const fakeDocument = {
    body: { innerText: '', textContent: '' },
    querySelector: () => null,
    querySelectorAll: () => [],
    elementFromPoint: () => null,
  };
  const fakeWindow = { innerWidth: 1920, innerHeight: 1080 };
  const fakeHistory = { length: 1, back: () => {} };
  const fakeLocation = {
    href: 'https://mail.yahoo.com/n/inbox/all',
    origin: 'https://mail.yahoo.com',
  };

  const helpers = new Function(
    'chrome', 'console', 'location', 'document', 'window', 'history', 'URL',
    'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'SVGElement',
    'MouseEvent', 'InputEvent', 'getComputedStyle',
    `${source}; return { normalizeYahooFingerprintText, buildYahooTopMessageFingerprint, evaluateYahooTopMessageFreshness, extractVerificationCode, getRowText };`
  )(
    fakeChrome,
    { log: () => {} },
    fakeLocation,
    fakeDocument,
    fakeWindow,
    fakeHistory,
    URL,
    FakeHTMLElement,
    FakeHTMLInputElement,
    FakeHTMLTextAreaElement,
    FakeSVGElement,
    FakeMouseEvent,
    FakeInputEvent,
    () => ({ display: 'block', visibility: 'visible' })
  );

  return {
    ...helpers,
    FakeHTMLElement,
  };
}

test('yahoo mail content avoids direct location href jumps and uses reopen signals', () => {
  assert.match(source, /YAHOO_INBOX_REOPEN_REQUIRED::/);
  assert.match(source, /YAHOO_SETTINGS_REOPEN_REQUIRED::/);
  assert.doesNotMatch(source, /location\.href\s*=\s*YAHOO_INBOX_URL/);
  assert.doesNotMatch(source, /location\.href\s*=\s*YAHOO_SETTINGS_URL/);
});

test('yahoo mail content keeps inbox refresh pinned to the all inbox path instead of exact query string', () => {
  assert.match(source, /const YAHOO_INBOX_URL = 'https:\/\/mail\.yahoo\.com\/n\/inbox\/all\?listFilter=ALL_INBOX';/);
  assert.match(source, /async function refreshInbox\(attempt\)/);
  assert.match(source, /const currentUrl = normalizeComparableYahooUrl\(location\.href\);/);
  assert.match(source, /if \(!isYahooInboxPage\(currentUrl\)\)/);
  assert.match(source, /await refreshYahooInboxList\(attempt\);/);
});

test('yahoo mail content treats /n/inbox/all with any query as yahoo inbox page', () => {
  assert.match(source, /const isAllInboxPath = \^\\\/n\\\/inbox\\\/all\\\/?\$\/i\.test\(parsed\.pathname \|\| ''\);/);
  assert.doesNotMatch(source, /parsed\.searchParams\.get\('listFilter'\)/);
});

test('yahoo mail content waits on the standard inbox url before requiring reopen', () => {
  assert.match(source, /if \(isYahooInboxPage\(currentUrl\)\) \{/);
  assert.match(source, /waitForYahooInboxReady\(12000\)/);
  assert.match(source, /收件箱列表在延长等待后已可读取/);
});

test('yahoo top-message checks use a shorter ready-selector timeout than full polling', () => {
  assert.match(source, /const topMessageCheckMode = Boolean\(payload\?\.yahooTopRowOnly\);/);
  assert.match(source, /const readySelectorTimeout = topMessageCheckMode \? 6000 : 15000;/);
  assert.match(source, /\], readySelectorTimeout\);/);
});

test('yahoo mail content caps inbox row scanning during top-message diagnostics', () => {
  assert.match(source, /const YAHOO_ROW_SCAN_LIMIT = 80;/);
  assert.match(source, /function getLimitedNodes\(root, selector, limit = YAHOO_ROW_SCAN_LIMIT\)/);
  assert.match(source, /getLimitedNodes\(document, 'li\.H_A\.hd_n\.p_a\.L_0\.R_0, \[data-test-id="message-list"\] \[role="row"\]', 5\)/);
});

test('yahoo mail content adds explicit top-message freshness evaluation', () => {
  assert.match(source, /function buildYahooTopMessageFingerprint\(row, rowText, rowCode, rowTimestamp\)/);
  assert.match(source, /function evaluateYahooTopMessageFreshness\(row, rowText, rowCode, rowTimestamp, payload = \{\}, filterMatched = false\)/);
  assert.match(source, /previousTopMessageFingerprint/);
  assert.match(source, /previousAcceptedEmailTimestamp/);
  assert.match(source, /requestedAt/);
  assert.match(source, /freshnessMatched/);
  assert.match(source, /topMessageFingerprint/);
});

test('yahoo fingerprint ignores volatile relative-time text changes on the same top mail', () => {
  const { FakeHTMLElement, buildYahooTopMessageFingerprint } = loadYahooMailHelpers();
  const row = new FakeHTMLElement(
    { 'data-id': 'msg-1', 'data-test-id': 'row-1' },
    {
      query: {
        'a[href]': { getAttribute: () => '/d/msg-1' },
        'time, [datetime]': { getAttribute: () => '2026-04-26T01:23:45Z' },
      },
    }
  );

  const fp1 = buildYahooTopMessageFingerprint(row, 'OpenAI verification code 123456 1 minute ago', { code: '123456' }, 0);
  const fp2 = buildYahooTopMessageFingerprint(row, 'OpenAI verification code 123456 2 minutes ago', { code: '123456' }, 0);
  const fp3 = buildYahooTopMessageFingerprint(row, 'OpenAI verification code 123456 昨天 下午 3:21', { code: '123456' }, 0);

  assert.equal(fp1, fp2);
  assert.equal(fp2, fp3);
});

test('yahoo freshness does not accept the same top mail when only relative-time text changes', () => {
  const { FakeHTMLElement, buildYahooTopMessageFingerprint, evaluateYahooTopMessageFreshness } = loadYahooMailHelpers();
  const row = new FakeHTMLElement(
    { 'data-id': 'msg-1', 'data-test-id': 'row-1' },
    {
      query: {
        'a[href]': { getAttribute: () => '/d/msg-1' },
        'time, [datetime]': { getAttribute: () => '2026-04-26T01:23:45Z' },
      },
    }
  );

  const previousTopMessageFingerprint = buildYahooTopMessageFingerprint(
    row,
    'OpenAI verification code 123456 1 minute ago',
    { code: '123456' },
    0
  );

  const freshness = evaluateYahooTopMessageFreshness(
    row,
    'OpenAI verification code 123456 2 minutes ago',
    { code: '123456' },
    1000,
    {
      previousTopMessageFingerprint,
      previousAcceptedEmailTimestamp: 0,
      requestedAt: 999999,
      yahooTopRowOnly: true,
    },
    true
  );

  assert.equal(freshness.fingerprintChanged, false);
  assert.equal(freshness.freshnessMatched, false);
});

test('yahoo freshness allows first top-row code candidate without filter match when no baseline exists', () => {
  const { FakeHTMLElement, evaluateYahooTopMessageFreshness } = loadYahooMailHelpers();
  const row = new FakeHTMLElement({ 'data-id': 'msg-2', 'data-test-id': 'row-2' });

  const freshness = evaluateYahooTopMessageFreshness(
    row,
    'Some unexpected sender text 654321',
    { code: '654321' },
    0,
    {
      previousTopMessageFingerprint: '',
      previousAcceptedEmailTimestamp: 0,
      requestedAt: 999999,
      yahooTopRowOnly: true,
    },
    false
  );

  assert.equal(freshness.topRowCodeFallbackMatched, true);
  assert.equal(freshness.bootstrapFallbackAllowed, true);
  assert.equal(freshness.freshnessMatched, true);
});

test('yahoo freshness does not treat missing previous fingerprint as a fingerprint change', () => {
  const { FakeHTMLElement, evaluateYahooTopMessageFreshness } = loadYahooMailHelpers();
  const row = new FakeHTMLElement({ 'data-id': 'msg-3', 'data-test-id': 'row-3' });

  const freshness = evaluateYahooTopMessageFreshness(
    row,
    'OpenAI verification code 777888',
    { code: '777888' },
    0,
    {
      previousTopMessageFingerprint: '',
      previousAcceptedEmailTimestamp: 0,
      requestedAt: 0,
      yahooTopRowOnly: true,
    },
    true
  );

  assert.equal(freshness.fingerprintChanged, false);
  assert.equal(freshness.freshnessMatched, false);
});

test('yahoo mail content can use top-row code as a fallback candidate when filters miss', () => {
  assert.match(source, /const topRowCodeFallbackMatched = Boolean\(payload\.yahooTopRowOnly && rowCode\?\.code\);/);
  assert.match(source, /if \(!filterMatched && !topRowCodeFallbackMatched\)/);
  assert.match(source, /顶部邮件未命中过滤条件，但已在顶部行直接提取到验证码/);
});

test('yahoo mail content tolerates row text read failures from virtualized nodes', () => {
  const { FakeHTMLElement, getRowText } = loadYahooMailHelpers();
  const row = new FakeHTMLElement({}, { textContent: 'fallback 123456' });

  Object.defineProperty(row, 'innerText', {
    get() {
      throw new Error('No lowest priority node found');
    },
  });

  assert.equal(getRowText(row), 'fallback 123456');
});

test('yahoo mail content adds staged top-message diagnostics', () => {
  assert.match(source, /function logYahooTopMessageStage\(step, stage, details = \{\}, level = 'info'\)/);
  assert.match(source, /stage=after-ensure-inbox/);
  assert.match(source, /stage=rows-collected/);
  assert.match(source, /stage=top-row-analysis/);
  assert.match(source, /stage=freshness-evaluation/);
  assert.match(source, /stage=success/);
});

test('yahoo top-message request avoids heavy staged diagnostics before inbox readiness', () => {
  assert.match(source, /收到顶部邮件检查请求 requestedAt=/);
  assert.match(source, /开始顶部邮件检查前置校验 readySelectorTimeout=/);
});

test('yahoo content script keeps existing aliases when creating a new alias', () => {
  assert.doesNotMatch(source, /const deletedAliases = await deleteAllOldAliases\(\);/);
  assert.match(source, /const remainingAliases = collectAliasItems\(\)/);
  assert.doesNotMatch(source, /remainingAliases\.length >= 3/);
  assert.doesNotMatch(source, /删除旧一次性邮箱完成/);
  assert.match(source, /保留现有邮箱并继续直接创建新邮箱/);
});

test('yahoo alias creation verifies success by usage count instead of scanning for new alias text', () => {
  assert.doesNotMatch(source, /等待新别名出现在页面中/);
  assert.doesNotMatch(source, /attempt < 15 && !createdAlias/);
  assert.match(source, /等待一次性邮箱数量增加/);
  assert.match(source, /afterUsage\?\.used > beforeUsage\.used/);
  assert.match(source, /inferYahooAliasFromExistingAliases\(prefix, remainingAliases\)/);
});

test('yahoo content script handles limit dialog close', () => {
  assert.match(source, /function closeLimitDialogIfPresent\(/);
  assert.match(source, /你已经达到极限了|达到极限/);
});
