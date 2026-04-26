const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('background imports tab runtime module', () => {
  const source = fs.readFileSync('background.js', 'utf8');
  assert.match(source, /background\/tab-runtime\.js/);
});

test('tab runtime module exposes a factory', () => {
  const source = fs.readFileSync('background/tab-runtime.js', 'utf8');
  const globalScope = {};

  const api = new Function('self', `${source}; return self.MultiPageBackgroundTabRuntime;`)(globalScope);

  assert.equal(typeof api?.createTabRuntime, 'function');
});

test('tab runtime caps per-attempt response timeout to the remaining resilient timeout budget', () => {
  const source = fs.readFileSync('background/tab-runtime.js', 'utf8');
  const globalScope = {};
  const api = new Function('self', `${source}; return self.MultiPageBackgroundTabRuntime;`)(globalScope);

  const runtime = api.createTabRuntime({
    LOG_PREFIX: '[test]',
    addLog: async () => {},
    chrome: {
      tabs: {
        get: async () => ({ id: 1, url: 'https://example.com', status: 'complete' }),
        query: async () => [],
      },
    },
    getSourceLabel: (source) => source || 'unknown',
    getState: async () => ({ tabRegistry: {}, sourceLastUrls: {} }),
    matchesSourceUrlFamily: () => false,
    normalizeLocalCpaStep9Mode: () => 'submit',
    parseUrlSafely: () => null,
    registerTab: async () => {},
    setState: async () => {},
    shouldBypassStep9ForLocalCpa: () => false,
    throwIfStopped: () => {},
  });

  assert.equal(
    runtime.resolveResponseTimeoutMs({ type: 'PREPARE_SIGNUP_VERIFICATION' }, undefined, 30000),
    30000
  );
  assert.equal(
    runtime.resolveResponseTimeoutMs({ type: 'PREPARE_SIGNUP_VERIFICATION' }, 12000, 5000),
    5000
  );
});

test('tab runtime waitForTabComplete waits until tab status becomes complete', async () => {
  const source = fs.readFileSync('background/tab-runtime.js', 'utf8');
  const globalScope = {};
  const api = new Function('self', `${source}; return self.MultiPageBackgroundTabRuntime;`)(globalScope);

  let getCalls = 0;
  const runtime = api.createTabRuntime({
    LOG_PREFIX: '[test]',
    addLog: async () => {},
    buildLocalhostCleanupPrefix: () => '',
    chrome: {
      tabs: {
        get: async () => {
          getCalls += 1;
          return {
            id: 9,
            url: 'https://example.com',
            status: getCalls >= 3 ? 'complete' : 'loading',
          };
        },
        query: async () => [],
      },
    },
    getSourceLabel: (source) => source || 'unknown',
    getState: async () => ({ tabRegistry: {}, sourceLastUrls: {} }),
    matchesSourceUrlFamily: () => false,
    normalizeLocalCpaStep9Mode: () => 'submit',
    parseUrlSafely: () => null,
    registerTab: async () => {},
    setState: async () => {},
    shouldBypassStep9ForLocalCpa: () => false,
    throwIfStopped: () => {},
  });

  const result = await runtime.waitForTabComplete(9, {
    timeoutMs: 2000,
    retryDelayMs: 1,
  });

  assert.equal(result?.status, 'complete');
  assert.equal(getCalls, 3);
});

test('tab runtime waitForTabComplete aborts promptly when stop is requested', async () => {
  const source = fs.readFileSync('background/tab-runtime.js', 'utf8');
  const globalScope = {};
  const api = new Function('self', `${source}; return self.MultiPageBackgroundTabRuntime;`)(globalScope);

  let throwCalls = 0;
  const runtime = api.createTabRuntime({
    LOG_PREFIX: '[test]',
    addLog: async () => {},
    chrome: {
      tabs: {
        get: async () => ({
          id: 9,
          url: 'https://example.com',
          status: 'loading',
        }),
        query: async () => [],
      },
    },
    getSourceLabel: (sourceName) => sourceName || 'unknown',
    getState: async () => ({ tabRegistry: {}, sourceLastUrls: {} }),
    matchesSourceUrlFamily: () => false,
    setState: async () => {},
    throwIfStopped: () => {
      throwCalls += 1;
      if (throwCalls >= 2) {
        throw new Error('Flow stopped.');
      }
    },
  });

  await assert.rejects(
    runtime.waitForTabComplete(9, {
      timeoutMs: 2000,
      retryDelayMs: 1,
    }),
    /Flow stopped\./
  );
});

test('tab runtime logs mailbox message dispatch and response summary for yahoo recovery diagnostics', () => {
  const source = fs.readFileSync('background/tab-runtime.js', 'utf8');
  assert.match(source, /准备向 \$\{mail\.label\} 发送消息 type=\$\{message\.type\} responseTimeoutMs=\$\{effectiveResponseTimeoutMs\} recoveries=\$\{recoveries\}\/\$\{maxRecoveryAttempts\}/);
  assert.match(source, /\$\{mail\.label\} 已响应消息 type=\$\{message\.type\} result=\$\{summarizeMessageResultForDebug\(response\)\}/);
  assert.match(source, /\$\{mail\.label\} 消息 type=\$\{message\.type\} 失败 error=\$\{err\?\.message \|\| err\}/);
});

