const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const source = fs.readFileSync('background.js', 'utf8');
const messageRouterSource = fs.readFileSync('background/message-router.js', 'utf8');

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

test('normalizeMailProvider keeps yahoo provider', () => {
  const bundle = extractFunction('normalizeMailProvider');
  const api = new Function(`
const ICLOUD_PROVIDER = 'icloud';
const YAHOO_PROVIDER = 'yahoo';
const GMAIL_PROVIDER = 'gmail';
const HOTMAIL_PROVIDER = 'hotmail-api';
const LUCKMAIL_PROVIDER = 'luckmail-api';
const CLOUDFLARE_TEMP_EMAIL_PROVIDER = 'cloudflare-temp-email';
const PERSISTED_SETTING_DEFAULTS = { mailProvider: '163' };
${bundle}
return { normalizeMailProvider };
`)();

  assert.equal(api.normalizeMailProvider('yahoo'), 'yahoo');
  assert.equal(api.normalizeMailProvider('YAHOO'), 'yahoo');
});

test('getMailConfig returns yahoo mail config', () => {
  const bundle = extractFunction('getMailConfig');
  const api = new Function(`
const ICLOUD_PROVIDER = 'icloud';
const YAHOO_PROVIDER = 'yahoo';
const GMAIL_PROVIDER = 'gmail';
const HOTMAIL_PROVIDER = 'hotmail-api';
const LUCKMAIL_PROVIDER = 'luckmail-api';
const CLOUDFLARE_TEMP_EMAIL_PROVIDER = 'cloudflare-temp-email';
function normalizeIcloudHost(v = '') { return String(v || '').trim().toLowerCase(); }
function normalizeInbucketOrigin(v = '') { return String(v || '').trim(); }
function getConfiguredIcloudHostPreference() { return ''; }
function getIcloudLoginUrlForHost() { return 'https://www.icloud.com/'; }
function getIcloudMailUrlForHost() { return 'https://www.icloud.com/mail/'; }
${bundle}
return { getMailConfig };
`)();

  assert.deepEqual(api.getMailConfig({ mailProvider: 'yahoo' }), {
    source: 'yahoo-mail',
    url: 'https://mail.yahoo.com/n/inbox/all?listFilter=ALL_INBOX',
    label: 'Yahoo 邮箱',
    navigateOnReuse: true,
    inject: ['content/activation-utils.js', 'content/utils.js', 'content/yahoo-mail.js'],
    injectSource: 'yahoo-mail',
  });
});

test('background exposes yahoo mail login through managed source tab opening', () => {
  assert.match(source, /async function openMailProviderLogin\(payload = \{\}\)/);
  assert.match(source, /const mail = getMailConfig\(\{\s*\.\.\.state,\s*mailProvider: provider,/);
  assert.match(source, /await reuseOrCreateTab\(mail\.source, targetUrl, \{/);
  assert.match(source, /injectSource: mail\.injectSource/);
  assert.match(source, /chrome\.tabs\.update\(tabId, \{ active: true \}\)/);
  assert.match(source, /openMailProviderLogin,/);
  assert.match(messageRouterSource, /openMailProviderLogin,/);
  assert.match(messageRouterSource, /case 'OPEN_MAIL_PROVIDER_LOGIN':/);
  assert.match(messageRouterSource, /return await openMailProviderLogin\(message\.payload \|\| \{\}\);/);
});

test('background persists yahoo mailbox credentials', () => {
  assert.match(source, /yahooMailEmail: '',/);
  assert.match(source, /yahooMailPassword: '',/);
  assert.match(source, /case 'yahooMailEmail':\s*return String\(value \|\| ''\)\.trim\(\);/);
  assert.match(source, /case 'yahooMailPassword':\s*return String\(value \|\| ''\);/);
  assert.match(source, /type: 'YAHOO_LOGIN_WITH_CREDENTIALS'/);
  assert.match(source, /email: yahooMailEmail,/);
  assert.match(source, /password: yahooMailPassword,/);
});
