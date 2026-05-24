const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const source = fs.readFileSync('background/steps/open-chatgpt.js', 'utf8');
const globalScope = {};
const api = new Function('self', `${source}; return self.MultiPageBackgroundStep1;`)(globalScope);

test('step 1 closes startup yahoo/chatgpt tabs before opening ChatGPT homepage', async () => {
  const order = [];

  const executor = api.createStep1Executor({
    addLog: async () => { order.push('log'); },
    cleanupStartupTabsBeforeFlowStart: async () => { order.push('cleanup'); },
    completeStepFromBackground: async () => { order.push('complete'); },
    openSignupEntryTab: async () => { order.push('open'); },
    runPreStep1CookieCleanup: async () => { order.push('cookies'); },
  });

  await executor.executeStep1();

  assert.deepStrictEqual(order, ['cleanup', 'cookies', 'log', 'open', 'complete']);
});
