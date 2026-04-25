const YAHOO_MAIL_PREFIX = '[MultiPage:yahoo-mail]';
const YAHOO_INBOX_URL = 'https://mail.yahoo.com/n/inbox/all?listFilter=ALL_INBOX';
const YAHOO_SETTINGS_URL = 'https://mail.yahoo.com/n/settings/2';

console.log(YAHOO_MAIL_PREFIX, 'Content script loaded on', location.href);

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'POLL_EMAIL') {
    resetStopState();
    handlePollEmail(message.step, message.payload || {}).then(sendResponse).catch((err) => {
      if (isStopError(err)) {
        sendResponse({ stopped: true, error: err.message });
        return;
      }
      sendResponse({ error: err.message });
    });
    return true;
  }

  if (message.type === 'YAHOO_CHECK_TOP_MESSAGE') {
    resetStopState();
    handleCheckTopMessage(message.step, message.payload || {}).then(sendResponse).catch((err) => {
      if (isStopError(err)) {
        sendResponse({ stopped: true, error: err.message });
        return;
      }
      sendResponse({ error: err.message });
    });
    return true;
  }

  if (message.type === 'YAHOO_CREATE_TEMP_ALIAS') {
    resetStopState();
    handleCreateYahooTempAlias(message.payload || {}).then(sendResponse).catch((err) => {
      if (isStopError(err)) {
        sendResponse({ stopped: true, error: err.message });
        return;
      }
      sendResponse({ error: err.message });
    });
    return true;
  }
});

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizeLowerText(value) {
  return normalizeText(value).toLowerCase();
}

function extractVerificationCode(text) {
  const source = String(text || '');
  const matchCn = source.match(/(?:代码为|验证码[^0-9]*?)[\s：:]*(\d{6})/i);
  if (matchCn) return matchCn[1];
  const matchEn = source.match(/(?:your\s+chatgpt\s+code\s+is|verification\s+code|code(?:\s+is)?)[^0-9]{0,16}(\d{6})/i);
  if (matchEn) return matchEn[1];
  const matchPlain = source.match(/\b(\d{6})\b/);
  return matchPlain ? matchPlain[1] : null;
}