test('tab runtime retries yahoo mailbox message after reload recovery', async () => {
  const source = fs.readFileSync('background/tab-runtime.js', 'utf8');
  const globalScope = {};
  const api = new Function('self', `${source}; return self.MultiPageBackgroundTabRuntime;`)(globalScope);

  const events = [];
  let sendAttempts = 0;
  let reloadCount = 0;
  const onUpdatedListeners = new Set();
  let registryState = {
    tabRegistry: { 'yahoo-mail': { tabId: 5, ready: true } },
    sourceLastUrls: {},
  };

  const runtime = api.createTabRuntime({
    LOG_PREFIX: '[test]',
    addLog: async (message) => { events.push(['log', message]); },
    chrome: {
      tabs: {
        get: async (tabId) => ({ id: tabId, url: 'https://mail.yahoo.com/n/inbox/all?listFilter=ALL_INBOX', status: 'complete' }),
        query: async () => [],
        update: async () => {},
        reload: async (tabId) => {
          reloadCount += 1;
          setTimeout(() => {
            for (const listener of onUpdatedListeners) {
              listener(tabId, { status: 'complete' }, { id: tabId, status: 'complete' });
            }
          }, 0);
        },
        onUpdated: {
          addListener: (listener) => {
            onUpdatedListeners.add(listener);
          },
          removeListener: (listener) => {
            onUpdatedListeners.delete(listener);
          },
        },
        sendMessage: async (_tabId, message) => {
          if (message.type === 'PING') {
            events.push(['ping']);
            return { ok: true, source: 'yahoo-mail' };
          }
          if (message.type === 'YAHOO_CHECK_TOP_MESSAGE') {
            sendAttempts += 1;
            events.push(['mailMessage', sendAttempts]);
            if (sendAttempts === 1) {
              throw new Error('Receiving end does not exist.');
            }
            return { ok: true, code: '654321' };
          }
          return { ok: true };
        },
      },
      scripting: {
        executeScript: async () => {
          registryState = {
            ...registryState,
            tabRegistry: {
              ...registryState.tabRegistry,
              'yahoo-mail': { tabId: 5, ready: true },
            },
          };
        },
      },
    },
    getSourceLabel: (sourceName) => sourceName || 'unknown',
    getState: async () => registryState,
    isRetryableContentScriptTransportError: (error) => /Receiving end does not exist|did not respond/i.test(String(error?.message || error || '')),
    matchesSourceUrlFamily: () => false,
    setState: async (updates) => {
      registryState = { ...registryState, ...updates };
      if (updates.tabRegistry) {
        registryState.tabRegistry = updates.tabRegistry;
      }
    },
    sleepWithStop: async () => {},
    STOP_ERROR_MESSAGE: 'stopped',
    throwIfStopped: () => {},
  });

  const result = await runtime.sendToMailContentScriptResilient(
    {
      source: 'yahoo-mail',
      url: 'https://mail.yahoo.com/n/inbox/all?listFilter=ALL_INBOX',
      label: 'Yahoo 邮箱',
      inject: ['content/activation-utils.js', 'content/utils.js', 'content/yahoo-mail.js'],
      injectSource: 'yahoo-mail',
    },
    {
      type: 'YAHOO_CHECK_TOP_MESSAGE',
      step: 4,
      source: 'background',
      payload: {},
    },
    {
      timeoutMs: 45000,
      maxRecoveryAttempts: 2,
      responseTimeoutMs: 30000,
    }
  );

  assert.deepStrictEqual(result, { ok: true, code: '654321' });
  assert.equal(sendAttempts, 2);
  assert.equal(reloadCount, 1);
  assert.equal(events.some(([type]) => type === 'ping'), false);
});

test('tab runtime gives yahoo top-message checks an extended response timeout budget', () => {
  const source = fs.readFileSync('background/tab-runtime.js', 'utf8');
  const globalScope = {};
  const api = new Function('self', `${source}; return self.MultiPageBackgroundTabRuntime;`)(globalScope);

  const runtime = api.createTabRuntime({
    LOG_PREFIX: '[test]',
    addLog: async () => {},
    chrome: {
      tabs: {
        get: async () => ({ id: 1, url: 'https://example.com', status: 'complete' }),
        query: async () => [],
      },
    },
    getSourceLabel: (sourceName) => sourceName || 'unknown',
    getState: async () => ({ tabRegistry: {}, sourceLastUrls: {} }),
    matchesSourceUrlFamily: () => false,
    setState: async () => {},
    throwIfStopped: () => {},
  });

  assert.equal(
    runtime.getContentScriptResponseTimeoutMs({
      type: 'YAHOO_CHECK_TOP_MESSAGE',
      payload: { maxAttempts: 1, intervalMs: 0 },
    }),
    45000
  );

  assert.equal(
    runtime.getContentScriptResponseTimeoutMs({
      type: 'YAHOO_CHECK_TOP_MESSAGE',
      payload: { maxAttempts: 3, intervalMs: 5000 },
    }),
    45000
  );
});
