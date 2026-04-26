const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('background imports verification flow module', () => {
  const source = fs.readFileSync('background.js', 'utf8');
  assert.match(source, /background\/verification-flow\.js/);
});

test('background wires yahoo tab recovery deps into verification flow helpers', () => {
  const source = fs.readFileSync('background.js', 'utf8');
  assert.match(source, /createVerificationFlowHelpers\([\s\S]*isTabAlive,[\s\S]*reuseOrCreateTab,[\s\S]*sendToContentScript/);
});

test('verification flow module exposes a factory', () => {
  const source = fs.readFileSync('background/verification-flow.js', 'utf8');
  const globalScope = {};

  const api = new Function('self', `${source}; return self.MultiPageBackgroundVerificationFlow;`)(globalScope);

  assert.equal(typeof api?.createVerificationFlowHelpers, 'function');
  assert.match(source, /async function getYahooMailTabSnapshot\(mail\)/);
  assert.match(source, /async function assertYahooMailTabAvailable\(step, mail, contextLabel = '收件箱重建后'\)/);
  assert.match(source, /async function reopenYahooInboxForRetry\(step, mail\)/);
  assert.match(source, /async function ensureYahooInboxBeforePolling\(step, mail, options = \{\}\)/);
});
