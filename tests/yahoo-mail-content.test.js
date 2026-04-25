const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const source = fs.readFileSync('content/yahoo-mail.js', 'utf8');

test('yahoo mail content avoids direct location href jumps and uses reopen signals', () => {
  assert.match(source, /YAHOO_INBOX_REOPEN_REQUIRED::/);
  assert.match(source, /YAHOO_SETTINGS_REOPEN_REQUIRED::/);
  assert.doesNotMatch(source, /location\.href\s*=\s*YAHOO_INBOX_URL/);
  assert.doesNotMatch(source, /location\.href\s*=\s*YAHOO_SETTINGS_URL/);
});

test('yahoo mail content keeps inbox refresh pinned to the standard inbox url', () => {
  assert.match(source, /const YAHOO_INBOX_URL = 'https:\/\/mail\.yahoo\.com\/n\/inbox\/all\?listFilter=ALL_INBOX';/);
  assert.match(source, /async function refreshInbox\(attempt\)/);
  assert.match(source, /const targetUrl = normalizeComparableYahooUrl\(YAHOO_INBOX_URL\);/);
  assert.match(source, /const currentUrl = normalizeComparableYahooUrl\(location\.href\);/);
  assert.match(source, /currentUrl !== targetUrl/);
  assert.match(source, /await refreshYahooInboxList\(attempt\);/);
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

test('yahoo mail content can use top-row code as a fallback candidate when filters miss', () => {
  assert.match(source, /const topRowCodeFallbackMatched = Boolean\(payload\.yahooTopRowOnly && rowCode\?\.code\);/);
  assert.match(source, /if \(!filterMatched && !topRowCodeFallbackMatched\)/);
  assert.match(source, /顶部邮件未命中过滤条件，但已在顶部行直接提取到验证码/);
});

test('yahoo content script contains delete-old-alias flow before create', () => {
  assert.match(source, /const deletedAliases = await deleteAllOldAliases\(\);/);
  assert.match(source, /const remainingAliases = collectAliasItems\(\)/);
  assert.match(source, /删除旧一次性邮箱完成/);
});

test('yahoo content script handles limit dialog close', () => {
  assert.match(source, /function closeLimitDialogIfPresent\(/);
  assert.match(source, /你已经达到极限了|达到极限/);
});
