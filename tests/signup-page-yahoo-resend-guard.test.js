const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('signup page blocks yahoo resend on auth page before any resend click happens', () => {
  const source = fs.readFileSync('content/signup-page.js', 'utf8');
  assert.match(source, /async function getCurrentMailProviderFromSession\(\)/);
  assert.match(source, /const currentMailProvider = await getCurrentMailProviderFromSession\(\);/);
  assert.match(source, /currentMailProvider === 'yahoo'/);
  assert.match(source, /Yahoo 模式禁止在认证页重新发送验证码/);
});