function isVisibleElement(node) {
  if (!(node instanceof HTMLElement)) return false;
  const style = getComputedStyle(node);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function looksLikeYahooLoggedOut() {
  const url = String(location.href || '').trim();

  if (/login\.yahoo\.com/i.test(url)) {
    return true;
  }

  if (/\/account\//i.test(url) && !/mail\.yahoo\.com/i.test(url)) {
    return true;
  }

  if (isYahooInboxPage(url) || isYahooSettingsPage(url)) {
    return false;
  }

  const mailboxIndicators = [
    '[data-test-id="message-list"]',
    '[role="main"]',
    'main',
    'a[href*="/n/inbox"]',
    'a[href*="/n/settings"]',
  ];

  if (mailboxIndicators.some((selector) => document.querySelector(selector))) {
    return false;
  }

  const bodyText = normalizeLowerText(document.body?.innerText || '');
  return /sign in to yahoo mail|yahoo mail sign in|登录 yahoo|登入 yahoo/.test(bodyText);
}

function ensureYahooLoggedIn(actionLabel = 'Yahoo 邮箱操作') {
  const url = String(location.href || '').trim();
  const hasMessageList = Boolean(document.querySelector('[data-test-id="message-list"]'));
  const hasMain = Boolean(document.querySelector('main'));

  if (looksLikeYahooLoggedOut()) {
    const bodySample = normalizeLowerText(document.body?.innerText || '').slice(0, 200);
    log(`Yahoo：登录态检测失败 url=${url} hasMessageList=${hasMessageList} hasMain=${hasMain} bodySample=${bodySample}`, 'warn');
    throw new Error(`${actionLabel}失败：当前未登录 Yahoo Mail，请先手动登录后重试。`);
  }

  log(`Yahoo：登录态检测通过 url=${url} hasMessageList=${hasMessageList} hasMain=${hasMain}`, 'info');
}

function isYahooInboxPage(url = location.href) {
  const value = String(url || '').trim();
  return /https:\/\/mail\.yahoo\.com\/n\/inbox(?:\/priority|\/all)?(?:[/?#].*)?$/i.test(value)
    || /https:\/\/mail\.yahoo\.com\/n\/inbox\/all\?listFilter=(?:ALL_INBOX|PRIORITY)(?:&accountIds=\d+)?(?:[&#].*)?$/i.test(value)
    || /\/n\/inbox\/all(?:[/?#].*)?$/i.test(value);
}

function looksLikeYahooSettingsDom(root = document) {
  const text = normalizeLowerText(root?.body?.innerText || root?.body?.textContent || root?.innerText || root?.textContent || '');
  return /一次性电子邮件地址|disposable email addresses|disposable email address|disposable address/.test(text)
    || /mailboxes|邮箱列表|auto-forwarding|自动转发/.test(text);
}

function isYahooSettingsPage(url = location.href) {
  const value = String(url || '').trim();
  if (/https:\/\/mail\.yahoo\.com\/(?:n|d)\/settings(?:\/2)?(?:[/?#].*)?$/i.test(value)) {
    return true;
  }
  if (/\/settings(?:\/2)?(?:[/?#].*)?$/i.test(value)) {
    return true;
  }
  return looksLikeYahooSettingsDom(document);
}

function normalizeComparableYahooUrl(url) {
  try {
    const value = new URL(String(url || ''), location.origin);
    value.hash = '';
    return value.toString();
  } catch {
    return String(url || '').trim();
  }
}

async function ensureOnYahooInbox() {
  ensureYahooLoggedIn('读取 Yahoo 邮件');
  const currentUrl = normalizeComparableYahooUrl(location.href);
  const targetUrl = normalizeComparableYahooUrl(YAHOO_INBOX_URL);
  if (currentUrl !== targetUrl && !isYahooInboxPage(currentUrl)) {
    log(`Yahoo：当前不在目标收件箱页，交由后台重开标签页 current=${currentUrl} target=${targetUrl}`, 'warn');
    throw new Error(`YAHOO_INBOX_REOPEN_REQUIRED::${YAHOO_INBOX_URL}`);
  }
}

async function ensureOnYahooSettings() {
  ensureYahooLoggedIn('创建 Yahoo 临时邮箱');
  if (isYahooSettingsPage(location.href)) {
    log(`Yahoo：已位于设置页 href=${location.href}`, 'info');
    return;
  }

  log(`Yahoo：当前不在设置页，尝试使用站内入口切换 href=${location.href}`, 'warn');

  const settingsLink = Array.from(document.querySelectorAll('a[href], button, [role="button"]')).find((node) => {
    const href = node.getAttribute?.('href') || '';
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    return /\/settings(?:\/2)?(?:[/?#].*)?$/i.test(href)
      || /settings/.test(text);
  });

  if (settingsLink) {
    try { settingsLink.click?.(); } catch {}
    await sleep(1200);
    if (isYahooSettingsPage(location.href)) {
      log(`Yahoo：点击设置入口后已进入设置页 href=${location.href}`, 'info');
      return;
    }
  }

  throw new Error(`YAHOO_SETTINGS_REOPEN_REQUIRED::${YAHOO_SETTINGS_URL}`);
}

async function waitForAnySelector(selectors, timeout = 10000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeout) {
    throwIfStopped();
    for (const selector of selectors) {
      const node = document.querySelector(selector);
      if (node && isVisibleElement(node)) {
        return node;
      }
    }
    await sleep(200);
  }
  throw new Error(`等待 Yahoo 页面元素超时：${selectors.join(' | ')}`);
}

function isLikelyYahooMessageRow(node) {
  if (!(node instanceof HTMLElement) || !isVisibleElement(node)) return false;
  const text = normalizeText(node.getAttribute('aria-label') || node.innerText || node.textContent || '');
  if (!text || text.length < 12) return false;

  const className = String(node.className || '');
  if (/\bH_A\b/.test(className) && /\bhd_n\b/.test(className) && /\bp_a\b/.test(className) && /\bL_0\b/.test(className) && /\bR_0\b/.test(className)) {
    return true;
  }

  const hasCheckbox = Boolean(node.querySelector('input[type="checkbox"], [role="checkbox"]'));
  const hasTime = Boolean(node.querySelector('time, [datetime]')) || /\b\d{1,2}:\d{2}\s?(?:am|pm)\b/i.test(text);
  const hasMailKeyword = /openai|noreply@|chatgpt|verification|verify|验证码|安全码|临时/i.test(text) || /@/.test(text) || /\b\d{6}\b/.test(text);

  return hasMailKeyword && (hasCheckbox || hasTime);
}

function getMessageRows() {
  const exactRows = Array.from(document.querySelectorAll('li.H_A.hd_n.p_a.L_0.R_0'))
    .filter((node) => isLikelyYahooMessageRow(node))
    .sort((left, right) => {
      const leftTop = parseFloat(String(left.style?.top || '').replace('px', ''));
      const rightTop = parseFloat(String(right.style?.top || '').replace('px', ''));
      const safeLeftTop = Number.isFinite(leftTop) ? leftTop : left.getBoundingClientRect().top;
      const safeRightTop = Number.isFinite(rightTop) ? rightTop : right.getBoundingClientRect().top;
      if (Math.abs(safeLeftTop - safeRightTop) > 1) return safeLeftTop - safeRightTop;
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return leftRect.left - rightRect.left;
    });
  if (exactRows.length) return exactRows;

  const selectors = [
    '[data-test-id="message-list"] [role="row"]',
    '[data-test-id="message-list"] li',
    '[data-test-id="message-list"] > div',
    'ul[role="list"] li',
    'main li',
  ];

  for (const selector of selectors) {
    const rows = Array.from(document.querySelectorAll(selector))
      .filter((node) => isLikelyYahooMessageRow(node))
      .filter((node, index, arr) => arr.indexOf(node) === index)
      .sort((left, right) => {
        const leftRect = left.getBoundingClientRect();
        const rightRect = right.getBoundingClientRect();
        if (Math.abs(leftRect.top - rightRect.top) > 4) return leftRect.top - rightRect.top;
        return leftRect.left - rightRect.left;
      });
    if (rows.length) {
      return rows;
    }
  }

  return [];
}

function getLatestYahooCodeRow() {
  const rows = getMessageRows();
  if (!rows.length) return null;

  return rows.find((node) => String(node.style?.top || '').trim() === '0px') || rows[0];
}

function isYahooInboxListVisible() {
  const listRoot = document.querySelector('[data-test-id="message-list"], main [role="list"], main ul, main ol');
  if (listRoot && isVisibleElement(listRoot)) {
    return true;
  }
  return getMessageRows().length > 0;
}

async function refreshYahooInboxList(attempt) {
  try {
    const refreshBtnCandidates = Array.from(document.querySelectorAll('button, [role="button"], span, div')).filter((node) => {
      if (!(node instanceof HTMLElement) || !isVisibleElement(node)) return false;
      const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
      return /refresh|check for new|new mail|更新|刷新|检查新邮件/.test(text);
    });

    const refreshBtn = refreshBtnCandidates[0]
      || document.querySelector('button[data-test-id="icon-btn-refresh"]')
      || document.querySelector('button[aria-label*="Refresh"], button[title*="Refresh"], button[aria-label*="刷新"], button[title*="刷新"]');

    if (refreshBtn instanceof HTMLElement && isVisibleElement(refreshBtn)) {
      log(`Yahoo：尝试点击刷新按钮拉取新邮件（第 ${attempt} 次）...`, 'info');
      simulateClick(refreshBtn);
      await sleep(1000);
      if (isYahooInboxListVisible()) return true;
    }

    const inboxLinks = Array.from(document.querySelectorAll('a[data-test-folder-name="Inbox"], a[href*="/n/inbox"], button[aria-label*="Inbox"], button[aria-label*="收件箱"]'))
      .filter((node) => node instanceof HTMLElement && isVisibleElement(node));
    const inboxBtn = inboxLinks[0] || null;

    if (inboxBtn) {
      const rect = inboxBtn.getBoundingClientRect();
      const clickX = Math.round(rect.left + Math.min(Math.max(rect.width / 2, 5), Math.max(rect.width - 5, 5)));
      const clickY = Math.round(rect.top + Math.min(Math.max(rect.height / 2, 5), Math.max(rect.height - 5, 5)));
      log(`Yahoo：尝试点击收件箱按钮刷新列表（第 ${attempt} 次）...`, 'info');
      dispatchHoverSequence(inboxBtn, clickX, clickY);
      await sleep(120);
      dispatchClickSequence(inboxBtn, clickX, clickY);
      try {
        if (typeof inboxBtn.click === 'function') inboxBtn.click();
      } catch {}
      await sleep(1000);
      if (isYahooInboxListVisible()) return true;
    }
  } catch (error) {
    log(`Yahoo：尝试刷新收件箱时发生异常忽略：${error?.message || error}`, 'warn');
  }

  return isYahooInboxListVisible();
}

function extractSixDigitCodeFromLatestRow(row) {
  if (!(row instanceof HTMLElement)) return null;

  const text = normalizeText(
    row.innerText
    || row.textContent
    || row.getAttribute('aria-label')
    || ''
  );

  const match = text.match(/\b(\d{6})\b/);
  if (!match) return null;

  return {
    code: match[1],
    text,
  };
}

function getRowText(row) {
  return normalizeText(
    row.getAttribute('aria-label')
    || row.innerText
    || row.textContent
    || ''
  );
}

function findTopMessageRow(rows = []) {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row instanceof HTMLElement && isVisibleElement(row))
    .sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      if (Math.abs(leftRect.top - rightRect.top) > 4) return leftRect.top - rightRect.top;
      return leftRect.left - rightRect.left;
    })[0] || null;
}

function parseYahooMailboxTimestampCandidate(value) {
  const text = normalizeText(value);
  if (!text) return null;

  if (/^(just now|刚刚|刚才)$/i.test(text)) {
    return Date.now();
  }

  const directParsed = Date.parse(text);
  if (Number.isFinite(directParsed)) {
    return directParsed;
  }

  const localizedDateTimeMatch = text.match(/(\d{1,2})月(\d{1,2})日(?:\s*(上午|下午))?\s*(\d{1,2}):(\d{2})/);
  if (localizedDateTimeMatch) {
    const now = new Date();
    let hour = Number(localizedDateTimeMatch[4]);
    const minute = Number(localizedDateTimeMatch[5]);
    const meridiem = localizedDateTimeMatch[3] || '';
    if (meridiem === '下午' && hour < 12) hour += 12;
    if (meridiem === '上午' && hour === 12) hour = 0;
    const parsed = new Date(now.getFullYear(), Number(localizedDateTimeMatch[1]) - 1, Number(localizedDateTimeMatch[2]), hour, minute, 0, 0).getTime();
    return Number.isFinite(parsed) ? parsed : null;
  }

  const timeMatch = text.match(/(?:(今天|today|昨天|yesterday)\s*)?(?:(上午|下午)\s*)?(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i);
  if (timeMatch) {
    let hour = Number(timeMatch[3]);
    const minute = Number(timeMatch[4]);
    const dayToken = normalizeLowerText(timeMatch[1] || '');
    const meridiemCn = timeMatch[2] || '';
    const meridiemEn = normalizeLowerText(timeMatch[5] || '');
    if ((meridiemCn === '下午' || meridiemEn === 'pm') && hour < 12) hour += 12;
    if ((meridiemCn === '上午' || meridiemEn === 'am') && hour === 12) hour = 0;
    const now = new Date();
    if (dayToken === '昨天' || dayToken === 'yesterday') {
      now.setDate(now.getDate() - 1);
    }
    now.setHours(hour, minute, 0, 0);
    return now.getTime();
  }

  return null;
}

function getRowTimestamp(row) {
  const timeNode = row.querySelector('time, [datetime], [title]');
  const candidates = [
    timeNode?.getAttribute?.('datetime'),
    timeNode?.getAttribute?.('title'),
    timeNode?.textContent,
    row.getAttribute?.('aria-label'),
    row.innerText,
    row.textContent,
  ].filter(Boolean);

  for (const candidate of candidates) {
    const parsed = parseYahooMailboxTimestampCandidate(candidate);
    if (Number.isFinite(parsed)) return parsed;
  }

  return 0;
}

function rowMatchesFilters(text, payload) {
  const lower = normalizeLowerText(text);
  const senderFilters = (payload.senderFilters || []).map(normalizeLowerText).filter(Boolean);
  const subjectFilters = (payload.subjectFilters || []).map(normalizeLowerText).filter(Boolean);
  const senderMatch = senderFilters.length === 0 ? true : senderFilters.some((item) => lower.includes(item));
  const subjectMatch = subjectFilters.length === 0 ? true : subjectFilters.some((item) => lower.includes(item));
  return senderMatch || subjectMatch;
}

async function openRowAndReadText(row) {
  simulateClick(row);
  await sleep(1200);
  const mainText = normalizeText(document.body?.innerText || document.body?.textContent || '');
  return mainText;
}

function getLatestLqxCodeFromRow(row) {
  if (!(row instanceof HTMLElement)) return null;
  const nodes = Array.from(row.querySelectorAll('.lq_x')).filter((node) => isVisibleElement(node));
  if (!nodes.length) return null;

  const latestNode = nodes.sort((left, right) => {
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    if (Math.abs(leftRect.top - rightRect.top) > 6) return leftRect.top - rightRect.top;
    return leftRect.left - rightRect.left;
  })[0] || null;

  if (!latestNode) return null;

  const text = normalizeText(latestNode.innerText || latestNode.textContent || latestNode.getAttribute?.('aria-label') || '');
  const code = extractVerificationCode(text);
  return code ? { code, text, source: 'lq_x' } : null;
}

function getTopRowInlineCode(row) {
  if (!(row instanceof HTMLElement)) return null;

  const candidates = Array.from(row.querySelectorAll('span, div, a')).filter((node) => {
    if (!(node instanceof HTMLElement) || !isVisibleElement(node)) return false;
    const text = normalizeText(node.innerText || node.textContent || node.getAttribute?.('aria-label') || '');
    return /\b\d{6}\b/.test(text) || /verification|验证码|临时验证码|code|继续/.test(text);
  }).map((node) => {
    const text = normalizeText(node.innerText || node.textContent || node.getAttribute?.('aria-label') || '');
    const code = extractVerificationCode(text);
    const rect = node.getBoundingClientRect();
    const score = (code ? 100 : 0)
      + (/verification|验证码|临时验证码|code/.test(text) ? 20 : 0)
      + (/openai|noreply@|chatgpt/.test(text) ? 5 : 0)
      - Math.round(rect.left / 100)
      - Math.round(rect.top / 50);
    return { node, text, code, score, rect };
  }).filter((item) => item.code);

  if (!candidates.length) return null;

  const best = candidates.sort((left, right) => right.score - left.score || left.rect.top - right.rect.top || left.rect.left - right.rect.left)[0];
  return best ? { code: best.code, text: best.text, source: 'inline-row' } : null;
}

async function returnToYahooInboxListFromMessageView() {
  if (isYahooInboxListVisible()) {
    return true;
  }

  const backCandidates = [
    'button[aria-label^="Back to"]',
    'button[title^="Back to"]',
    'button[aria-label*="返回"]',
    'button[title*="返回"]',
    'a[aria-label*="Inbox"]',
    'a[title*="Inbox"]',
    'a[href*="/n/inbox"]',
    'button[aria-label*="Inbox"]',
    'button[aria-label*="收件箱"]',
  ];

  for (const selector of backCandidates) {
    const btn = document.querySelector(selector);
    if (!(btn instanceof HTMLElement) || !isVisibleElement(btn)) continue;
    log(`Yahoo：尝试返回收件箱 selector=${selector}`, 'info');
    simulateClick(btn);
    await sleep(1500);
    if (isYahooInboxListVisible()) {
      return true;
    }
  }

  if (history.length > 1) {
    try {
      log('Yahoo：未找到明确返回按钮，尝试 history.back() 返回收件箱', 'warn');
      history.back();
      await sleep(2000);
      if (isYahooInboxListVisible()) {
        return true;
      }
    } catch {}
  }

  return false;
}

function pickNewestMatchingYahooCode(rows, payload, filterAfterTimestamp, excludedCodeSet) {
  const matched = (Array.isArray(rows) ? rows : [])
    .filter((row) => row instanceof HTMLElement && isVisibleElement(row))
    .map((row) => {
      const rowText = getRowText(row);
      if (!rowText || !rowMatchesFilters(rowText, payload)) {
        return null;
      }

      const rowTimestamp = getRowTimestamp(row);
      if (filterAfterTimestamp && rowTimestamp < filterAfterTimestamp) {
        return null;
      }

      const rowCode = getLatestLqxCodeFromRow(row)
        || getTopRowInlineCode(row)
        || extractSixDigitCodeFromLatestRow(row);

      return {
        row,
        rowText,
        rowTimestamp,
        rowCode: rowCode || null,
        isExcluded: Boolean(rowCode?.code) && excludedCodeSet.has(rowCode.code),
      };
    })
    .filter(Boolean);

  return matched.sort((left, right) => {
    if (right.rowTimestamp !== left.rowTimestamp) {
      return right.rowTimestamp - left.rowTimestamp;
    }
    const leftRect = left.row.getBoundingClientRect();
    const rightRect = right.row.getBoundingClientRect();
    if (Math.abs(leftRect.top - rightRect.top) > 4) return leftRect.top - rightRect.top;
    return leftRect.left - rightRect.left;
  })[0] || null;
}

async function addSoftInboxPollDelay(intervalMs, attempt, maxAttempts, reason = '') {
  const seconds = Math.max(1, Math.round(intervalMs / 1000));
  log(`Yahoo：第 ${attempt}/${maxAttempts} 次检查未命中验证码，等待 ${seconds} 秒后再次读取当前收件箱。${reason ? `原因：${reason}` : ''}`, 'info');
  await sleep(intervalMs);
}

async function refreshInbox(attempt) {
  ensureYahooLoggedIn('刷新 Yahoo 邮箱');
  const targetUrl = normalizeComparableYahooUrl(YAHOO_INBOX_URL);
  const currentUrl = normalizeComparableYahooUrl(location.href);

  if (currentUrl !== targetUrl) {
    log(`Yahoo：当前页不是标准收件箱地址，要求后台先回到 ${YAHOO_INBOX_URL} 再刷新。href=${location.href}`, 'warn');
    throw new Error(`YAHOO_INBOX_REOPEN_REQUIRED::${YAHOO_INBOX_URL}`);
  }

  if (!isYahooInboxListVisible()) {
    const returned = await returnToYahooInboxListFromMessageView();
    if (!returned) {
      log(`Yahoo：当前不在可刷新的收件箱列表视图，要求后台先回到 ${YAHOO_INBOX_URL} 再刷新。href=${location.href}`, 'warn');
      throw new Error(`YAHOO_INBOX_REOPEN_REQUIRED::${YAHOO_INBOX_URL}`);
    }
  }

  await refreshYahooInboxList(attempt);
  await sleep(800);
}

async function handleCheckTopMessage(step, payload) {
  await ensureOnYahooInbox();
  await waitForAnySelector([
    '[data-test-id="message-list"]',
    'main',
  ], 15000);
  ensureYahooLoggedIn('检查 Yahoo 收件箱顶部邮件');

  const excludedCodeSet = new Set((payload.excludeCodes || []).map((item) => String(item || '').trim()).filter(Boolean));
  const filterAfterTimestamp = Number(payload.filterAfterTimestamp || 0) || 0;
  log(`Yahoo：handleCheckTopMessage start step=${step} href=${location.href} filterAfterTimestamp=${filterAfterTimestamp} excludedCodes=${[...excludedCodeSet].join(',') || '(none)'}`, 'warn');

  if (!isYahooInboxListVisible()) {
    const returned = await returnToYahooInboxListFromMessageView();
    if (!returned) {
      throw new Error(`YAHOO_INBOX_REOPEN_REQUIRED::${YAHOO_INBOX_URL}`);
    }
  }

  const rows = getMessageRows();
  log(`Yahoo：顶部邮件检查时当前可见邮件行数量 rows=${rows.length}`, 'info');
  const latestRow = getLatestYahooCodeRow() || findTopMessageRow(rows);
  if (!latestRow) {
    log('Yahoo：未找到最顶部邮件行，无法继续检查验证码。', 'warn');
    return { ok: false, reason: '未找到最顶部邮件行' };
  }

  const latestRowText = normalizeText(
    latestRow.innerText
    || latestRow.textContent
    || latestRow.getAttribute('aria-label')
    || ''
  );
  const latestRowTimestamp = getRowTimestamp(latestRow);
  log(`Yahoo：最顶部邮件摘要=${latestRowText.slice(0, 180) || '(empty)'} timestamp=${latestRowTimestamp || 0}`, 'warn');

  if (!latestRowText || !rowMatchesFilters(latestRowText, payload)) {
    log('Yahoo：最顶部邮件不是目标验证码邮件，继续等待下一次前台刷新。', 'warn');
    return { ok: false, reason: '最顶部邮件不是目标验证码邮件' };
  }

  if (filterAfterTimestamp && latestRowTimestamp < filterAfterTimestamp) {
    log(`Yahoo：最顶部邮件时间过旧 latest=${latestRowTimestamp} filterAfter=${filterAfterTimestamp}`, 'warn');
    return { ok: false, reason: '最顶部邮件时间早于本轮验证码时间' };
  }

  let rowCode = getLatestLqxCodeFromRow(latestRow)
    || getTopRowInlineCode(latestRow)
    || extractSixDigitCodeFromLatestRow(latestRow);
  let previewText = rowCode?.text || latestRowText;

  if (!rowCode?.code) {
    log('Yahoo：最顶部邮件已命中筛选条件，尝试点开正文提取验证码...', 'info');
    const bodyText = await openRowAndReadText(latestRow);
    log(`Yahoo：已打开最顶部邮件正文，正文前200字符=${String(bodyText || '').slice(0, 200)}`, 'info');
    const extracted = extractVerificationCode(bodyText);
    if (extracted) {
      rowCode = { code: extracted, text: `${latestRowText} ${bodyText}` };
      previewText = rowCode.text;
    } else {
      const returned = await returnToYahooInboxListFromMessageView();
      if (!returned) {
        throw new Error(`YAHOO_INBOX_REOPEN_REQUIRED::${YAHOO_INBOX_URL}`);
      }
      log('Yahoo：最顶部邮件正文中未提取到 6 位验证码，返回收件箱等待下一轮。', 'warn');
      return { ok: false, reason: '最顶部邮件正文中未提取到6位验证码' };
    }
  }

  if (excludedCodeSet.has(rowCode.code)) {
    const returned = await returnToYahooInboxListFromMessageView();
    if (!returned) {
      throw new Error(`YAHOO_INBOX_REOPEN_REQUIRED::${YAHOO_INBOX_URL}`);
    }
    log(`Yahoo：最顶部邮件验证码 ${rowCode.code} 已在排除列表，继续等待更新邮件。`, 'warn');
    return { ok: false, reason: `最顶部邮件验证码 ${rowCode.code} 已被排除` };
  }

  log(`Yahoo：最顶部邮件命中验证码 code=${rowCode.code} timestamp=${new Date(latestRowTimestamp || Date.now()).toISOString()} preview=${String(previewText || '').slice(0, 180)}`, 'warn');
  return {
    ok: true,
    code: rowCode.code,
    emailTimestamp: latestRowTimestamp || Date.now(),
    preview: String(previewText || '').slice(0, 200),
  };
}

async function handlePollEmail(step, payload) {
  await ensureOnYahooInbox();
  await waitForAnySelector([
    '[data-test-id="message-list"]',
    'main',
  ], 15000);
  ensureYahooLoggedIn('读取 Yahoo 邮件');

  const excludedCodeSet = new Set((payload.excludeCodes || []).map((item) => String(item || '').trim()).filter(Boolean));
  const filterAfterTimestamp = Number(payload.filterAfterTimestamp || 0) || 0;
  const intervalMs = Math.max(1000, Number(payload.intervalMs) || 2000);
  const requestedMaxAttempts = Math.max(1, Number(payload.maxAttempts) || 1);
  const keepRefreshingUntilCode = payload.keepRefreshingUntilCode !== false;
  const minimumWaitMs = keepRefreshingUntilCode
    ? Math.max(12 * 60 * 1000, intervalMs)
    : Math.max(60000, intervalMs);
  const minimumAttempts = Math.max(1, Math.ceil(minimumWaitMs / intervalMs));
  const maxAttempts = Math.max(requestedMaxAttempts, minimumAttempts);
  let lastReason = '未找到最新邮件行';

  log(`步骤 ${step}：开始轮询 Yahoo 邮箱（最多 ${maxAttempts} 次，每 ${intervalMs / 1000} 秒一次）`);

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    throwIfStopped();
    log(`步骤 ${step}：正在轮询 Yahoo 邮箱，第 ${attempt}/${maxAttempts} 次`, 'info');

    if (!isYahooInboxListVisible()) {
      const returned = await returnToYahooInboxListFromMessageView();
      if (!returned) {
        await refreshYahooInboxList(`回到收件箱 ${attempt}/${maxAttempts}`);
      }
      if (!isYahooInboxListVisible()) {
        throw new Error(`YAHOO_INBOX_REOPEN_REQUIRED::${YAHOO_INBOX_URL}`);
      }
    }

    if (attempt > 1) {
      await refreshInbox(attempt);
    }

    const rows = getMessageRows();
    const newestMatch = pickNewestMatchingYahooCode(rows, payload, filterAfterTimestamp, excludedCodeSet);

    if (!newestMatch) {
      const latestRow = getLatestYahooCodeRow() || findTopMessageRow(rows);
      if (!latestRow) {
        lastReason = '未找到最新邮件行';
      } else {
        const latestRowText = normalizeText(
          latestRow.innerText
          || latestRow.textContent
          || latestRow.getAttribute('aria-label')
          || ''
        );
        const latestRowTimestamp = getRowTimestamp(latestRow);
        if (!latestRowText || !rowMatchesFilters(latestRowText, payload)) {
          lastReason = '当前收件箱顶部邮件不是目标验证码邮件';
        } else if (filterAfterTimestamp && latestRowTimestamp < filterAfterTimestamp) {
          lastReason = '当前匹配邮件时间早于本轮验证码时间';
        } else {
          lastReason = '未找到符合当前时间窗口的验证码邮件';
        }
      }
    } else {
      const latestRow = newestMatch.row;
      const rowTimestamp = newestMatch.rowTimestamp;
      let rowCode = newestMatch.rowCode;
      let previewText = newestMatch.rowText;

      if (!rowCode?.code) {
        log('Yahoo：已按时间选中最近一封匹配邮件，尝试点开正文提取验证码...', 'info');
        const bodyText = await openRowAndReadText(latestRow);
        const extracted = extractVerificationCode(bodyText);
        if (extracted) {
          rowCode = { code: extracted, text: `${newestMatch.rowText} ${bodyText}` };
          previewText = rowCode.text;
        } else {
          const returned = await returnToYahooInboxListFromMessageView();
          if (!returned) {
            throw new Error(`YAHOO_INBOX_REOPEN_REQUIRED::${YAHOO_INBOX_URL}`);
          }
        }
      } else {
        previewText = rowCode.text || newestMatch.rowText;
      }

      if (!rowCode?.code) {
        lastReason = '未能在时间最近的匹配邮件中提取到6位验证码';
      } else if (newestMatch.isExcluded || excludedCodeSet.has(rowCode.code)) {
        const returned = await returnToYahooInboxListFromMessageView();
        if (!returned) {
          throw new Error(`YAHOO_INBOX_REOPEN_REQUIRED::${YAHOO_INBOX_URL}`);
        }
        lastReason = `时间最近的匹配邮件验证码 ${rowCode.code} 已被排除`;
      } else {
        log(`Yahoo：已按邮件时间命中最新验证码 code=${rowCode.code} timestamp=${new Date(rowTimestamp || Date.now()).toISOString()}`, 'info');
        return {
          ok: true,
          code: rowCode.code,
          emailTimestamp: rowTimestamp || Date.now(),
          preview: previewText.slice(0, 200),
        };
      }
    }

    if (attempt < maxAttempts) {
      await addSoftInboxPollDelay(intervalMs, attempt, maxAttempts, lastReason);
    }
  }

  throw new Error(`步骤 ${step}：未在 Yahoo 邮箱中找到新的匹配验证码。最后原因：${lastReason}`);
}

function scoreDisposableAliasSection(node) {
  if (!(node instanceof HTMLElement) || !isVisibleElement(node)) return -Infinity;
  const text = normalizeLowerText(node.innerText || node.textContent || '');
  if (!/一次性电子邮件地址|disposable email addresses|disposable email address|disposable address/.test(text)) {
    return -Infinity;
  }

  const rect = node.getBoundingClientRect();
  if (rect.width < 260 || rect.height < 120) return -Infinity;

  let score = 0;
  if (/protect your privacy|最多\s*3\s*个免费|during your free trial|protect your real email address|alias email addresses/.test(text)) score += 8;
  if (/添加|add/.test(text)) score += 3;
  if (/@yahoo\.com/.test(text)) score += 3;
  if (/mailbox list|邮箱列表/.test(text)) score -= 8;
  if (/send-only email address|仅发送电子邮件地址/.test(text)) score -= 8;
  if (/auto-forwarding|自动转发/.test(text)) score -= 5;
  if (/mailboxes/.test(text)) score -= 6;
  score -= (rect.width * rect.height) / 200000;
  return score;
}

function findDisposableAliasSection() {
  const heading = Array.from(document.querySelectorAll('h1, h2, h3, h4, div, span')).find((node) => {
    const text = normalizeLowerText(node.innerText || node.textContent || '');
    return isVisibleElement(node) && /一次性电子邮件地址|disposable email addresses|disposable email address|disposable address/.test(text);
  });

  const candidates = [];
  if (heading) {
    let current = heading.parentElement;
    while (current && current !== document.body) {
      candidates.push(current);
      current = current.parentElement;
    }
  }

  candidates.push(...Array.from(document.querySelectorAll('section, div, main, article')));

  return candidates
    .filter((node, index, arr) => node instanceof HTMLElement && arr.indexOf(node) === index)
    .map((node) => ({ node, score: scoreDisposableAliasSection(node) }))
    .filter((item) => Number.isFinite(item.score) && item.score > -Infinity)
    .sort((left, right) => right.score - left.score)[0]?.node || null;
}

function findTightAliasCard(node) {
  if (!(node instanceof HTMLElement)) return null;
  const chain = [];
  let current = node;
  while (current && current !== document.body) {
    if (isVisibleElement(current)) {
      const rect = current.getBoundingClientRect();
      const text = normalizeLowerText(current.innerText || current.textContent || '');
      if (rect.width >= 220 && rect.height >= 40 && rect.height <= 120 && /@yahoo\.com/.test(text)) {
        chain.push(current);
      }
    }
    current = current.parentElement;
  }
  return chain.sort((left, right) => {
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    const leftScore = Math.abs(leftRect.height - 64) + Math.abs(leftRect.width - 420) / 10;
    const rightScore = Math.abs(rightRect.height - 64) + Math.abs(rightRect.width - 420) / 10;
    return leftScore - rightScore;
  })[0] || node;
}

async function waitForAliasListStable(timeoutMs = 2500) {
  const startedAt = Date.now();
  let lastSignature = '';
  let stableRounds = 0;
  while (Date.now() - startedAt < timeoutMs) {
    const aliases = collectAliasItems().map((node) => extractAliasEmailFromItem(node)).filter(Boolean);
    const signature = aliases.join('|');
    if (signature && signature === lastSignature) {
      stableRounds += 1;
      if (stableRounds >= 3) return aliases;
    } else {
      stableRounds = 0;
      lastSignature = signature;
    }
    await sleep(180);
  }
  return collectAliasItems().map((node) => extractAliasEmailFromItem(node)).filter(Boolean);
}

function collectAliasItems() {
  const section = findDisposableAliasSection();
  const scope = section || document;
  const allEmailTexts = normalizeLowerText(scope.innerText || scope.textContent || '').match(/[a-z0-9._%+-]+@yahoo\.com/g) || [];
  log(`Yahoo：旧邮箱扫描区域命中 ${allEmailTexts.length} 个邮箱文本`, 'info');

  const unique = [];
  const seen = new Set();

  const emailNodes = Array.from(scope.querySelectorAll('*')).filter((node) => {
    if (!(node instanceof HTMLElement) || !isVisibleElement(node)) return false;
    const text = normalizeLowerText((node.innerText || node.textContent || '').replace(/\s+/g, ''));
    if (!/^[a-z0-9._%+-]+@yahoo\.com$/.test(text)) return false;

    let current = node.parentElement;
    while (current && current !== scope) {
      const currentText = normalizeLowerText(current.innerText || current.textContent || '');
      if (/mailbox list|邮箱列表|send-only email address|仅发送电子邮件地址/.test(currentText)
        && !/一次性电子邮件地址|disposable email addresses|disposable email address|disposable address/.test(currentText)) {
        return false;
      }
      current = current.parentElement;
    }
    return true;
  });

  for (const node of emailNodes) {
    const email = extractAliasEmailFromItem(node);
    if (!email || seen.has(email)) continue;
    const card = findTightAliasCard(node);
    seen.add(email);
    unique.push(card || node);
  }

  if (!unique.length) {
    const blockCandidates = Array.from(scope.querySelectorAll('button, [role="button"], li, div, article, section')).filter((node) => {
      if (!isVisibleElement(node)) return false;
      const text = normalizeLowerText(node.innerText || node.textContent || '');
      if (!/@yahoo\.com/.test(text)) return false;
      if (/添加一次性电子邮件地址|add disposable|说明|描述|姓名|关键词|自动转发|移除地址|remove address|编辑|edit|取消|节省|保存|升级|you've reached|达到极限/.test(text)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 220 && rect.height >= 40;
    });

    for (const node of blockCandidates) {
      const email = extractAliasEmailFromItem(node);
      if (!email || seen.has(email)) continue;
      seen.add(email);
      unique.push(node);
    }
  }

  log(`Yahoo：当前检测到 ${unique.length} 个旧一次性邮箱`, 'info');
  return unique;
}

function findAliasItemByEmail(email = '') {
  const normalizedEmail = normalizeLowerText(email).replace(/\s+/g, '');
  if (!normalizedEmail) return null;
  const section = findDisposableAliasSection();
  const scope = section || document;

  const exactNode = Array.from(scope.querySelectorAll('*')).find((node) => {
    if (!(node instanceof HTMLElement) || !isVisibleElement(node)) return false;
    return normalizeLowerText((node.innerText || node.textContent || '').replace(/\s+/g, '')) === normalizedEmail;
  });
  if (exactNode) {
    return findTightAliasCard(exactNode) || exactNode;
  }

  return collectAliasItems().find((node) => extractAliasEmailFromItem(node) === normalizedEmail) || null;
}

function extractAliasEmailFromItem(item) {
  const text = normalizeText(item.innerText || item.textContent || '');
  const match = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return match ? match[0].toLowerCase() : '';
}

function dispatchHoverSequence(target, x, y) {
  if (!target) return;
  target.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  target.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
}

function dispatchClickSequence(target, x, y) {
  if (!target) return false;
  dispatchHoverSequence(target, x, y);
  target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  target.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  if (typeof target.click === 'function') {
    try { target.click(); } catch {}
  }
  return true;
}

function extractEditorPanelEmail(panel) {
  if (!panel) return '';
  const text = normalizeText(panel.innerText || panel.textContent || '');
  const match = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return match ? match[0].toLowerCase() : '';
}

function findAliasEditorPanel(email = '') {
  const normalizedEmail = normalizeLowerText(email).replace(/\s+/g, '');
  const panels = Array.from(document.querySelectorAll('section, div, aside, article')).filter((node) => {
    if (!isVisibleElement(node)) return false;
    const text = normalizeLowerText(node.innerText || node.textContent || '');
    const compactText = text.replace(/\s+/g, '');
    if (!/编辑|edit/.test(text)) return false;
    if (!/移除地址|remove address|姓名|描述|取消|节省|保存/.test(text)) return false;
    if (!normalizedEmail) return true;
    return compactText.includes(normalizedEmail);
  });
  return panels.sort((left, right) => {
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    return rightRect.left - leftRect.left;
  })[0] || null;
}

function findHoveredAliasDeleteButton(item) {
  const itemRect = item.getBoundingClientRect();
  const localCandidates = Array.from(item.querySelectorAll('button, [role="button"], span, div, svg')).map((node) => {
    const host = node instanceof SVGElement ? node.parentElement : node;
    return host;
  }).filter((node) => node && isVisibleElement(node));

  const localMatch = localCandidates.find((node) => {
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    const rect = node.getBoundingClientRect();
    return rect.left >= itemRect.left + itemRect.width * 0.78
      && rect.right <= itemRect.right + 20
      && rect.width > 0
      && rect.height > 0
      && rect.width <= 44
      && rect.height <= 44
      && (/删除|移除|remove|delete|×|x/.test(text) || rect.width === rect.height);
  });
  if (localMatch) return localMatch;

  const globalCandidates = Array.from(document.querySelectorAll('button, [role="button"], span, div, svg')).map((node) => {
    const host = node instanceof SVGElement ? node.parentElement : node;
    return host;
  }).filter((node) => node && isVisibleElement(node));

  return globalCandidates.find((node) => {
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    const rect = node.getBoundingClientRect();
    const verticallyAligned = Math.abs((rect.top + rect.height / 2) - (itemRect.top + itemRect.height / 2)) <= Math.max(18, itemRect.height * 0.45);
    return verticallyAligned
      && rect.left >= itemRect.right - 60
      && rect.left <= itemRect.right + 40
      && rect.width > 0
      && rect.height > 0
      && rect.width <= 44
      && rect.height <= 44
      && (/删除|移除|remove|delete|×|x/.test(text) || rect.width === rect.height);
  }) || null;
}

function findRemoveAddressButton(panel) {
  const scope = panel || document;
  const textNodes = Array.from(scope.querySelectorAll('button, [role="button"], a, span, div')).filter((node) => {
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    return isVisibleElement(node) && /^(移除地址|remove address|删除地址|remove)$/.test(text);
  });
  if (textNodes.length) {
    return textNodes.sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
    })[0] || null;
  }

  const fuzzy = Array.from(scope.querySelectorAll('button, [role="button"], a, span, div')).filter((node) => {
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    return isVisibleElement(node) && /移除地址|remove address|删除地址|remove/.test(text) && !/cancel|取消/.test(text);
  });
  return fuzzy.sort((left, right) => {
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
  })[0] || null;
}

function findClickableTargetAtCenter(node) {
  if (!node || typeof node.getBoundingClientRect !== 'function') {
    return null;
  }
  const rect = node.getBoundingClientRect();
  const points = [
    { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) },
    { x: Math.round(rect.left + rect.width * 0.3), y: Math.round(rect.top + rect.height / 2) },
    { x: Math.round(rect.left + rect.width * 0.7), y: Math.round(rect.top + rect.height / 2) },
  ];

  for (const point of points) {
    const hit = document.elementFromPoint(point.x, point.y);
    const clickable = hit?.closest?.('button, [role="button"], a, span, div') || hit;
    if (clickable && isVisibleElement(clickable)) {
      return { target: clickable, x: point.x, y: point.y };
    }
  }
  return null;
}

async function selectAliasItemForEditing(item, email = '') {
  const normalizedEmail = normalizeLowerText(email).replace(/\s+/g, '');

  for (let attempt = 0; attempt < 6; attempt += 1) {
    await waitForAliasListStable(1800);
    const freshItem = findAliasItemByEmail(email) || item;
    freshItem.scrollIntoView?.({ block: 'center', inline: 'nearest' });
    await sleep(320);

    const directEmailNode = Array.from(freshItem.querySelectorAll('*')).find((node) => {
      if (!(node instanceof HTMLElement) || !isVisibleElement(node)) return false;
      return normalizeLowerText((node.innerText || node.textContent || '').replace(/\s+/g, '')) === normalizedEmail;
    }) || (normalizeLowerText((freshItem.innerText || freshItem.textContent || '').replace(/\s+/g, '')) === normalizedEmail ? freshItem : null);

    const targetNode = findTightAliasCard(directEmailNode || freshItem) || directEmailNode || freshItem;
    const rect = targetNode.getBoundingClientRect();
    const hoverX = Math.round(rect.left + Math.max(28, Math.min(90, rect.width * 0.18)));
    const hoverY = Math.round(rect.top + rect.height / 2);
    dispatchHoverSequence(targetNode, hoverX, hoverY);
    log(`Yahoo：已悬停旧一次性邮箱 ${email || '(unknown)'} (attempt ${attempt + 1})`, 'info');
    await sleep(550);

    const clickPoints = [
      [Math.round(rect.left + Math.max(36, Math.min(96, rect.width * 0.20))), Math.round(rect.top + rect.height / 2)],
      [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)],
      [Math.round(rect.left + Math.max(48, Math.min(140, rect.width * 0.28))), Math.round(rect.top + rect.height / 2)],
    ];

    for (const [clickX, clickY] of clickPoints) {
      dispatchClickSequence(targetNode, clickX, clickY);
      try { if (typeof targetNode.click === 'function') targetNode.click(); } catch {}
      log(`Yahoo：已点击旧一次性邮箱卡片主体 ${email || '(unknown)'} point=${clickX},${clickY} (attempt ${attempt + 1})`, 'info');

      let lastPanelEmail = '';
      for (let i = 0; i < 10; i += 1) {
        await sleep(220);
        const panel = findAliasEditorPanel(email) || findAliasEditorPanel('');
        if (!panel) continue;
        const panelEmail = extractEditorPanelEmail(panel);
        if (panelEmail && panelEmail !== lastPanelEmail) {
          lastPanelEmail = panelEmail;
          log(`Yahoo：已打开编辑面板，面板邮箱=${panelEmail}`, 'info');
        }
        if (!normalizedEmail || panelEmail.replace(/\s+/g, '') === normalizedEmail) {
          return panel;
        }
      }
    }
  }

  const snippets = Array.from(document.querySelectorAll('section, div, aside, article'))
    .filter((node) => isVisibleElement(node))
    .map((node) => normalizeText(node.innerText || node.textContent || ''))
    .filter((text) => /编辑|edit|移除地址|remove address/.test(text))
    .slice(0, 3)
    .join(' || ');
  log(`Yahoo：编辑面板候选片段=${snippets || '(none)'}`, 'warn');
  return null;
}

function getDialogCandidates(pattern) {
  return Array.from(document.querySelectorAll('[role="dialog"], dialog, [aria-modal="true"], div')).filter((node) => {
    if (!isVisibleElement(node)) return false;
    const text = normalizeLowerText(node.innerText || node.textContent || '');
    if (!pattern.test(text)) return false;
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return rect.width >= 260
      && rect.height >= 120
      && rect.left >= 0
      && rect.top >= 0
      && rect.left + rect.width <= window.innerWidth + 20
      && rect.top + rect.height <= window.innerHeight + 20
      && (style.position === 'fixed' || style.position === 'absolute');
  }).sort((left, right) => {
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    return (leftRect.width * leftRect.height) - (rightRect.width * rightRect.height);
  });
}

function findDialogByText(pattern) {
  return getDialogCandidates(pattern)[0] || null;
}

function findVisibleDialog() {
  return findDialogByText(/你已经达到极限了|达到极限|limit|upgrade|升级/);
}

function findDeleteConfirmDialog() {
  const candidates = getDialogCandidates(/删除.*@yahoo\.com|这将从您的一次性电子邮件地址列表中删除|remove.*@yahoo\.com|delete.*@yahoo\.com/);
  return candidates.find((node) => {
    const text = normalizeLowerText(node.innerText || node.textContent || '');
    return /取消|cancel/.test(text) && /删除|remove|delete/.test(text);
  }) || candidates[0] || null;
}

async function closeLimitDialogIfPresent() {
  const dialog = findVisibleDialog();
  if (!dialog) {
    return false;
  }

  log('Yahoo：检测到“达到极限”弹窗，正在尝试关闭...', 'warn');

  const closeButton = Array.from(dialog.querySelectorAll('button, [role="button"], span, div')).find((node) => {
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    return isVisibleElement(node) && (/close|关闭|×|x/.test(text));
  });

  if (closeButton) {
    simulateClick(closeButton);
    await sleep(800);
    return true;
  }

  const clickableNodes = Array.from(dialog.querySelectorAll('button, [role="button"], span, div, svg')).filter((node) => {
    const host = node instanceof SVGElement ? node.parentElement : node;
    if (!host || !isVisibleElement(host)) return false;
    const rect = host.getBoundingClientRect();
    const dialogRect = dialog.getBoundingClientRect();
    return rect.width > 0
      && rect.height > 0
      && rect.width <= 40
      && rect.height <= 40
      && rect.top <= dialogRect.top + 60
      && rect.left >= dialogRect.left + dialogRect.width * 0.7;
  });

  const fallbackClose = clickableNodes[0] instanceof SVGElement ? clickableNodes[0].parentElement : clickableNodes[0];
  if (fallbackClose) {
    simulateClick(fallbackClose);
    await sleep(800);
    return true;
  }

  return false;
}

function findDeleteConfirmButton(dialog) {
  if (!dialog) return null;

  const exactCandidates = Array.from(dialog.querySelectorAll('button, [role="button"], span, div')).filter((node) => {
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    return isVisibleElement(node) && /^(删除|delete|remove)$/.test(text);
  });
  if (exactCandidates.length) {
    return exactCandidates.sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
    })[0] || null;
  }

  const buttonCandidates = Array.from(dialog.querySelectorAll('button, [role="button"]')).filter((node) => {
    if (!isVisibleElement(node)) return false;
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    if (/取消|cancel|关闭|close/.test(text)) return false;
    const rect = node.getBoundingClientRect();
    const dialogRect = dialog.getBoundingClientRect();
    return rect.width >= 60
      && rect.height >= 32
      && rect.top >= dialogRect.top + dialogRect.height * 0.45
      && rect.left >= dialogRect.left + dialogRect.width * 0.45;
  });
  if (buttonCandidates.length) {
    return buttonCandidates.sort((left, right) => {
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      if (Math.abs(rightRect.top - leftRect.top) > 8) return rightRect.top - leftRect.top;
      return rightRect.left - leftRect.left;
    })[0] || null;
  }

  const genericCandidates = Array.from(dialog.querySelectorAll('span, div')).filter((node) => {
    if (!isVisibleElement(node)) return false;
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    if (/取消|cancel|关闭|close/.test(text)) return false;
    const rect = node.getBoundingClientRect();
    const dialogRect = dialog.getBoundingClientRect();
    return rect.width >= 60
      && rect.height >= 24
      && rect.top >= dialogRect.top + dialogRect.height * 0.45
      && rect.left >= dialogRect.left + dialogRect.width * 0.45
      && /删除|delete|remove/.test(text);
  });
  return genericCandidates.sort((left, right) => {
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    if (Math.abs(rightRect.top - leftRect.top) > 8) return rightRect.top - leftRect.top;
    return rightRect.left - leftRect.left;
  })[0] || null;
}

async function confirmDeleteDialogIfPresent(email = '') {
  const normalizedEmail = normalizeLowerText(email);
  let dialog = null;
  for (let i = 0; i < 20 && !dialog; i += 1) {
    const candidate = findDeleteConfirmDialog();
    const dialogEmail = extractEditorPanelEmail(candidate || null);
    if (candidate && (!normalizedEmail || !dialogEmail || dialogEmail === normalizedEmail)) {
      dialog = candidate;
      break;
    }
    await sleep(200);
  }

  if (!dialog) {
    log(`Yahoo：未检测到 ${email || '(unknown)'} 的删除确认弹窗`, 'warn');
    return false;
  }

  const dialogEmail = extractEditorPanelEmail(dialog || null);
  log(`Yahoo：已检测到 ${email || '(unknown)'} 的删除确认弹窗 dialogEmail=${dialogEmail || '(unknown)'}`, 'info');

  const confirmButton = findDeleteConfirmButton(dialog);
  if (!confirmButton) {
    log(`Yahoo：未找到 ${email || '(unknown)'} 删除确认按钮`, 'warn');
    return false;
  }

  const rect = confirmButton.getBoundingClientRect();
  const x = Math.round(rect.left + rect.width / 2);
  const y = Math.round(rect.top + rect.height / 2);
  dispatchHoverSequence(confirmButton, x, y);
  await sleep(120);
  dispatchClickSequence(confirmButton, x, y);
  try {
    if (typeof confirmButton.click === 'function') confirmButton.click();
  } catch {}
  log(`Yahoo：已确认删除 ${email || '(unknown)'} target=${confirmButton.tagName || 'unknown'} rect=${Math.round(rect.width)}x${Math.round(rect.height)}`, 'info');
  await sleep(2200);
  return true;
}

async function clickDeleteForAliasItem(item) {
  const email = extractAliasEmailFromItem(item);
  log(`Yahoo：准备删除旧一次性邮箱 ${email || '(unknown)'}`, 'info');

  const freshItem = findAliasItemByEmail(email) || item;
  freshItem.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  await sleep(260);

  const hoverTarget = findTightAliasCard(freshItem) || freshItem;
  const hoverRect = hoverTarget.getBoundingClientRect();
  const hoverX = Math.round(hoverRect.left + Math.max(32, Math.min(88, hoverRect.width * 0.18)));
  const hoverY = Math.round(hoverRect.top + hoverRect.height / 2);
  dispatchHoverSequence(hoverTarget, hoverX, hoverY);
  await sleep(520);

  let inlineDelete = findHoveredAliasDeleteButton(hoverTarget) || findHoveredAliasDeleteButton(freshItem);
  if (inlineDelete) {
    const deleteRect = inlineDelete.getBoundingClientRect();
    const deleteX = Math.round(deleteRect.left + deleteRect.width / 2);
    const deleteY = Math.round(deleteRect.top + deleteRect.height / 2);
    const deleteText = normalizeLowerText(inlineDelete.getAttribute?.('aria-label') || inlineDelete.textContent || inlineDelete.title || '') || '(empty)';
    log(`Yahoo：已命中行内删除按钮 text=${deleteText} target=${inlineDelete.tagName || 'unknown'} rect=${Math.round(deleteRect.width)}x${Math.round(deleteRect.height)}`, 'info');
    dispatchHoverSequence(inlineDelete, deleteX, deleteY);
    await sleep(120);
    dispatchClickSequence(inlineDelete, deleteX, deleteY);
    try { if (typeof inlineDelete.click === 'function') inlineDelete.click(); } catch {}
    await sleep(900);

    const confirmedInline = await confirmDeleteDialogIfPresent(email);
    if (confirmedInline) {
      await closeLimitDialogIfPresent();
      return true;
    }
    log(`Yahoo：行内删除按钮点击后未出现 ${email || '(unknown)'} 的确认弹窗，回退编辑面板方案`, 'warn');
  }

  const editorPanel = await selectAliasItemForEditing(freshItem, email);
  if (!editorPanel) {
    log(`Yahoo：未能打开 ${email || '(unknown)'} 的编辑面板`, 'warn');
    return false;
  }
  log(`Yahoo：已打开 ${email || '(unknown)'} 的编辑面板`, 'info');

  const removeButton = findRemoveAddressButton(editorPanel);
  if (!removeButton) {
    log(`Yahoo：未找到 ${email || '(unknown)'} 的“移除地址”按钮`, 'warn');
    return false;
  }

  removeButton.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  await sleep(300);

  const removeTarget = removeButton.closest?.('button, [role="button"], a, div') || removeButton;
  const hit = findClickableTargetAtCenter(removeTarget) || findClickableTargetAtCenter(removeButton);
  const rect = (hit?.target || removeTarget).getBoundingClientRect();
  const x = hit?.x ?? Math.round(rect.left + rect.width / 2);
  const y = hit?.y ?? Math.round(rect.top + rect.height / 2);
  const clickTarget = hit?.target || removeTarget;
  const labelText = normalizeLowerText(removeButton.getAttribute?.('aria-label') || removeButton.textContent || removeButton.title || '') || '(empty)';
  log(`Yahoo：已命中“移除地址”按钮 text=${labelText} target=${clickTarget.tagName || 'unknown'} rect=${Math.round(rect.width)}x${Math.round(rect.height)}`, 'info');

  dispatchHoverSequence(clickTarget, x, y);
  await sleep(180);
  dispatchClickSequence(clickTarget, x, y);
  try {
    if (typeof clickTarget.click === 'function') clickTarget.click();
    else if (typeof removeTarget.click === 'function') removeTarget.click();
  } catch {}

  await sleep(1000);

  const confirmed = await confirmDeleteDialogIfPresent(email);
  if (!confirmed) {
    log(`Yahoo：点击“移除地址”后未出现 ${email || '(unknown)'} 的确认弹窗`, 'warn');
    return false;
  }
  await closeLimitDialogIfPresent();
  return true;
}

async function deleteAllOldAliases() {
  const deleted = [];
  for (let round = 0; round < 10; round += 1) {
    throwIfStopped();
    await waitForAliasListStable(2200);
    const aliases = collectAliasItems();
    log(`Yahoo：当前检测到 ${aliases.length} 个旧一次性邮箱`, 'info');
    if (!aliases.length) {
      break;
    }

    if (aliases.length < 3) {
      log(`Yahoo：当前仅剩 ${aliases.length} 个旧一次性邮箱，未达到上限，跳过后续删除并直接进入创建`, 'warn');
      break;
    }

    const item = aliases[0];
    const email = extractAliasEmailFromItem(item);
    const freshItem = findAliasItemByEmail(email) || item;
    const beforeCount = aliases.length;
    const ok = await clickDeleteForAliasItem(freshItem);
    if (!ok) {
      log(`Yahoo：未能命中 ${email || '(unknown)'} 的删除按钮`, 'warn');
      break;
    }

    let removed = false;
    for (let waitRound = 0; waitRound < 15; waitRound += 1) {
      await sleep(500);
      const currentAliases = collectAliasItems().map(extractAliasEmailFromItem).filter(Boolean);
      if (!currentAliases.includes(email) || currentAliases.length < beforeCount) {
        removed = true;
        log(`Yahoo：旧一次性邮箱已删除 ${email || '(unknown)'}`, 'ok');
        break;
      }
    }

    if (removed && email) {
      deleted.push(email);
    } else {
      log(`Yahoo：等待删除 ${email || '(unknown)'} 生效超时`, 'warn');
      break;
    }
  }
  return deleted;
}

function generateAliasPrefix(length = 10) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let output = '';
  for (let i = 0; i < length; i += 1) {
    output += chars[Math.floor(Math.random() * chars.length)];
  }
  return output;
}

function findYahooButtonByText(patterns = [], root = document) {
  return Array.from(root.querySelectorAll('button, [role="button"], a, span')).find((node) => {
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    return patterns.some((pattern) => pattern.test(text)) && isVisibleElement(node);
  }) || null;
}

function findYahooCreatePanel() {
  const panels = Array.from(document.querySelectorAll('section, div, aside, article, [role="dialog"], dialog')).filter((node) => {
    if (!isVisibleElement(node)) return false;
    const text = normalizeLowerText(node.innerText || node.textContent || '');
    const rect = node.getBoundingClientRect();
    if (rect.width < 260 || rect.height < 180) return false;
    if (rect.left < window.innerWidth * 0.45) return false;
    if (!/添加一次性电子邮件地址|add disposable address|add disposable email address|创建一次性电子邮件地址|create disposable|name your address|choose.*address|keyword|关键词/.test(text)) {
      return false;
    }
    if (!/关键词|keyword|姓名|描述|save|保存|节省|cancel|取消|description|name|address/.test(text)) {
      return false;
    }
    return true;
  });
  return panels.sort((left, right) => {
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    if (Math.abs(rightRect.left - leftRect.left) > 20) return rightRect.left - leftRect.left;
    return (rightRect.width * rightRect.height) - (leftRect.width * leftRect.height);
  })[0] || null;
}

function findYahooAliasInput() {
  const panel = findYahooCreatePanel();
  const scopes = [panel, document].filter(Boolean);

  for (const scope of scopes) {
    const inputs = Array.from(scope.querySelectorAll('input, textarea, [contenteditable="true"], [role="textbox"]'));

    const semanticMatch = inputs.find((node) => {
      const host = node instanceof HTMLElement ? node : null;
      if (!host || !isVisibleElement(host)) return false;
      if (host instanceof HTMLInputElement || host instanceof HTMLTextAreaElement) {
        if (host.disabled || host.readOnly) return false;
      }
      const text = normalizeLowerText([
        host.getAttribute?.('placeholder') || '',
        host.getAttribute?.('aria-label') || '',
        host.getAttribute?.('name') || '',
        host.getAttribute?.('id') || '',
        host.getAttribute?.('data-test-id') || '',
        host.getAttribute?.('data-test') || '',
        host.labels?.[0]?.textContent || '',
        host.parentElement?.innerText || '',
        host.closest('div,section,form,[role="dialog"]')?.innerText || '',
      ].join(' '));
      return /关键词|keyword|alias|address|name your address|create your address|choose.*address/.test(text);
    });
    if (semanticMatch) return semanticMatch;

    const sizedMatch = inputs.find((node) => {
      const host = node instanceof HTMLElement ? node : null;
      if (!host || !isVisibleElement(host)) return false;
      if (host instanceof HTMLInputElement || host instanceof HTMLTextAreaElement) {
        if (host.disabled || host.readOnly) return false;
      }
      const rect = host.getBoundingClientRect();
      const type = normalizeLowerText(host.getAttribute?.('type') || '');
      if (/hidden|checkbox|radio|submit|button/.test(type)) return false;
      return rect.width >= 120 && rect.height >= 24;
    });
    if (sizedMatch) return sizedMatch;
  }

  return null;
}

function findYahooDisposableSectionHeading() {
  const candidates = Array.from(document.querySelectorAll('h1, h2, h3, h4, div, span')).filter((node) => {
    if (!(node instanceof HTMLElement) || !isVisibleElement(node)) return false;
    const text = normalizeLowerText(node.innerText || node.textContent || '');
    return /一次性电子邮件地址|disposable email addresses|disposable email address|disposable address/.test(text)
      && !/@yahoo\.com/.test(text);
  });
  return candidates.sort((left, right) => {
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    return leftRect.top - rightRect.top;
  })[0] || null;
}

function findYahooDisposableAddButton() {
  const buttonSelectors = 'button, [role="button"], a, span, div';
  const section = findDisposableAliasSection();

  if (section) {
    const sectionRect = section.getBoundingClientRect();
    const scoped = Array.from(section.querySelectorAll(buttonSelectors)).filter((node) => {
      if (!isVisibleElement(node)) return false;
      const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
      if (!/^(添加|add)$/.test(text)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width >= 40
        && rect.height >= 24
        && rect.top >= sectionRect.top - 6
        && rect.top <= sectionRect.top + 90
        && rect.left >= sectionRect.left + sectionRect.width * 0.72;
    });
    if (scoped.length) {
      return scoped.sort((left, right) => {
        const leftRect = left.getBoundingClientRect();
        const rightRect = right.getBoundingClientRect();
        return Math.abs(leftRect.top - sectionRect.top) - Math.abs(rightRect.top - sectionRect.top)
          || (rightRect.left - leftRect.left);
      })[0];
    }
  }

  const heading = findYahooDisposableSectionHeading();
  if (heading) {
    const headingRect = heading.getBoundingClientRect();
    const nearHeading = Array.from(document.querySelectorAll(buttonSelectors)).filter((node) => {
      if (!isVisibleElement(node)) return false;
      const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
      if (!/^(添加|add)$/.test(text)) return false;
      const rect = node.getBoundingClientRect();
      return rect.width >= 40
        && rect.height >= 24
        && Math.abs((rect.top + rect.height / 2) - (headingRect.top + headingRect.height / 2)) <= 28
        && rect.left >= headingRect.left + Math.max(240, headingRect.width * 0.8);
    });
    if (nearHeading.length) {
      return nearHeading.sort((left, right) => {
        const leftRect = left.getBoundingClientRect();
        const rightRect = right.getBoundingClientRect();
        return Math.abs(leftRect.top - headingRect.top) - Math.abs(rightRect.top - headingRect.top)
          || (rightRect.left - leftRect.left);
      })[0];
    }
  }

  const globalCandidates = Array.from(document.querySelectorAll(buttonSelectors)).filter((node) => {
    if (!isVisibleElement(node)) return false;
    const text = normalizeLowerText(node.getAttribute?.('aria-label') || node.textContent || node.title || '');
    return /^(添加|add)$/.test(text) || /new disposable|disposable.*add|添加一次性|创建一次性/.test(text);
  });
  return globalCandidates.sort((left, right) => {
    const leftRect = left.getBoundingClientRect();
    const rightRect = right.getBoundingClientRect();
    return rightRect.top - leftRect.top || rightRect.left - leftRect.left;
  })[0] || findYahooButtonByText([
    /new\s+disposable\s+address/i,
    /新建一次性电子邮箱/i,
    /一次性电子邮箱/i,
    /create/i,
    /new/i,
    /添加/i,
    /创建/i,
  ]);
}

async function handleCreateYahooTempAlias(payload) {
  log('Yahoo：已进入创建临时邮箱流程', 'info');
  await ensureOnYahooSettings();
  await waitForAnySelector(['main', 'form', 'button'], 15000);
  ensureYahooLoggedIn('创建 Yahoo 临时邮箱');

  await closeLimitDialogIfPresent();
  const deletedAliases = await deleteAllOldAliases();
  log(`Yahoo：删除旧一次性邮箱完成，已删除 ${deletedAliases.length} 个`, 'info');
  await closeLimitDialogIfPresent();

  const remainingAliases = collectAliasItems().map(extractAliasEmailFromItem).filter(Boolean);
  if (remainingAliases.length >= 3) {
    throw new Error(`创建 Yahoo 临时邮箱失败：当前仍存在 ${remainingAliases.length} 个旧的一次性邮箱，已达到 Yahoo Disposable Address 上限：${remainingAliases.join('，')}。请先手动删除后重试。`);
  }
  if (remainingAliases.length > 0) {
    log(`Yahoo：仍剩余 ${remainingAliases.length} 个旧一次性邮箱，未再强制删除，继续直接创建新邮箱`, 'warn');
  }

  const prefix = normalizeLowerText(payload.prefix || '') || generateAliasPrefix(10);
  log(`Yahoo：准备创建新一次性邮箱，关键词=${prefix}`, 'info');

  const addButton = findYahooDisposableAddButton();
  if (!addButton) {
    throw new Error('创建 Yahoo 临时邮箱失败：未找到“新建一次性电子邮箱”按钮，请确认你已进入 settings/2 页面。');
  }

  const addRect = addButton.getBoundingClientRect();
  const addX = Math.round(addRect.left + addRect.width / 2);
  const addY = Math.round(addRect.top + addRect.height / 2);
  log(`Yahoo：已定位“添加”按钮 tag=${addButton.tagName || 'unknown'} rect=${Math.round(addRect.width)}x${Math.round(addRect.height)} pos=${addX},${addY}`, 'info');

  let createPanel = null;
  const clickTargets = [
    addButton.closest?.('button, [role="button"], a, div') || addButton,
    document.elementFromPoint(addX, addY)?.closest?.('button, [role="button"], a, div') || addButton,
  ].filter(Boolean);

  for (const target of clickTargets) {
    dispatchHoverSequence(target, addX, addY);
    await sleep(120);
    dispatchClickSequence(target, addX, addY);
    try { if (typeof target.click === 'function') target.click(); } catch {}
    log(`Yahoo：已点击“添加”按钮 target=${target.tagName || 'unknown'}`, 'info');

    for (let i = 0; i < 8 && !createPanel; i += 1) {
      await sleep(250);
      createPanel = findYahooCreatePanel();
    }
    if (createPanel) break;
  }

  if (!createPanel) {
    const section = findDisposableAliasSection();
    if (section) {
      const sectionRect = section.getBoundingClientRect();
      const fallbackX = Math.round(sectionRect.right - 32);
      const fallbackY = Math.round(sectionRect.top + 34);
      const fallbackTarget = document.elementFromPoint(fallbackX, fallbackY)?.closest?.('button, [role="button"], a, div');
      if (fallbackTarget) {
        dispatchHoverSequence(fallbackTarget, fallbackX, fallbackY);
        await sleep(120);
        dispatchClickSequence(fallbackTarget, fallbackX, fallbackY);
        try { if (typeof fallbackTarget.click === 'function') fallbackTarget.click(); } catch {}
        log(`Yahoo：已执行“添加”按钮兜底点击 target=${fallbackTarget.tagName || 'unknown'} pos=${fallbackX},${fallbackY}`, 'warn');
        for (let i = 0; i < 8 && !createPanel; i += 1) {
          await sleep(250);
          createPanel = findYahooCreatePanel();
        }
      }
    }
  }
  if (!createPanel) {
    throw new Error('创建 Yahoo 临时邮箱失败：点击“添加”后未出现创建面板。');
  }
  log('Yahoo：已识别到右侧创建面板', 'info');

  let input = findYahooAliasInput();
  if (!input) {
    for (let i = 0; i < 20 && !input; i += 1) {
      await sleep(300);
      input = findYahooAliasInput();
    }
  }
  if (!input) {
    const panelText = normalizeText((findYahooCreatePanel()?.innerText || findYahooCreatePanel()?.textContent || '')).slice(0, 500);
    throw new Error(`创建 Yahoo 临时邮箱失败：未找到一次性邮箱输入框。创建面板片段：${panelText || '(empty)'}`);
  }
  fillInput(input, prefix);
  try { input.focus?.(); } catch {}
  if (input instanceof HTMLElement && input.getAttribute('contenteditable') === 'true') {
    input.textContent = prefix;
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prefix }));
  }
  log(`Yahoo：已填写关键词输入框 tag=${input.tagName || 'unknown'}`, 'info');
  await sleep(500);

  const saveButton = findYahooButtonByText([
    /save/i,
    /done/i,
    /create/i,
    /add/i,
    /完成/i,
    /保存/i,
    /节省/i,
    /创建/i,
    /添加/i,
  ], findYahooCreatePanel() || document);
  if (!saveButton) {
    throw new Error('创建 Yahoo 临时邮箱失败：未找到保存/创建按钮。');
  }

  simulateClick(saveButton);
  log('Yahoo：已点击“节省/保存”按钮', 'info');
  await sleep(2500);
  await closeLimitDialogIfPresent();

  const aliases = collectAliasItems();
  const createdAlias = aliases.map(extractAliasEmailFromItem).find((email) => email.includes(prefix));
  if (!createdAlias) {
    throw new Error('创建 Yahoo 临时邮箱失败：创建后未在页面中读取到新别名，请确认当前账号已开启 Disposable Address 功能。');
  }

  return {
    ok: true,
    email: createdAlias,
    deletedAliases,
  };
}
