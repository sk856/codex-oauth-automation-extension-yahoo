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

test('yahoo mail content keeps time-based picking and uses qq-like refresh rhythm', () => {
  assert.match(source, /const YAHOO_INBOX_URL = 'https:\/\/mail\.yahoo\.com\/n\/inbox\/all\?listFilter=ALL_INBOX';/);
  assert.match(source, /async function refreshInbox\(attempt\)/);
  assert.match(source, /const targetUrl = normalizeComparableYahooUrl\(YAHOO_INBOX_URL\);/);
  assert.match(source, /const currentUrl = normalizeComparableYahooUrl\(location\.href\);/);
  assert.match(source, /currentUrl !== targetUrl/);
  assert.match(source, /YAHOO_INBOX_REOPEN_REQUIRED::\$\{YAHOO_INBOX_URL\}/);
  assert.match(source, /await refreshYahooInboxList\(attempt\);/);
  assert.match(source, /if \(attempt > 1\) \{/);
  assert.match(source, /await refreshInbox\(attempt\);/);
  assert.match(source, /await addSoftInboxPollDelay\(intervalMs, attempt, maxAttempts, lastReason\)/);
  assert.match(source, /const keepRefreshingUntilCode = payload\.keepRefreshingUntilCode !== false;/);
});

test('yahoo mail content supports checking the top inbox message directly', () => {
  assert.match(source, /message\.type === 'YAHOO_CHECK_TOP_MESSAGE'/);
  assert.match(source, /async function handleCheckTopMessage\(step, payload\)/);
  assert.match(source, /最顶部邮件不是目标验证码邮件/);
  assert.match(source, /最顶部邮件命中验证码/);
});

test('yahoo latest mail row lookup falls back to generic message rows', () => {
  assert.match(source, /function getLatestYahooCodeRow\(\) \{[\s\S]*const rows = getMessageRows\(\);/);
});

test('yahoo verification flow keeps time-based mail selection and can open body without deleting inbox mails', () => {
  assert.match(source, /function pickNewestMatchingYahooCode\(rows, payload, filterAfterTimestamp, excludedCodeSet\)/);
  assert.match(source, /const newestMatch = pickNewestMatchingYahooCode\(rows, payload, filterAfterTimestamp, excludedCodeSet\);/);
  assert.match(source, /return right\.rowTimestamp - left\.rowTimestamp;/);
  assert.match(source, /const bodyText = await openRowAndReadText\(latestRow\);/);
  assert.match(source, /const extracted = extractVerificationCode\(bodyText\);/);
  assert.doesNotMatch(source, /await deleteMailRow\(latestRow, `读取验证码 \$\{rowCode\.code\}`\);/);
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
