const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const source = fs.readFileSync('background.js', 'utf8');

function extractFunction(name) {
  const markers = [`async function ${name}(`, `function ${name}(`];
  const start = markers.map((marker) => source.indexOf(marker)).find((index) => index >= 0);
  if (start < 0) throw new Error(`missing function ${name}`);

  let parenDepth = 0;
  let signatureEnded = false;
  let braceStart = -1;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) signatureEnded = true;
    } else if (ch === '{' && signatureEnded) {
      braceStart = i;
      break;
    }
  }
  if (braceStart < 0) throw new Error(`missing body for function ${name}`);

  let depth = 0;
  let end = braceStart;
  for (; end < source.length; end += 1) {
    const ch = source[end];
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        end += 1;
        break;
      }
    }
  }
  return source.slice(start, end);
}

const bundle = [
  extractFunction('parseUrlSafely'),
  extractFunction('isLocalhostOAuthCallbackUrl'),
  extractFunction('isStartupYahooTabUrl'),
  extractFunction('isStartupChatgptTabUrl'),
  extractFunction('isStartupLocalhostOAuthCallbackTabUrl'),
  extractFunction('cleanupStartupTabsBeforeFlowStart'),
].join('\n');

test('startup tab cleanup closes yahoo chatgpt/auth and localhost callback tabs and clears tracked registry entries', async () => {
  const removedBatches = [];
  const logMessages = [];
  let currentTabs = [
    { id: 1, url: 'https://mail.yahoo.com/n/inbox/all?listFilter=PRIORITY&accountIds=1' },
    { id: 2, url: 'https://chatgpt.com/' },
    { id: 3, url: 'https://auth.openai.com/authorize?client_id=test' },
    { id: 4, url: 'http://127.0.0.1:8317/codex/callback?code=test-code&state=test-state' },
    { id: 5, url: 'https://example.com/' },
  ];
  let currentRegistry = {
    'yahoo-mail': { tabId: 1, ready: true },
    'signup-page': { tabId: 4, ready: true },
  };

  const api = new Function('URL', 'chrome', 'getTabRegistry', 'setState', 'addLog', `
${bundle}
return {
  isLocalhostOAuthCallbackUrl,
  isStartupYahooTabUrl,
  isStartupChatgptTabUrl,
  isStartupLocalhostOAuthCallbackTabUrl,
  cleanupStartupTabsBeforeFlowStart,
};
`)(
    URL,
    {
      tabs: {
        query: async () => currentTabs,
        remove: async (ids) => {
          removedBatches.push(ids);
          currentTabs = currentTabs.filter((tab) => !ids.includes(tab.id));
        },
      },
    },
    async () => currentRegistry,
    async (updates) => {
      if (updates.tabRegistry) currentRegistry = updates.tabRegistry;
    },
    async (message, level) => { logMessages.push({ message, level }); }
  );

  const result = await api.cleanupStartupTabsBeforeFlowStart();

  assert.equal(api.isStartupYahooTabUrl('https://mail.yahoo.com/n/inbox/all?listFilter=PRIORITY&accountIds=1'), true);
  assert.equal(api.isStartupChatgptTabUrl('https://chatgpt.com/'), true);
  assert.equal(api.isStartupChatgptTabUrl('https://auth.openai.com/authorize?client_id=test'), true);
  assert.equal(api.isLocalhostOAuthCallbackUrl('http://127.0.0.1:8317/codex/callback?code=test-code&state=test-state'), true);
  assert.equal(api.isStartupLocalhostOAuthCallbackTabUrl('http://127.0.0.1:8317/codex/callback?code=test-code&state=test-state'), true);
  assert.deepStrictEqual(removedBatches, [[1, 2, 3, 4]]);
  assert.equal(result.yahooClosed, 1);
  assert.equal(result.chatgptClosed, 2);
  assert.equal(result.localhostCallbackClosed, 1);
  assert.equal(result.totalClosed, 4);
  assert.equal(currentRegistry['yahoo-mail'], null);
  assert.equal(currentRegistry['signup-page'], null);
  assert.ok(logMessages.some((entry) => /流程开始前已关闭 1 个 Yahoo 标签页、2 个 ChatGPT\/认证标签页、1 个 localhost 认证成功页/.test(entry.message)));
});
