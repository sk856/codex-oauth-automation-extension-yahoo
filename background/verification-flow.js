(function attachBackgroundVerificationFlow(root, factory) {
  root.MultiPageBackgroundVerificationFlow = factory();
})(typeof self !== 'undefined' ? self : globalThis, function createBackgroundVerificationFlowModule() {
  /**
   * 創建並返回驗證碼流程相關的輔助函數集合
   */
  function createVerificationFlowHelpers(deps = {}) {
    const {
      addLog,
      chrome,
      CLOUDFLARE_TEMP_EMAIL_PROVIDER,
      completeStepFromBackground,
      confirmCustomVerificationStepBypassRequest,
      getHotmailVerificationPollConfig,
      getHotmailVerificationRequestTimestamp,
      handleMail2925LimitReachedError,
      getState,
      getTabId,
      HOTMAIL_PROVIDER,
      isMail2925LimitReachedError,
      isStopError,
      isTabAlive,
      LUCKMAIL_PROVIDER,
      MAIL_2925_VERIFICATION_INTERVAL_MS,
      MAIL_2925_VERIFICATION_MAX_ATTEMPTS,
      pollCloudflareTempEmailVerificationCode,
      pollHotmailVerificationCode,
      pollLuckmailVerificationCode,
      reuseOrCreateTab,
      sendToContentScript,
      sendToMailContentScriptResilient,
      setState,
      sleepWithStop,
      throwIfStopped,
      VERIFICATION_POLL_MAX_ROUNDS,
    } = deps;

    /**
     * 取得目前步驟對應的儲存鍵名 (註冊/登入驗證碼)
     */
    function getVerificationCodeStateKey(step) {
      return step === 4 ? 'lastSignupCode' : 'lastLoginCode';
    }

    /**
     * 取得目前步驟的顯示標籤
     */
    function getVerificationCodeLabel(step) {
      return step === 4 ? '注册' : '登录';
    }

    /**
     * 取得儲存「驗證碼重發次數」的狀態鍵名
     */
    function getVerificationResendStateKey() {
      return 'verificationResendCount';
    }

    /**
     * 正規化驗證碼重發次數，確保其在 0~20 之間
     */
    function normalizeVerificationResendCount(value, fallback = 0) {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        return Math.max(0, Math.floor(Number(fallback) || 0));
      }

      return Math.min(20, Math.max(0, Math.floor(numeric)));
    }

    /**
     * 取得舊版相容的預設驗證碼重發次數
     */
    function getLegacyVerificationResendCountDefault(step, options = {}) {
      const requestFreshCodeFirst = Boolean(options.requestFreshCodeFirst);
      const legacyMaxRounds = Math.max(1, Math.floor(Number(VERIFICATION_POLL_MAX_ROUNDS) || 1));
      if (step === 4 && requestFreshCodeFirst) {
        return legacyMaxRounds;
      }
      return Math.max(0, legacyMaxRounds - 1);
    }

    /**
     * 取得設定中允許的驗證碼重發次數
     */
    function getConfiguredVerificationResendCount(step, state, options = {}) {
      const stateKey = getVerificationResendStateKey(step);
      const configuredValue = state?.[stateKey] !== undefined
        ? state[stateKey]
        : (state?.signupVerificationResendCount ?? state?.loginVerificationResendCount);
      return normalizeVerificationResendCount(
        configuredValue,
        getLegacyVerificationResendCountDefault(step, options)
      );
    }

    /**
     * 決定最大允許的重新發送請求次數
     */
    function resolveMaxResendRequests(pollOverrides = {}) {
      if (pollOverrides.maxResendRequests !== undefined) {
        return normalizeVerificationResendCount(pollOverrides.maxResendRequests, 0);
      }

      const legacyMaxRounds = Number(pollOverrides.maxRounds);
      if (Number.isFinite(legacyMaxRounds)) {
        return Math.max(0, Math.floor(legacyMaxRounds) - 1);
      }

      return Math.max(0, Math.floor(Number(VERIFICATION_POLL_MAX_ROUNDS) || 1) - 1);
    }

    /**
     * 在自定義郵箱模式下，確認是否跳過自動驗證流程（等待使用者手動輸入）
     */
    async function confirmCustomVerificationStepBypass(step) {
      const verificationLabel = getVerificationCodeLabel(step);
      await addLog(`步骤 ${step}：当前为自定义邮箱模式，请手动在页面中输入${verificationLabel}验证码并进入下一页面。`, 'warn');

      let response = null;
      try {
        response = await confirmCustomVerificationStepBypassRequest(step);
      } catch {
        throw new Error(`步骤 ${step}：无法打开确认弹窗，请先保持侧边栏打开后重试。`);
      }

      if (response?.error) {
        throw new Error(response.error);
      }
      if (step === 8 && response?.addPhoneDetected) {
        throw new Error('步骤 8：验证码提交后页面进入手机号页面，当前流程无法继续自动授权。 URL: https://auth.openai.com/add-phone');
      }
      if (!response?.confirmed) {
        throw new Error(`步骤 ${step}：已取消手动${verificationLabel}验证码确认。`);
      }

      await setState({
        lastEmailTimestamp: null,
        signupVerificationRequestedAt: null,
        loginVerificationRequestedAt: null,
      });
      await deps.setStepStatus(step, 'skipped');
      await addLog(`步骤 ${step}：已确认手动完成${verificationLabel}验证码输入，当前步骤已跳过。`, 'warn');
    }

    function inferMailProvider(mail = {}, state = {}) {
      const explicitProvider = String(mail?.provider || '').trim().toLowerCase();
      if (explicitProvider) {
        return explicitProvider;
      }

      const stateProvider = String(state?.mailProvider || '').trim().toLowerCase();
      if (stateProvider) {
        return stateProvider;
      }

      const source = String(mail?.source || '').trim().toLowerCase();
      const injectSource = String(mail?.injectSource || '').trim().toLowerCase();
      const label = String(mail?.label || '').trim().toLowerCase();
      const url = String(mail?.url || '').trim().toLowerCase();
      const combined = `${source} ${injectSource} ${label} ${url}`;

      if (/yahoo/.test(combined)) return 'yahoo';
      if (/2925/.test(combined)) return '2925';
      if (/hotmail/.test(combined)) return HOTMAIL_PROVIDER;
      if (/luckmail/.test(combined)) return LUCKMAIL_PROVIDER;
      if (/cloudflare/.test(combined)) return CLOUDFLARE_TEMP_EMAIL_PROVIDER;
      return explicitProvider || stateProvider || '';
    }

    function withResolvedMailProvider(mail = {}, state = {}) {
      const provider = inferMailProvider(mail, state);
      if (!mail || typeof mail !== 'object') {
        return { provider };
      }
      if (String(mail?.provider || '').trim().toLowerCase() === provider) {
        return mail;
      }
      return { ...mail, provider };
    }

    function getVerificationPollPayload(step, state, overrides = {}) {
      // 判斷當前提供商是否為 2925
      const is2925Provider = state?.mailProvider === '2925';
      // 判斷當前提供商是否為 Yahoo
      const isYahooProvider = state?.mailProvider === 'yahoo';
      const defaultStandardMaxAttempts = isYahooProvider ? 60 : 5;
      const mail2925MatchTargetEmail = is2925Provider
        && String(state?.mail2925Mode || '').trim().toLowerCase() === 'receive';

      const get2925FilterTimestamp = (stepNum) => {
        const requestedAt = stepNum === 4
          ? (state.signupVerificationRequestedAt || state.step3CompletedAt)
          : (state.loginVerificationRequestedAt || state.step7CompletedAt);

        if (requestedAt && Number.isFinite(requestedAt)) {
          return Math.max(0, requestedAt - 60000);
        }

        return Math.max(0, Date.now() - 300000);
      };

      if (step === 4) {
        return {
          filterAfterTimestamp: is2925Provider ? get2925FilterTimestamp(4) : getHotmailVerificationRequestTimestamp(4, state),
          senderFilters: ['openai', 'noreply', 'verify', 'auth', 'duckduckgo', 'forward'],
          subjectFilters: ['verify', 'verification', 'code', '验证码', 'confirm'],
          targetEmail: state.email,
          mail2925MatchTargetEmail,
          maxAttempts: is2925Provider ? MAIL_2925_VERIFICATION_MAX_ATTEMPTS : defaultStandardMaxAttempts,
          intervalMs: is2925Provider ? MAIL_2925_VERIFICATION_INTERVAL_MS : (isYahooProvider ? 5000 : 3000),
          keepRefreshingUntilCode: isYahooProvider,
          ...overrides,
        };
      }

      return {
        filterAfterTimestamp: is2925Provider ? get2925FilterTimestamp(8) : getHotmailVerificationRequestTimestamp(8, state),
        senderFilters: ['openai', 'noreply', 'verify', 'auth', 'chatgpt', 'duckduckgo', 'forward'],
        subjectFilters: ['verify', 'verification', 'code', '验证码', 'confirm', 'login'],
        targetEmail: String(state?.step8VerificationTargetEmail || '').trim() || state.email,
        mail2925MatchTargetEmail,
        maxAttempts: is2925Provider ? MAIL_2925_VERIFICATION_MAX_ATTEMPTS : defaultStandardMaxAttempts,
        intervalMs: is2925Provider ? MAIL_2925_VERIFICATION_INTERVAL_MS : (isYahooProvider ? 5000 : 3000),
        keepRefreshingUntilCode: isYahooProvider,
        ...overrides,
      };
    }

    /**
     * 取得當前步驟剩餘的可用時間預算（毫秒）
     */
    async function getRemainingTimeBudgetMs(step, options = {}, actionLabel = '') {
      const resolver = typeof options.getRemainingTimeMs === 'function'
        ? options.getRemainingTimeMs
        : null;
      if (!resolver) {
        return null;
      }

      const value = await resolver({ step, actionLabel });
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        return null;
      }

      return Math.max(0, Math.floor(numeric));
    }

    /**
     * 根據剩餘時間計算內容腳本請求的超時時間
     */
    async function getResponseTimeoutMsForStep(step, options = {}, fallbackMs = 30000, actionLabel = '') {
      const remainingMs = await getRemainingTimeBudgetMs(step, options, actionLabel);
      if (remainingMs === null) {
        return Math.max(1000, Number(fallbackMs) || 1000);
      }

      return Math.max(1000, Math.min(Math.max(1000, Number(fallbackMs) || 1000), remainingMs));
    }

    /**
     * 根據時間預算動態調整信箱輪詢的次數與超時設定
     */
    async function applyMailPollingTimeBudget(step, payload, options = {}, actionLabel = '') {
      // 複製一份 payload 準備覆寫
      const nextPayload = { ...payload };
      // 取得輪詢間隔（至少 1 毫秒）
      const intervalMs = Math.max(1, Number(nextPayload.intervalMs) || 3000);
      // 取得基礎最大嘗試次數
      const baseMaxAttempts = Math.max(1, Number(nextPayload.maxAttempts) || 1);
      // 是否禁用時間預算上限
      const disableTimeBudgetCap = Boolean(options.disableTimeBudgetCap);
      // 取得剩餘的可用時間預算（毫秒）
      const remainingMs = await getRemainingTimeBudgetMs(step, options, actionLabel);

      if (!disableTimeBudgetCap && remainingMs !== null) {
        // 如果有時間預算限制，重新計算最大允許的輪詢次數
        nextPayload.maxAttempts = Math.max(
          1,
          Math.min(baseMaxAttempts, Math.floor(Math.max(0, remainingMs - 1000) / intervalMs) + 1)
        );
      }

      // 預設的回應超時時間（保留 25 秒緩衝）
      const defaultResponseTimeoutMs = Math.max(45000, nextPayload.maxAttempts * intervalMs + 25000);
      // 最終決定的回應超時時間
      const responseTimeoutMs = disableTimeBudgetCap || remainingMs === null
        ? defaultResponseTimeoutMs
        : Math.max(1000, Math.min(defaultResponseTimeoutMs, remainingMs));

      return {
        payload: nextPayload,
        responseTimeoutMs,
        timeoutMs: responseTimeoutMs,
      };
    }

    async function recoverSignupPageAfterResendIfNeeded(step, options = {}) {
      const signupTabId = await getTabId('signup-page');
      if (!signupTabId) {
        return false;
      }

      const maxAttempts = 6;
      const responseTimeoutMs = await getResponseTimeoutMsForStep(
        step,
        options,
        12000,
        `重新发送${getVerificationCodeLabel(step)}验证码后的 405/重试页恢复`
      );

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        throwIfStopped();
        await chrome.tabs.update(signupTabId, { active: true }).catch(() => {});

        try {
          const result = await sendToContentScript('signup-page', {
            type: 'RECOVER_AUTH_RETRY_PAGE',
            step,
            source: 'background',
            payload: {
              logLabel: `步骤 ${step}：重新发送后检测到页面可能停留在 405/重试页，正在恢复`,
              pathPatterns: [],
              step,
              timeoutMs: Math.max(4000, responseTimeoutMs),
            },
          }, {
            responseTimeoutMs,
          });

          if (result?.error) {
            throw new Error(result.error);
          }

          if (result?.recovered || Number(result?.clickCount) > 0) {
            await addLog(`步骤 ${step}：重新发送后遇到的 405/重试页已恢复，接下来再切换到邮箱页。`, 'warn');
          }
          return Boolean(result?.recovered || Number(result?.clickCount) > 0);
        } catch (err) {
          const message = String(err?.message || err || '');
          if (attempt >= maxAttempts) {
            await addLog(`步骤 ${step}：重新发送后尝试恢复 405/重试页失败：${message}；将继续按后续流程尝试切换邮箱页。`, 'warn');
            return false;
          }
          await addLog(`步骤 ${step}：重新发送后认证页仍在跳转/重试恢复中（${attempt}/${maxAttempts}）：${message}`, 'info');
          await sleepWithStop(1000);
        }
      }

      return false;
    }

    async function requestVerificationCodeResend(step, options = {}) {
      throwIfStopped();
      const signupTabId = await getTabId('signup-page');
      if (!signupTabId) {
        if (options?.allowMissingSignupTab) {
          await addLog(`步骤 ${step}：认证页面标签页当前不可用，跳过本轮显式重新发送验证码，继续沿用当前页面状态检查邮箱。`, 'warn');
          return Date.now();
        }
        throw new Error('认证页面标签页已关闭，无法重新请求验证码。');
      }

      throwIfStopped();
      await chrome.tabs.update(signupTabId, { active: true });
      throwIfStopped();

      let result = null;
      try {
        result = await sendToContentScript('signup-page', {
          type: 'RESEND_VERIFICATION_CODE',
          step,
          source: 'background',
          payload: {},
        }, {
          responseTimeoutMs: await getResponseTimeoutMsForStep(
            step,
            options,
            30000,
            `重新发送${getVerificationCodeLabel(step)}验证码`
          ),
        });
      } catch (err) {
        const message = String(err?.message || err || '');
        if (/A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received/i.test(message)) {
          await addLog(`步骤 ${step}：重新发送${getVerificationCodeLabel(step)}验证码后页面发生跳转/405 重试，消息通道提前关闭；先尝试恢复认证页，再继续后续 Yahoo 流程。`, 'warn');
          result = { resent: true, channelClosedAfterNavigation: true };
        } else {
          throw err;
        }
      }

      if (result && result.error) {
        throw new Error(result.error);
      }

      if (step === 4 || step === 8) {
        await recoverSignupPageAfterResendIfNeeded(step, options);
      }

      await addLog(`步骤 ${step}：已请求新的${getVerificationCodeLabel(step)}验证码。`, 'warn');

      const requestedAt = Date.now();
      if (step === 4) {
        await setState({ signupVerificationRequestedAt: requestedAt });
      }
      if (step === 8) {
        await setState({ loginVerificationRequestedAt: requestedAt });
      }

      const currentState = await getState();
      if (currentState.mailProvider === '2925') {
        const mailTabId = await getTabId('mail-2925');
        if (mailTabId) {
          await chrome.tabs.update(mailTabId, { active: true });
          await addLog(`步骤 ${step}：已切换到 2925 邮箱标签页等待新邮件。`, 'info');
        }
      }

      return requestedAt;
    }

    /**
     * 判斷是否需要在輪詢 2925 郵箱前先清空歷史郵件
     */
    function shouldPreclear2925Mailbox(step, mail, options = {}) {
      if (mail?.provider !== '2925' || (step !== 4 && step !== 8)) {
        return false;
      }

      return !(Number(options.filterAfterTimestamp) > 0);
    }

    /**
     * 輪詢前清空 2925 郵箱，避免讀到舊驗證碼
     */
    async function clear2925MailboxBeforePolling(step, mail, options = {}) {
      if (!shouldPreclear2925Mailbox(step, mail, options)) {
        return;
      }

      throwIfStopped();
      await addLog(`步骤 ${step}：开始刷新 2925 邮箱前先清空全部邮件，避免读取旧验证码邮件。`, 'warn');

      try {
        const responseTimeoutMs = await getResponseTimeoutMsForStep(
          step,
          options,
          15000,
          '清空 2925 邮箱历史邮件'
        );
        const result = await sendToMailContentScriptResilient(
          mail,
          {
            type: 'DELETE_ALL_EMAILS',
            step,
            source: 'background',
            payload: {},
          },
          {
            timeoutMs: responseTimeoutMs,
            responseTimeoutMs,
            maxRecoveryAttempts: 2,
          }
        );

        if (result?.error) {
          throw new Error(result.error);
        }

        if (result?.deleted === false) {
          await addLog(`步骤 ${step}：未能确认 2925 邮箱已清空，将继续刷新等待新邮件。`, 'warn');
          return;
        }

        await addLog(`步骤 ${step}：2925 邮箱已预先清空，开始刷新等待新邮件。`, 'info');
      } catch (err) {
        if (isStopError(err)) {
          throw err;
        }
        await addLog(`步骤 ${step}：预清空 2925 邮箱失败，将继续刷新等待新邮件：${err.message}`, 'warn');
      }
    }

    /**
     * 在驗證碼提交成功後，觸發清理 2925 郵箱的任務
     */
    function triggerPostSuccessMailboxCleanup(step, mail) {
      if (mail?.provider !== '2925') {
        return;
      }

      const cleanupPromise = Promise.resolve().then(async () => {
        try {
          await sendToMailContentScriptResilient(
            mail,
            {
              type: 'DELETE_ALL_EMAILS',
              step,
              source: 'background',
              payload: {},
            },
            {
              timeoutMs: 10000,
              responseTimeoutMs: 5000,
              maxRecoveryAttempts: 1,
            }
          );
          await addLog(`步骤 ${step}：后台清理任务完成`, 'info');
        } catch (err) {
          await addLog(`步骤 ${step}：后台清理任务失败（非致命）：${err.message}`, 'warn');
        }
      });

      // 设置超时保护，防止清理任务无限期挂起
      const cleanupTimeout = setTimeout(() => {
        addLog(`步骤 ${step}：后台清理任务超时（30秒），已放弃等待`, 'warn').catch(() => {});
      }, 30000);

      cleanupPromise.finally(() => {
        clearTimeout(cleanupTimeout);
      }).catch(() => {
        // 防止未处理的 Promise rejection
      });
    }

    /**
     * 從錯誤訊息中解析出 Yahoo 郵箱需要重新打開的網址
     */
    function parseYahooReopenRequirement(error) {
      const message = String(error?.message || error || '');
      const match = message.match(/YAHOO_(?:INBOX|SETTINGS)_REOPEN_REQUIRED::(https?:\/\/\S+)/i);
      return match ? match[1] : '';
    }

    function getYahooInboxUrl(mail) {
      const fallbackUrl = 'https://mail.yahoo.com/n/inbox/all?listFilter=ALL_INBOX';
      const candidateUrl = String(mail?.url || '').trim();

      try {
        const parsed = new URL(candidateUrl);
        const isYahooInbox = /(^|\.)mail\.yahoo\.com$/i.test(parsed.hostname)
          && /^\/n\/inbox\/all\/?$/i.test(parsed.pathname || '');
        if (isYahooInbox) {
          const accountIds = String(parsed.searchParams.get('accountIds') || '').trim();
          return accountIds
            ? `${fallbackUrl}&accountIds=${encodeURIComponent(accountIds)}`
            : fallbackUrl;
        }
      } catch {}

      return fallbackUrl;
    }

    async function getYahooMailTabSnapshot(mail) {
      const source = String(mail?.source || '').trim();
      if (!source) {
        return { source, tabId: null, alive: false };
      }

      let tabId = null;
      if (typeof getTabId === 'function') {
        try {
          tabId = await getTabId(source);
        } catch {
          tabId = null;
        }
      }

      let alive = Number.isInteger(tabId);
      if (typeof isTabAlive === 'function') {
        try {
          alive = await isTabAlive(source);
        } catch {
          alive = Number.isInteger(tabId);
        }
      }

      return {
        source,
        tabId: Number.isInteger(tabId) ? tabId : null,
        alive: Boolean(alive),
      };
    }

    async function assertYahooMailTabAvailable(step, mail, contextLabel = '收件箱重建后') {
      let snapshot = null;
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        snapshot = await getYahooMailTabSnapshot(mail);
        if (snapshot.alive && Number.isInteger(snapshot.tabId)) {
          return snapshot;
        }
        if (attempt < 5) {
          await sleepWithStop(300);
        }
      }

      const sourceLabel = snapshot?.source || String(mail?.source || '').trim() || 'yahoo-mail';
      throw new Error(`步骤 ${step}：Yahoo ${contextLabel}仍未能定位到可用标签页（source=${sourceLabel}，tabId=${snapshot?.tabId ?? 'null'}）。请停止当前流程后重试。`);
    }

    async function reopenYahooMailTabIfNeeded(step, mail, error) {
      const reopenUrl = parseYahooReopenRequirement(error);
      if (!reopenUrl || mail?.provider !== 'yahoo' || typeof reuseOrCreateTab !== 'function') {
        return false;
      }

      const targetUrl = /\/n\/settings(?:\/2)?/i.test(reopenUrl)
        ? reopenUrl
        : getYahooInboxUrl(mail);

      await addLog(`Yahoo：检测到页面需要重开，准备关闭旧标签并重新打开 ${targetUrl}`, 'warn');

      let oldTabClosed = false;
      try {
        if (typeof isTabAlive === 'function' && await isTabAlive(mail.source)) {
          const existingTabId = await getTabId(mail.source);
          if (Number.isInteger(existingTabId)) {
            try {
              await chrome.tabs.remove(existingTabId);
              oldTabClosed = true;
              await addLog(`Yahoo：已关闭旧标签页 tabId=${existingTabId}`, 'info');
            } catch (removeErr) {
              await addLog(`Yahoo：关闭旧标签页失败：${removeErr?.message || removeErr}，可能已被用户关闭`, 'warn');
            }
            await sleepWithStop(400);
          }
        }
      } catch (err) {
        await addLog(`Yahoo：检查旧标签页状态时出错：${err?.message || err}，将继续创建新标签页`, 'warn');
      }

      await reuseOrCreateTab(mail.source, targetUrl, {
        inject: mail.inject,
        injectSource: mail.injectSource,
      });
<<<<<<< Updated upstream
      await new Promise((resolve) => setTimeout(resolve, 1800));
      await assertYahooMailTabAvailable(step, mail, '标签页重开后');
=======

      if (!Number.isInteger(newTabId)) {
        throw new Error(`Yahoo：重开标签页失败，未能获取有效的标签页 ID`);
      }

      await addLog(`Yahoo：新标签页已创建 tabId=${newTabId}，等待页面加载...`, 'info');
      await sleepWithStop(2500);
      await assertYahooMailTabAvailable(step, mail, '标签页重开后');

      if (typeof ensureContentScriptReadyOnTab === 'function') {
        await addLog(`Yahoo：标签页重开后，等待内容脚本就绪...`, 'info');
        try {
          await ensureContentScriptReadyOnTab(mail.source, newTabId, {
            inject: mail.inject,
            injectSource: mail.injectSource,
            timeoutMs: 30000,
            retryDelayMs: 800,
            logMessage: `步骤 ${step}：Yahoo 收件箱标签页重开后内容脚本仍在加载，正在等待就绪...`,
          });
          await addLog(`Yahoo：标签页重开后内容脚本已就绪，可以继续检查顶部邮件。`, 'info');
        } catch (err) {
          await addLog(`Yahoo：标签页重开后内容脚本就绪检查失败：${err?.message || err}，将继续尝试检查顶部邮件。`, 'warn');
        }
      }

>>>>>>> Stashed changes
      return true;
    }

    /**
     * 在輪詢前確保 Yahoo 處於收件匣頁面
     */
    async function ensureYahooInboxBeforePolling(step, mail, options = {}) {
      const effectiveProvider = inferMailProvider(mail);
      if (effectiveProvider !== 'yahoo') {
        return false;
      }

      const mailSource = String(mail?.source || '').trim();
      if (!mailSource) {
        await addLog(`步骤 ${step}：当前未提供可复用的 Yahoo 邮箱标签页上下文，跳过强制切回标准收件箱，直接继续顶部邮件检查。`, 'warn');
        return false;
      }

      const targetUrl = getYahooInboxUrl(mail);
      const waitMs = Math.max(0, Number(options.waitMs) || 1800);
      const logMessage = options.logMessage === undefined
        ? `步骤 ${step}：轮询 Yahoo 前先强制回到标准收件箱页 ${targetUrl}`
        : String(options.logMessage || '').trim();

      const normalizedMail = {
        ...mail,
        url: targetUrl,
        navigateOnReuse: true,
      };
      const logLevel = options.logLevel || 'info';
      const snapshotBefore = await getYahooMailTabSnapshot(normalizedMail);
      const hasReusableTab = snapshotBefore.alive && Number.isInteger(snapshotBefore.tabId);

      if (typeof reuseOrCreateTab === 'function') {
        if (logMessage) {
          await addLog(logMessage, logLevel);
        }

        if (hasReusableTab) {
          await addLog(`步骤 ${step}：已定位现有 Yahoo 收件箱标签页 tabId=${snapshotBefore.tabId}，将强制切回标准收件箱并刷新。`, 'info');
        } else {
          await addLog(`步骤 ${step}：检测到 Yahoo 收件箱标签页不存在或已失效（source=${normalizedMail.source || 'yahoo-mail'}，tabId=${snapshotBefore.tabId ?? 'null'}），正在重建标准收件箱标签页。`, 'warn');
        }

        await reuseOrCreateTab(normalizedMail.source, targetUrl, {
          inject: normalizedMail.inject,
          injectSource: normalizedMail.injectSource,
          reloadIfSameUrl: true,
        });
        await assertYahooMailTabAvailable(step, normalizedMail, hasReusableTab ? '收件箱刷新后' : '收件箱标签页重建后');
        if (waitMs > 0) {
          await sleepWithStop(waitMs);
        }
        if (mail && typeof mail === 'object' && mail.url !== targetUrl) {
          mail.url = targetUrl;
        }
        return true;
      }

      const mailTabId = snapshotBefore.alive && Number.isInteger(snapshotBefore.tabId)
        ? snapshotBefore.tabId
        : null;
      if (!Number.isInteger(mailTabId) || !chrome?.tabs?.update) {
        throw new Error(`步骤 ${step}：当前既没有 reuseOrCreateTab 可用于重建 Yahoo 收件箱，也没有可用的 Yahoo 标签页可供兜底导航。请停止当前流程后重试。`);
      }

      if (logMessage) {
        await addLog(`${logMessage}（当前使用 chrome.tabs.update 强制切到标准收件箱）`, logLevel);
      }
      await chrome.tabs.update(mailTabId, { url: targetUrl, active: true }).catch(() => {});
      if (waitMs > 0) {
        await sleepWithStop(waitMs);
      }
      if (mail && typeof mail === 'object' && mail.url !== targetUrl) {
        mail.url = targetUrl;
      }
      return true;
    }

    async function pollYahooVerificationCodeWithForegroundRefresh(step, state, mail, pollOverrides = {}) {
      mail = withResolvedMailProvider(mail, state);
      const stateKey = getVerificationCodeStateKey(step);
      const rejectedCodes = new Set();
      if (state[stateKey] && pollOverrides?.seedRejectedCodesFromState !== false) {
        rejectedCodes.add(state[stateKey]);
      }
      for (const code of (pollOverrides.excludeCodes || [])) {
        if (code) rejectedCodes.add(code);
      }

      const refreshIntervalMs = Math.max(1000, Number(pollOverrides.intervalMs) || 5000);
      const maxPageRefreshes = Math.max(1, Math.floor(Number(pollOverrides.maxAttempts) || 60));
      const refreshesBeforeResend = Math.max(1, Math.floor(Number(pollOverrides.refreshesBeforeResend) || 3));
      const payloadOverrides = { ...pollOverrides };
      delete payloadOverrides.excludeCodes;
      delete payloadOverrides.intervalMs;
      delete payloadOverrides.maxAttempts;
      delete payloadOverrides.refreshesBeforeResend;
      delete payloadOverrides.resendIntervalMs;
      delete payloadOverrides.lastResendAt;
      delete payloadOverrides.maxResendRequests;
      delete payloadOverrides.onResendRequestedAt;
      delete payloadOverrides.keepRefreshingUntilCode;
      delete payloadOverrides.filterAfterTimestamp;

      let totalPageRefreshes = 0;
      let resendCycle = 0;
      let lastError = null;
      let lastResendAt = Number(pollOverrides.lastResendAt) || 0;
      let lastObservedTopMessageFingerprint = String(pollOverrides.previousTopMessageFingerprint || state.lastYahooTopMessageFingerprint || '').trim();
      const previousAcceptedEmailTimestamp = Math.max(0, Number(pollOverrides.previousAcceptedEmailTimestamp || state.lastEmailTimestamp || 0) || 0);

      await addLog(`步骤 ${step}：已进入 Yahoo 前台刷新取码分支 interval=${refreshIntervalMs}ms refreshesBeforeResend=${refreshesBeforeResend} maxPageRefreshes=${maxPageRefreshes} provider=${mail?.provider || 'unknown'}`, 'warn');

      while (totalPageRefreshes < maxPageRefreshes) {
        throwIfStopped();
        resendCycle += 1;
        await addLog(`步骤 ${step}：Yahoo 第 ${resendCycle} 轮开始：先在认证页重新获取${getVerificationCodeLabel(step)}验证码，再跳转收件箱检查顶部邮件。当前总刷新=${totalPageRefreshes}/${maxPageRefreshes}`, 'warn');
        lastResendAt = await requestVerificationCodeResend(step, {
          ...pollOverrides,
          allowMissingSignupTab: true,
        });
        await addLog(`步骤 ${step}：认证页重新获取${getVerificationCodeLabel(step)}验证码已完成 requestedAt=${lastResendAt}`, 'warn');

        await ensureYahooInboxBeforePolling(step, mail, {
          logMessage: `步骤 ${step}：已跳转到 Yahoo 收件箱页面，开始检查最顶部验证码邮件。`,
          logLevel: 'warn',
          waitMs: 2500,
        });

        let refreshesThisCycle = 0;
        const maxCycleRefreshes = Math.min(refreshesBeforeResend, maxPageRefreshes - totalPageRefreshes);

        while (refreshesThisCycle < maxCycleRefreshes && totalPageRefreshes < maxPageRefreshes) {
          throwIfStopped();
          const payload = getVerificationPollPayload(step, state, {
            ...payloadOverrides,
            excludeCodes: [...rejectedCodes],
            intervalMs: refreshIntervalMs,
            maxAttempts: 1,
            keepRefreshingUntilCode: false,
            yahooTopRowOnly: true,
            filterAfterTimestamp: 0,
            requestedAt: lastResendAt,
            previousTopMessageFingerprint: lastObservedTopMessageFingerprint,
            previousAcceptedEmailTimestamp,
            yahooFreshnessSkewMs: Math.max(refreshIntervalMs * 2, 180000),
          });
          await addLog(`步骤 ${step}：准备检查 Yahoo 顶部邮件 cycle=${resendCycle} cycleRefresh=${refreshesThisCycle}/${maxCycleRefreshes} totalRefresh=${totalPageRefreshes}/${maxPageRefreshes} excludedCodes=${[...rejectedCodes].join(',') || '(none)'}`, 'info');

          const timedPoll = await applyMailPollingTimeBudget(
            step,
            payload,
            { ...pollOverrides, disableTimeBudgetCap: Boolean(pollOverrides.disableTimeBudgetCap) },
            `检查 Yahoo 收件箱顶部${getVerificationCodeLabel(step)}验证码邮件`
          );

          let result;
          try {
            result = await sendToMailContentScriptResilient(
              mail,
              {
                type: 'YAHOO_CHECK_TOP_MESSAGE',
                step,
                source: 'background',
                payload: {
                  ...timedPoll.payload,
                  intervalMs: refreshIntervalMs,
                  maxAttempts: 1,
                  keepRefreshingUntilCode: false,
                  yahooTopRowOnly: true,
                  filterAfterTimestamp: 0,
                },
              },
              {
                timeoutMs: timedPoll.timeoutMs,
                maxRecoveryAttempts: 2,
                responseTimeoutMs: timedPoll.responseTimeoutMs,
              }
            );
          } catch (err) {
            if (await reopenYahooMailTabIfNeeded(step, mail, err)) {
              await addLog(`步骤 ${step}：Yahoo 当前不在收件箱页，已强制切回标准收件箱，准备重新检查顶部邮件。`, 'warn');
              await sleepWithStop(2500);
              continue;
            }
            throw err;
          }

          if (result && result.error) {
            const resultError = new Error(result.error);
            if (await reopenYahooMailTabIfNeeded(step, mail, resultError)) {
              await addLog(`步骤 ${step}：Yahoo 顶部检查返回“需重开收件箱”，已强制切回标准收件箱，准备重新检查顶部邮件。`, 'warn');
              await sleepWithStop(2500);
              continue;
            }
            throw resultError;
          }

          if (result?.topMessageFingerprint) {
            lastObservedTopMessageFingerprint = String(result.topMessageFingerprint || '').trim() || lastObservedTopMessageFingerprint;
          }

          if (result?.code && !rejectedCodes.has(result.code)) {
            await addLog(`步骤 ${step}：Yahoo 顶部邮件命中${getVerificationCodeLabel(step)}验证码 ${result.code} emailTimestamp=${result.emailTimestamp || 0}`, 'warn');
            return {
              ...result,
              lastResendAt,
              remainingResendRequests: 0,
              totalPageRefreshes,
            };
          }

          await addLog(`步骤 ${step}：Yahoo 顶部邮件本次未命中，原因：${result?.reason || 'unknown'}`, 'warn');
          lastError = new Error(result?.reason || `步骤 ${step}：Yahoo 顶部邮件未读取到新的验证码。`);

          refreshesThisCycle += 1;
          totalPageRefreshes += 1;

          if (refreshesThisCycle < maxCycleRefreshes && totalPageRefreshes < maxPageRefreshes) {
            await addLog(`步骤 ${step}：保持 Yahoo 收件箱在前台，${Math.round(refreshIntervalMs / 1000)} 秒后执行第 ${totalPageRefreshes}/${maxPageRefreshes} 次页面刷新并再次检查顶部邮件。`, 'warn');
            await sleepWithStop(refreshIntervalMs);
            const refreshed = await ensureYahooInboxBeforePolling(step, mail, {
              logMessage: `步骤 ${step}：正在执行 Yahoo 收件箱前台刷新 cycle=${resendCycle} cycleRefresh=${refreshesThisCycle}/${maxCycleRefreshes} totalRefresh=${totalPageRefreshes}/${maxPageRefreshes}`,
              logLevel: 'warn',
              waitMs: 2500,
            });
            if (!refreshed) {
              await addLog(`步骤 ${step}：Yahoo 收件箱前台刷新未能通过标签页导航执行，继续在当前邮箱页直接检查顶部邮件。`, 'warn');
            } else {
              await addLog(`步骤 ${step}：Yahoo 收件箱前台刷新已触发 cycle=${resendCycle} cycleRefresh=${refreshesThisCycle}/${maxCycleRefreshes} totalRefresh=${totalPageRefreshes}/${maxPageRefreshes}`, 'warn');
            }
          }
        }

        if (refreshesThisCycle >= maxCycleRefreshes) {
          await addLog(`步骤 ${step}：连续 ${refreshesThisCycle} 次前台刷新仍未命中顶部验证码，返回认证页重新获取验证码。`, 'warn');
        }
      }

      throw lastError || new Error(`步骤 ${step}：Yahoo 前台刷新 ${maxPageRefreshes} 次后仍未获取到新的${getVerificationCodeLabel(step)}验证码。`);
    }

    async function pollFreshVerificationCodeWithResendInterval(step, state, mail, pollOverrides = {}) {
      mail = withResolvedMailProvider(mail, state);
      if (mail?.provider === 'yahoo') {
        throw new Error(`步骤 ${step}：Yahoo 旧版定时邮箱轮询路径已禁用，仅允许“先重发、再跳转收件箱、只检查顶部邮件、前台每 5 秒刷新”的专用逻辑。`);
      }

      const stateKey = getVerificationCodeStateKey(step);
      // 儲存已經被拒絕或排除的驗證碼集合
      const rejectedCodes = new Set();
      if (state[stateKey]) {
        rejectedCodes.add(state[stateKey]);
      }
      for (const code of (pollOverrides.excludeCodes || [])) {
        if (code) rejectedCodes.add(code);
      }

      const {
        maxRounds: _ignoredMaxRounds,
        maxResendRequests: _ignoredMaxResendRequests,
        resendIntervalMs: _ignoredResendIntervalMs,
        lastResendAt: _ignoredLastResendAt,
        onResendRequestedAt: _ignoredOnResendRequestedAt,
        ...payloadOverrides
      } = pollOverrides;
      const onResendRequestedAt = typeof pollOverrides.onResendRequestedAt === 'function'
        ? pollOverrides.onResendRequestedAt
        : null;
      let lastError = null;
      // 時間戳過濾條件，只處理此時間之後的郵件
      let filterAfterTimestamp = payloadOverrides.filterAfterTimestamp ?? getVerificationPollPayload(step, state).filterAfterTimestamp;
      // 最大允許的重發請求次數
      const maxResendRequests = resolveMaxResendRequests(pollOverrides);
      // 總輪詢輪次（重發次數 + 1）
      const totalRounds = maxResendRequests + 1;
      const maxRounds = totalRounds;
      // 重發間隔時間（毫秒）
      const resendIntervalMs = Math.max(0, Number(pollOverrides.resendIntervalMs) || 0);
      // 最後一次重發的時間戳
      let lastResendAt = Number(pollOverrides.lastResendAt) || 0;
      // 已經使用的重發次數
      let usedResendRequests = 0;
      for (let round = 1; round <= totalRounds; round++) {
        throwIfStopped();
        if (round > 1) {
          lastResendAt = await requestVerificationCodeResend(step, pollOverrides);
          usedResendRequests += 1;
          if (onResendRequestedAt) {
            const nextFilterAfterTimestamp = await onResendRequestedAt(lastResendAt);
            if (nextFilterAfterTimestamp !== undefined) {
              filterAfterTimestamp = nextFilterAfterTimestamp;
            }
          }
        }

        const maxCycleRefreshes = Math.max(10, Math.ceil(resendIntervalMs / 3000) * 2);
        let cycleRefreshCount = 0;
        while (cycleRefreshCount < maxCycleRefreshes) {
          cycleRefreshCount++;
          throwIfStopped();
          await ensureYahooInboxBeforePolling(step, mail, {
            logMessage: mail?.provider === 'yahoo'
              ? `步骤 ${step}：开始新一轮 Yahoo 轮询前，先强制回到标准收件箱页。`
              : '',
          });
          const payload = getVerificationPollPayload(step, state, {
            ...payloadOverrides,
            filterAfterTimestamp,
            excludeCodes: [...rejectedCodes],
          });

          if (lastResendAt > 0) {
            const remainingBeforeResendMs = Math.max(0, resendIntervalMs - (Date.now() - lastResendAt));
            const baseMaxAttempts = Math.max(1, Number(payload.maxAttempts) || 5);
            const intervalMs = Math.max(1, Number(payload.intervalMs) || 3000);
            payload.maxAttempts = Math.max(1, Math.min(baseMaxAttempts, Math.floor(remainingBeforeResendMs / intervalMs) + 1));
          }

          try {
            const timedPoll = await applyMailPollingTimeBudget(
              step,
              payload,
              pollOverrides,
              `轮询${getVerificationCodeLabel(step)}验证码邮箱`
            );
            const result = await sendToMailContentScriptResilient(
              mail,
              {
                type: 'POLL_EMAIL',
                step,
                source: 'background',
                payload: timedPoll.payload,
              },
              {
                timeoutMs: timedPoll.timeoutMs,
                maxRecoveryAttempts: 2,
                responseTimeoutMs: timedPoll.responseTimeoutMs,
              }
            );

            if (result && result.error) {
              throw new Error(result.error);
            }

            if (!result || !result.code) {
              throw new Error(`步骤 ${step}：邮箱轮询结束，但未获取到验证码。`);
            }

            if (rejectedCodes.has(result.code)) {
              throw new Error(`步骤 ${step}：再次收到了相同的${getVerificationCodeLabel(step)}验证码：${result.code}`);
            }

            return {
              ...result,
              lastResendAt,
              remainingResendRequests: Math.max(0, maxResendRequests - usedResendRequests),
            };
          } catch (err) {
            if (isStopError(err)) {
              throw err;
            }
            if (mail?.provider === '2925' && typeof isMail2925LimitReachedError === 'function' && isMail2925LimitReachedError(err)) {
              if (typeof handleMail2925LimitReachedError === 'function') {
                throw await handleMail2925LimitReachedError(step, err);
              }
              throw err;
            }
            if (await reopenYahooMailTabIfNeeded(step, mail, err)) {
              lastError = err;
              await addLog(`步骤 ${step}：Yahoo 标签页已按要求重开，继续轮询验证码。`, 'warn');
              continue;
            }
            lastError = err;
            await addLog(`步骤 ${step}：${err.message}`, 'warn');
          }

          const remainingBeforeResendMs = lastResendAt > 0
            ? Math.max(0, resendIntervalMs - (Date.now() - lastResendAt))
            : 0;
          if (remainingBeforeResendMs > 0) {
            await addLog(
              `步骤 ${step}：距离下次重新发送验证码还差 ${Math.ceil(remainingBeforeResendMs / 1000)} 秒，继续刷新邮箱（第 ${round}/${maxRounds} 轮）...`,
              'info'
            );
            continue;
          }

          if (round < maxRounds) {
            await addLog(`步骤 ${step}：已到重新获取验证码的轮次，准备进入第 ${round + 1}/${maxRounds} 轮...`, 'warn');
          }
          break;
        }

        if (cycleRefreshCount >= maxCycleRefreshes) {
          await addLog(`步骤 ${step}：当前轮次已达到最大刷新次数 (${maxCycleRefreshes})，退出循环。`, 'warn');
        }
      }

      throw lastError || new Error(`步骤 ${step}：无法获取新的${getVerificationCodeLabel(step)}验证码。`);
    }

    /**
     * 主要的輪詢新驗證碼邏輯（會根據不同提供商呼叫對應的分支）
     */
    async function pollFreshVerificationCode(step, state, mail, pollOverrides = {}) {
      mail = withResolvedMailProvider(mail, state);
      const {
        onResendRequestedAt,
        maxRounds: _ignoredMaxRounds,
        maxResendRequests: _ignoredMaxResendRequests,
        ...cleanPollOverrides
      } = pollOverrides;

      await addLog(`步骤 ${step}：进入 pollFreshVerificationCode provider=${mail?.provider || 'unknown'} intervalMs=${Number(pollOverrides.intervalMs) || 0} maxAttempts=${Number(pollOverrides.maxAttempts) || 0} resendIntervalMs=${Number(pollOverrides.resendIntervalMs) || 0} keepRefreshingUntilCode=${pollOverrides.keepRefreshingUntilCode === undefined ? 'undefined' : Boolean(pollOverrides.keepRefreshingUntilCode)}`, 'warn');

      if (mail.provider === HOTMAIL_PROVIDER) {
        const hotmailPollConfig = getHotmailVerificationPollConfig(step);
        const timedPoll = await applyMailPollingTimeBudget(step, {
          ...getVerificationPollPayload(step, state),
          ...hotmailPollConfig,
          ...cleanPollOverrides,
        }, cleanPollOverrides, `轮询${getVerificationCodeLabel(step)}验证码邮箱`);
        return pollHotmailVerificationCode(step, state, timedPoll.payload);
      }
      if (mail.provider === LUCKMAIL_PROVIDER) {
        const timedPoll = await applyMailPollingTimeBudget(step, {
          ...getVerificationPollPayload(step, state),
          ...cleanPollOverrides,
        }, cleanPollOverrides, `轮询${getVerificationCodeLabel(step)}验证码邮箱`);
        return pollLuckmailVerificationCode(step, state, timedPoll.payload);
      }
      if (mail.provider === CLOUDFLARE_TEMP_EMAIL_PROVIDER) {
        const timedPoll = await applyMailPollingTimeBudget(step, {
          ...getVerificationPollPayload(step, state),
          ...cleanPollOverrides,
        }, cleanPollOverrides, `轮询${getVerificationCodeLabel(step)}验证码邮箱`);
        return pollCloudflareTempEmailVerificationCode(step, state, timedPoll.payload);
      }

      if (mail.provider === 'yahoo') {
        const refreshesBeforeResend = Math.max(1, Number(pollOverrides.refreshesBeforeResend) || 5);
        const refreshIntervalSeconds = Math.max(1, Math.round((Number(pollOverrides.intervalMs) || 5000) / 1000));
        const maxRefreshAttempts = Math.max(1, Number(pollOverrides.maxAttempts) || 60);
        await addLog(`步骤 ${step}：本次将走 Yahoo 专用前台刷新取码逻辑：先重发，再跳转收件箱，只检查顶部邮件，前台每 ${refreshIntervalSeconds} 秒刷新一次，连续 ${refreshesBeforeResend} 次未命中就回认证页重新获取验证码，总刷新上限 ${maxRefreshAttempts} 次。`, 'warn');
        return pollYahooVerificationCodeWithForegroundRefresh(step, state, mail, pollOverrides);
      }

      if (Number(pollOverrides.resendIntervalMs) > 0) {
        return pollFreshVerificationCodeWithResendInterval(step, state, mail, pollOverrides);
      }

      // 取得目前步驟的驗證碼儲存鍵名
      const stateKey = getVerificationCodeStateKey(step);
      // 儲存已經被拒絕或排除的驗證碼集合
      const rejectedCodes = new Set();
      if (state[stateKey]) {
        rejectedCodes.add(state[stateKey]);
      }
      for (const code of (pollOverrides.excludeCodes || [])) {
        if (code) rejectedCodes.add(code);
      }

      // 紀錄最後一次發生的錯誤
      let lastError = null;
      // 時間戳過濾條件，只處理此時間之後的郵件
      let filterAfterTimestamp = cleanPollOverrides.filterAfterTimestamp ?? getVerificationPollPayload(step, state).filterAfterTimestamp;
      // 最大允許的重發請求次數
      const maxResendRequests = resolveMaxResendRequests(pollOverrides);
      // 總輪詢輪次（重發次數 + 1）
      const maxRounds = maxResendRequests + 1;
      // 已經使用的重發次數
      let usedResendRequests = 0;

      for (let round = 1; round <= maxRounds; round++) {
        throwIfStopped();
        if (round > 1) {
          const requestedAt = await requestVerificationCodeResend(step, pollOverrides);
          usedResendRequests += 1;
          if (typeof onResendRequestedAt === 'function') {
            const nextFilterAfterTimestamp = await onResendRequestedAt(requestedAt);
            if (nextFilterAfterTimestamp !== undefined) {
              filterAfterTimestamp = nextFilterAfterTimestamp;
            }
          }
        }

        await ensureYahooInboxBeforePolling(step, mail, {
          logMessage: mail?.provider === 'yahoo'
            ? `步骤 ${step}：当前轮询前先强制切回 Yahoo 标准收件箱。`
            : '',
        });

        const payload = getVerificationPollPayload(step, state, {
          ...cleanPollOverrides,
          filterAfterTimestamp,
          excludeCodes: [...rejectedCodes],
        });

        try {
          const timedPoll = await applyMailPollingTimeBudget(
            step,
            payload,
            pollOverrides,
            `轮询${getVerificationCodeLabel(step)}验证码邮箱`
          );
          const result = await sendToMailContentScriptResilient(
            mail,
            {
              type: 'POLL_EMAIL',
              step,
              source: 'background',
              payload: timedPoll.payload,
            },
            {
              timeoutMs: timedPoll.timeoutMs,
              maxRecoveryAttempts: 2,
              responseTimeoutMs: timedPoll.responseTimeoutMs,
            }
          );

          if (result && result.error) {
            throw new Error(result.error);
          }

          if (!result || !result.code) {
            throw new Error(`步骤 ${step}：邮箱轮询结束，但未获取到验证码。`);
          }

          if (rejectedCodes.has(result.code)) {
            throw new Error(`步骤 ${step}：再次收到了相同的${getVerificationCodeLabel(step)}验证码：${result.code}`);
          }

          return {
            ...result,
            remainingResendRequests: Math.max(0, maxResendRequests - usedResendRequests),
          };
        } catch (err) {
          if (isStopError(err)) {
            throw err;
          }
          if (mail?.provider === '2925' && typeof isMail2925LimitReachedError === 'function' && isMail2925LimitReachedError(err)) {
            if (typeof handleMail2925LimitReachedError === 'function') {
              throw await handleMail2925LimitReachedError(step, err);
            }
            throw err;
          }
          if (await reopenYahooMailTabIfNeeded(step, mail, err)) {
            lastError = err;
            await addLog(`步骤 ${step}：Yahoo 标签页已按要求重开，继续当前轮验证码轮询。`, 'warn');
            continue;
          }
          lastError = err;
          await addLog(`步骤 ${step}：${err.message}`, 'warn');
          if (round < maxRounds) {
            await addLog(`步骤 ${step}：将重新获取验证码后重试（${round + 1}/${maxRounds}）...`, 'warn');
          }
        }
      }

      throw lastError || new Error(`步骤 ${step}：无法获取新的${getVerificationCodeLabel(step)}验证码。`);
    }

    /**
     * 在認證頁面填寫並提交驗證碼
     */
    async function submitVerificationCode(step, code, options = {}) {
      const signupTabId = await getTabId('signup-page');
      if (!signupTabId) {
        throw new Error('认证页面标签页已关闭，无法填写验证码。');
      }

      await chrome.tabs.update(signupTabId, { active: true });
      const responseTimeoutMs = await getResponseTimeoutMsForStep(
        step,
        options,
        step === 7 ? 45000 : 30000,
        `填写${getVerificationCodeLabel(step)}验证码`
      );

      let result;
      try {
        result = await sendToContentScript('signup-page', {
          type: 'FILL_CODE',
          step,
          source: 'background',
          payload: { code },
        }, {
          responseTimeoutMs,
        });
      } catch (err) {
        const message = String(err?.message || err || '');
        if (/A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received/i.test(message)) {
          await addLog(`步骤 ${step}：填写${getVerificationCodeLabel(step)}验证码时页面因 405/重试恢复发生跳转，消息通道提前关闭；将等待认证页重新就绪后重新判断提交结果。`, 'warn');
          await recoverSignupPageAfterResendIfNeeded(step, {
            ...options,
            responseTimeoutMs,
          });
          const signupTabIdAfterRecover = await getTabId('signup-page');
          if (!signupTabIdAfterRecover) {
            throw new Error('认证页面标签页在验证码提交后已关闭，无法确认结果。');
          }

          await chrome.tabs.update(signupTabIdAfterRecover, { active: true }).catch(() => {});

          let shouldRefillCode = false;
          if (step === 4) {
            const signupState = await sendToContentScriptResilient('signup-page', {
              type: 'GET_SIGNUP_VERIFICATION_STATE',
              step,
              source: 'background',
              payload: {},
            }, {
              timeoutMs: Math.min(Math.max(8000, responseTimeoutMs), 20000),
              retryDelayMs: 500,
              responseTimeoutMs: Math.min(Math.max(5000, responseTimeoutMs), 15000),
              logMessage: `步骤 ${step}：认证页正在从 405 恢复，等待重新进入注册验证码页...`,
            }).catch(() => null);
            shouldRefillCode = signupState?.state === 'verification' && Boolean(signupState?.hasVerificationTarget);
            await addLog(`步骤 ${step}：405 恢复后注册验证码页状态 state=${signupState?.state || 'unknown'} hasVerificationTarget=${Boolean(signupState?.hasVerificationTarget)} shouldRefillCode=${shouldRefillCode}`, 'warn');
          } else if (step === 8) {
            const loginState = await sendToContentScriptResilient('signup-page', {
              type: 'GET_LOGIN_AUTH_STATE',
              step,
              source: 'background',
              payload: {},
            }, {
              timeoutMs: Math.min(Math.max(8000, responseTimeoutMs), 20000),
              retryDelayMs: 500,
              responseTimeoutMs: Math.min(Math.max(5000, responseTimeoutMs), 15000),
              logMessage: `步骤 ${step}：认证页正在从 405 恢复，等待重新进入验证码页...`,
            }).catch(() => null);
            shouldRefillCode = loginState?.state === 'verification_page' && Boolean(loginState?.hasVerificationTarget);
            await addLog(`步骤 ${step}：405 恢复后登录验证码页状态 state=${loginState?.state || 'unknown'} hasVerificationTarget=${Boolean(loginState?.hasVerificationTarget)} shouldRefillCode=${shouldRefillCode}`, 'warn');
          }

          if (shouldRefillCode) {
            await addLog(`步骤 ${step}：认证页已回到验证码输入页，正在重新填写并提交当前验证码 ${code}。`, 'warn');
            const refillResult = await sendToContentScriptResilient('signup-page', {
              type: 'FILL_CODE',
              step,
              source: 'background',
              payload: { code },
            }, {
              timeoutMs: Math.min(Math.max(12000, responseTimeoutMs), step === 8 ? 50000 : 35000),
              retryDelayMs: 500,
              responseTimeoutMs: Math.min(Math.max(8000, responseTimeoutMs), step === 8 ? 45000 : 30000),
              logMessage: `步骤 ${step}：认证页恢复后正在重新填写验证码...`,
            });
            if (refillResult && refillResult.error) {
              throw new Error(refillResult.error);
            }
            return refillResult || {};
          }

          const submitOutcome = await sendToContentScriptResilient('signup-page', {
            type: 'WAIT_FOR_VERIFICATION_SUBMIT_OUTCOME',
            step,
            source: 'background',
            payload: {
              timeoutMs: Math.min(Math.max(12000, responseTimeoutMs), step === 8 ? 45000 : 30000),
            },
          }, {
            timeoutMs: Math.min(Math.max(12000, responseTimeoutMs), step === 8 ? 50000 : 35000),
            retryDelayMs: 500,
            responseTimeoutMs: Math.min(Math.max(8000, responseTimeoutMs), step === 8 ? 45000 : 30000),
            logMessage: `步骤 ${step}：验证码提交后认证页正在恢复，等待最终提交结果...`,
          });

          if (submitOutcome && submitOutcome.error) {
            throw new Error(submitOutcome.error);
          }

          return submitOutcome || {};
        } else {
          throw err;
        }
      }

      if (result && result.error) {
        throw new Error(result.error);
      }

      return result || {};
    }

    /**
     * 當驗證碼被拒絕時，將 Yahoo 重新導向收件匣以便再次重試
     */
    async function reopenYahooInboxForRetry(step, mail) {
      mail = withResolvedMailProvider(mail);
      if (mail?.provider !== 'yahoo') {
        return false;
      }

      const targetUrl = getYahooInboxUrl(mail);
      await addLog(`步骤 ${step}：验证码被拒绝后，先回到 Yahoo 标准收件箱页并刷新，再重新读取新验证码。`, 'warn');

      if (typeof reuseOrCreateTab === 'function') {
        await reuseOrCreateTab(mail.source, targetUrl, {
          inject: mail.inject,
          injectSource: mail.injectSource,
        });
        await sleepWithStop(2500);
        return true;
      }

      return ensureYahooInboxBeforePolling(step, mail, {
        logMessage: `步骤 ${step}：验证码被拒绝后，正在回到 Yahoo 标准收件箱页 ${targetUrl}`,
        logLevel: 'warn',
        waitMs: 2500,
      });
    }

    /**
     * 核心流程：整合輪詢、提交、重發及錯誤重試的完整驗證碼處理步驟
     */
    async function resolveVerificationStep(step, state, mail, options = {}) {
      mail = withResolvedMailProvider(mail, state);
      const stateKey = getVerificationCodeStateKey(step);
      // 已拒絕的驗證碼集合
      const rejectedCodes = new Set();
      // 如果是 Hotmail，取得專屬的輪詢設定
      const hotmailPollConfig = mail.provider === HOTMAIL_PROVIDER
        ? getHotmailVerificationPollConfig(step)
        : null;
      // 提交驗證碼前的鉤子函數
      const beforeSubmit = typeof options.beforeSubmit === 'function'
        ? options.beforeSubmit
        : null;
      // 是否忽略上一次已儲存的驗證碼
      const ignorePersistedLastCode = Boolean(hotmailPollConfig?.ignorePersistedLastCode);
      if (state[stateKey] && !ignorePersistedLastCode && mail?.provider !== 'yahoo') {
        rejectedCodes.add(state[stateKey]);
      }

      // 下一輪輪詢的時間戳過濾點
      let nextFilterAfterTimestamp = options.filterAfterTimestamp ?? null;
      // 是否優先請求一封新的驗證碼
      const requestFreshCodeFirst = options.requestFreshCodeFirst !== undefined
        ? Boolean(options.requestFreshCodeFirst)
        : (hotmailPollConfig?.requestFreshCodeFirst ?? false);

      await addLog(`步骤 ${step}：resolveVerificationStep 启动 provider=${mail?.provider || 'unknown'} requestFreshCodeFirst=${requestFreshCodeFirst} filterAfterTimestamp=${nextFilterAfterTimestamp ?? 'null'} intervalMs=${Number(options.intervalMs) || 0} maxAttempts=${Number(options.maxAttempts) || 0} resendIntervalMs=${Number(options.resendIntervalMs) || 0}`, 'warn');
      let remainingAutomaticResendCount = options.maxResendRequests !== undefined
        ? normalizeVerificationResendCount(
          options.maxResendRequests,
          getLegacyVerificationResendCountDefault(step, { requestFreshCodeFirst })
        )
        : getConfiguredVerificationResendCount(step, state, { requestFreshCodeFirst });
      // 提交驗證碼的最大嘗試次數
      const maxSubmitAttempts = 15;
      // 重發間隔時間（毫秒）
      const resendIntervalMs = Math.max(0, Number(options.resendIntervalMs) || 0);
      // 最後一次重發的時間戳
      let lastResendAt = Number(options.lastResendAt) || 0;

      const updateFilterAfterTimestampForVerificationStep = async (requestedAt) => {
        if (requestedAt && typeof requestedAt === 'number' && requestedAt > 0) {
          nextFilterAfterTimestamp = requestedAt;
          await addLog(`步骤 ${step}：更新时间过滤戳为 ${requestedAt}（${new Date(requestedAt).toISOString()}）`, 'info');
        }
        return nextFilterAfterTimestamp;
      };

      await clear2925MailboxBeforePolling(step, mail, options);

      if (requestFreshCodeFirst && mail?.provider === 'yahoo') {
        await addLog(`步骤 ${step}：Yahoo 专用取码流程禁止在进入主循环前额外预发一次验证码；将直接进入“每轮先重发、再切邮箱顶部检查”的专用分支。`, 'warn');
      }

      if (requestFreshCodeFirst && mail?.provider !== 'yahoo') {
        if (remainingAutomaticResendCount <= 0) {
          await addLog(`步骤 ${step}：当前自动重新发送验证码次数为 0，将直接使用当前时间窗口轮询邮箱。`, 'info');
        } else {
          try {
            lastResendAt = await requestVerificationCodeResend(step, options);
            remainingAutomaticResendCount -= 1;
            await updateFilterAfterTimestampForVerificationStep(lastResendAt);
            await addLog(`步骤 ${step}：已先请求一封新的${getVerificationCodeLabel(step)}验证码，再开始轮询邮箱。`, 'warn');
          } catch (err) {
            if (isStopError(err)) {
              throw err;
            }
            await addLog(`步骤 ${step}：首次重新获取验证码失败：${err.message}，将继续使用当前时间窗口轮询。`, 'warn');
          }
        }
      }

      if (mail.provider === HOTMAIL_PROVIDER) {
          const initialDelayMs = Number(options.initialDelayMs ?? hotmailPollConfig.initialDelayMs) || 0;
          if (initialDelayMs > 0) {
            const remainingMs = await getRemainingTimeBudgetMs(
              step,
              options,
              `等待${getVerificationCodeLabel(step)}验证码邮件到达`
            );
            const delayMs = remainingMs === null
              ? initialDelayMs
              : Math.min(initialDelayMs, Math.max(0, remainingMs));
            await addLog(`步骤 ${step}：等待 ${Math.round(initialDelayMs / 1000)} 秒，让 Hotmail 验證碼郵件先到達...`, 'info');
            await sleepWithStop(delayMs);
          }
        }

        for (let attempt = 1; attempt <= maxSubmitAttempts; attempt++) {
          const pollOptions = {
            excludeCodes: [...rejectedCodes],
            disableTimeBudgetCap: Boolean(options.disableTimeBudgetCap),
            getRemainingTimeMs: options.getRemainingTimeMs,
            maxResendRequests: remainingAutomaticResendCount,
            resendIntervalMs,
            lastResendAt,
            onResendRequestedAt: updateFilterAfterTimestampForVerificationStep,
            seedRejectedCodesFromState: !Boolean(mail?.provider === 'yahoo'),
          };
          if (Number(options.intervalMs) > 0) {
            pollOptions.intervalMs = Number(options.intervalMs);
          }
          if (Number(options.maxAttempts) > 0) {
            pollOptions.maxAttempts = Number(options.maxAttempts);
          }
          if (options.keepRefreshingUntilCode !== undefined) {
            pollOptions.keepRefreshingUntilCode = Boolean(options.keepRefreshingUntilCode);
          }
          if (nextFilterAfterTimestamp !== null && nextFilterAfterTimestamp !== undefined) {
            pollOptions.filterAfterTimestamp = nextFilterAfterTimestamp;
          }
          await addLog(`步骤 ${step}：第 ${attempt}/${maxSubmitAttempts} 次取码前参数 provider=${mail?.provider || 'unknown'} intervalMs=${Number(pollOptions.intervalMs) || 0} maxAttempts=${Number(pollOptions.maxAttempts) || 0} resendIntervalMs=${Number(pollOptions.resendIntervalMs) || 0} filterAfterTimestamp=${pollOptions.filterAfterTimestamp ?? 'null'} keepRefreshingUntilCode=${pollOptions.keepRefreshingUntilCode === undefined ? 'undefined' : Boolean(pollOptions.keepRefreshingUntilCode)}`, 'warn');
          const result = await pollFreshVerificationCode(step, state, mail, pollOptions);
          lastResendAt = Number(result?.lastResendAt) || lastResendAt;
          remainingAutomaticResendCount = normalizeVerificationResendCount(
            result?.remainingResendRequests,
            remainingAutomaticResendCount
          );

          throwIfStopped();
          await addLog(`步骤 ${step}：已获取${getVerificationCodeLabel(step)}验证码：${result.code}`);
          if (beforeSubmit) {
            await beforeSubmit(result, {
              attempt,
              rejectedCodes: new Set(rejectedCodes),
              filterAfterTimestamp: nextFilterAfterTimestamp ?? undefined,
              lastResendAt,
            });
          }
          throwIfStopped();
          const submitResult = await submitVerificationCode(step, result.code, options);

          if (submitResult.invalidCode) {
            rejectedCodes.add(result.code);
            await addLog(`步骤 ${step}：验证码被页面拒绝：${submitResult.errorText || result.code}`, 'warn');

            if (attempt >= maxSubmitAttempts) {
              throw new Error(`步骤 ${step}：验证码连续失败，已達到 ${maxSubmitAttempts} 次重試上限。`);
            }

            if (mail?.provider === 'yahoo') {
              await addLog(`步骤 ${step}：Yahoo 验证码被页面拒绝：${submitResult.errorText || result.code}，将重新回到收件箱刷新并重新获取验证码。`, 'warn');
              continue;
            }

            lastResendAt = await requestVerificationCodeResend(step, options);
            remainingAutomaticResendCount -= 1;
            await updateFilterAfterTimestampForVerificationStep(lastResendAt);
            await addLog(`步骤 ${step}：提交失敗後已請求新驗證碼（${attempt + 1}/${maxSubmitAttempts}）...`, 'warn');
            continue;
          }

          if (submitResult.addPhonePage) {
            const urlPart = submitResult.url ? ` URL: ${submitResult.url}` : '';
            throw new Error(`步骤 ${step}：验证码提交后页面进入手机号页面，当前流程无法继续自动授权。${urlPart}`.trim());
          }

          await setState({
            lastEmailTimestamp: result.emailTimestamp,
            [stateKey]: result.code,
            ...(mail?.provider === 'yahoo'
              ? { lastYahooTopMessageFingerprint: result.topMessageFingerprint || null }
              : {}),
          });

          await completeStepFromBackground(step, {
            emailTimestamp: result.emailTimestamp,
            code: result.code,
          });
          triggerPostSuccessMailboxCleanup(step, mail);
          return;
        }
      }

      return {
        confirmCustomVerificationStepBypass,
        getVerificationCodeLabel,
        getVerificationCodeStateKey,
        getVerificationPollPayload,
        pollFreshVerificationCode,
        pollFreshVerificationCodeWithResendInterval,
        requestVerificationCodeResend,
        resolveVerificationStep,
        submitVerificationCode,
      };
    }

    return {
      createVerificationFlowHelpers,
    };
  });
