(function attachBackgroundVerificationFlow(root, factory) {
  root.MultiPageBackgroundVerificationFlow = factory();
})(typeof self !== 'undefined' ? self : globalThis, function createBackgroundVerificationFlowModule() {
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

    function getVerificationCodeStateKey(step) {
      return step === 4 ? 'lastSignupCode' : 'lastLoginCode';
    }

    function getVerificationCodeLabel(step) {
      return step === 4 ? '注册' : '登录';
    }

    function getVerificationResendStateKey() {
      return 'verificationResendCount';
    }

    function normalizeVerificationResendCount(value, fallback = 0) {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        return Math.max(0, Math.floor(Number(fallback) || 0));
      }

      return Math.min(20, Math.max(0, Math.floor(numeric)));
    }

    function getLegacyVerificationResendCountDefault(step, options = {}) {
      const requestFreshCodeFirst = Boolean(options.requestFreshCodeFirst);
      const legacyMaxRounds = Math.max(1, Math.floor(Number(VERIFICATION_POLL_MAX_ROUNDS) || 1));
      if (step === 4 && requestFreshCodeFirst) {
        return legacyMaxRounds;
      }
      return Math.max(0, legacyMaxRounds - 1);
    }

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

    function getVerificationPollPayload(step, state, overrides = {}) {
      const is2925Provider = state?.mailProvider === '2925';
      const isYahooProvider = state?.mailProvider === 'yahoo';
      const defaultStandardMaxAttempts = isYahooProvider ? 240 : 5;
      const mail2925MatchTargetEmail = is2925Provider
        && String(state?.mail2925Mode || '').trim().toLowerCase() === 'receive';
      if (step === 4) {
        return {
          filterAfterTimestamp: is2925Provider ? 0 : getHotmailVerificationRequestTimestamp(4, state),
          senderFilters: ['openai', 'noreply', 'verify', 'auth', 'duckduckgo', 'forward'],
          subjectFilters: ['verify', 'verification', 'code', '验证码', 'confirm'],
          targetEmail: state.email,
          mail2925MatchTargetEmail,
          maxAttempts: is2925Provider ? MAIL_2925_VERIFICATION_MAX_ATTEMPTS : defaultStandardMaxAttempts,
          intervalMs: is2925Provider ? MAIL_2925_VERIFICATION_INTERVAL_MS : 3000,
          keepRefreshingUntilCode: isYahooProvider,
          ...overrides,
        };
      }

      return {
        filterAfterTimestamp: is2925Provider ? 0 : getHotmailVerificationRequestTimestamp(8, state),
        senderFilters: ['openai', 'noreply', 'verify', 'auth', 'chatgpt', 'duckduckgo', 'forward'],
        subjectFilters: ['verify', 'verification', 'code', '验证码', 'confirm', 'login'],
        targetEmail: String(state?.step8VerificationTargetEmail || '').trim() || state.email,
        mail2925MatchTargetEmail,
        maxAttempts: is2925Provider ? MAIL_2925_VERIFICATION_MAX_ATTEMPTS : defaultStandardMaxAttempts,
        intervalMs: is2925Provider ? MAIL_2925_VERIFICATION_INTERVAL_MS : 3000,
        keepRefreshingUntilCode: isYahooProvider,
        ...overrides,
      };
    }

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

    async function getResponseTimeoutMsForStep(step, options = {}, fallbackMs = 30000, actionLabel = '') {
      const remainingMs = await getRemainingTimeBudgetMs(step, options, actionLabel);
      if (remainingMs === null) {
        return Math.max(1000, Number(fallbackMs) || 1000);
      }

      return Math.max(1000, Math.min(Math.max(1000, Number(fallbackMs) || 1000), remainingMs));
    }

    async function applyMailPollingTimeBudget(step, payload, options = {}, actionLabel = '') {
      const nextPayload = { ...payload };
      const intervalMs = Math.max(1, Number(nextPayload.intervalMs) || 3000);
      const baseMaxAttempts = Math.max(1, Number(nextPayload.maxAttempts) || 1);
      const disableTimeBudgetCap = Boolean(options.disableTimeBudgetCap);
      const remainingMs = await getRemainingTimeBudgetMs(step, options, actionLabel);

      if (!disableTimeBudgetCap && remainingMs !== null) {
        nextPayload.maxAttempts = Math.max(
          1,
          Math.min(baseMaxAttempts, Math.floor(Math.max(0, remainingMs - 1000) / intervalMs) + 1)
        );
      }

      const defaultResponseTimeoutMs = Math.max(45000, nextPayload.maxAttempts * intervalMs + 25000);
      const responseTimeoutMs = disableTimeBudgetCap || remainingMs === null
        ? defaultResponseTimeoutMs
        : Math.max(1000, Math.min(defaultResponseTimeoutMs, remainingMs));

      return {
        payload: nextPayload,
        responseTimeoutMs,
        timeoutMs: responseTimeoutMs,
      };
    }

    async function requestVerificationCodeResend(step, options = {}) {
      throwIfStopped();
      const signupTabId = await getTabId('signup-page');
      if (!signupTabId) {
        throw new Error('认证页面标签页已关闭，无法重新请求验证码。');
      }

      throwIfStopped();
      await chrome.tabs.update(signupTabId, { active: true });
      throwIfStopped();

      const result = await sendToContentScript('signup-page', {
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

      if (result && result.error) {
        throw new Error(result.error);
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

    function shouldPreclear2925Mailbox(step, mail, options = {}) {
      if (mail?.provider !== '2925' || (step !== 4 && step !== 8)) {
        return false;
      }

      return !(Number(options.filterAfterTimestamp) > 0);
    }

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

    function triggerPostSuccessMailboxCleanup(step, mail) {
      if (mail?.provider !== '2925') {
        return;
      }

      Promise.resolve().then(async () => {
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
        } catch (_) {
          // Best-effort cleanup only.
        }
      });
    }

    function parseYahooReopenRequirement(error) {
      const message = String(error?.message || error || '');
      const match = message.match(/YAHOO_(?:INBOX|SETTINGS)_REOPEN_REQUIRED::(https?:\/\/\S+)/i);
      return match ? match[1] : '';
    }

    async function reopenYahooMailTabIfNeeded(mail, error) {
      const reopenUrl = parseYahooReopenRequirement(error);
      if (!reopenUrl || mail?.provider !== 'yahoo' || typeof reuseOrCreateTab !== 'function') {
        return false;
      }

      await addLog(`Yahoo：检测到页面需要重开，准备关闭旧标签并重新打开 ${reopenUrl}`, 'warn');

      try {
        if (typeof isTabAlive === 'function' && await isTabAlive(mail.source)) {
          const existingTabId = await getTabId(mail.source);
          if (Number.isInteger(existingTabId)) {
            await chrome.tabs.remove(existingTabId).catch(() => {});
            await new Promise((resolve) => setTimeout(resolve, 400));
          }
        }
      } catch {}

      await reuseOrCreateTab(mail.source, reopenUrl, {
        inject: mail.inject,
        injectSource: mail.injectSource,
      });
      await new Promise((resolve) => setTimeout(resolve, 1800));
      return true;
    }

    async function ensureYahooInboxBeforePolling(step, mail, options = {}) {
      if (mail?.provider !== 'yahoo' || typeof reuseOrCreateTab !== 'function') {
        return false;
      }

      const targetUrl = String(mail?.url || 'https://mail.yahoo.com/n/inbox/all?listFilter=ALL_INBOX').trim()
        || 'https://mail.yahoo.com/n/inbox/all?listFilter=ALL_INBOX';
      const waitMs = Math.max(0, Number(options.waitMs) || 1800);
      const logMessage = options.logMessage === undefined
        ? `步骤 ${step}：轮询 Yahoo 前先强制回到标准收件箱页 ${targetUrl}`
        : String(options.logMessage || '').trim();

      if (logMessage) {
        await addLog(logMessage, options.logLevel || 'info');
      }

      await reuseOrCreateTab(mail.source, targetUrl, {
        inject: mail.inject,
        injectSource: mail.injectSource,
      });
      if (waitMs > 0) {
        await sleepWithStop(waitMs);
      }
      return true;
    }

    async function pollFreshVerificationCodeWithResendInterval(step, state, mail, pollOverrides = {}) {
      const stateKey = getVerificationCodeStateKey(step);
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
      let filterAfterTimestamp = payloadOverrides.filterAfterTimestamp ?? getVerificationPollPayload(step, state).filterAfterTimestamp;
      const maxResendRequests = resolveMaxResendRequests(pollOverrides);
      const totalRounds = maxResendRequests + 1;
      const maxRounds = totalRounds;
      const resendIntervalMs = Math.max(0, Number(pollOverrides.resendIntervalMs) || 0);
      let lastResendAt = Number(pollOverrides.lastResendAt) || 0;
      let usedResendRequests = 0;
      const skipAuthPageResendForYahoo = mail?.provider === 'yahoo';

      for (let round = 1; round <= totalRounds; round++) {
        throwIfStopped();
        if (round > 1) {
          if (skipAuthPageResendForYahoo) {
            await ensureYahooInboxBeforePolling(step, mail, {
              waitMs: 2500,
              logLevel: 'warn',
              logMessage: `步骤 ${step}：Yahoo 模式不再在认证页点击“重新发送验证码”，改为先回标准收件箱继续刷新（第 ${round}/${maxRounds} 轮）...`,
            });
          } else {
            lastResendAt = await requestVerificationCodeResend(step, pollOverrides);
            usedResendRequests += 1;
            if (onResendRequestedAt) {
              const nextFilterAfterTimestamp = await onResendRequestedAt(lastResendAt);
              if (nextFilterAfterTimestamp !== undefined) {
                filterAfterTimestamp = nextFilterAfterTimestamp;
              }
            }
          }
        }

        while (true) {
          throwIfStopped();
          await ensureYahooInboxBeforePolling(step, mail, {
            logMessage: skipAuthPageResendForYahoo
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
            await addLog(`步骤 ${step}：旧版邮箱轮询分支准备检查邮件 round=${round}/${maxRounds} filterAfterTimestamp=${filterAfterTimestamp} resendIntervalMs=${resendIntervalMs}`, 'info');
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
            if (await reopenYahooMailTabIfNeeded(mail, err)) {
              lastError = err;
              await addLog(`步骤 ${step}：Yahoo 标签页已按要求重开，继续轮询验证码。`, 'warn');
              continue;
            }
            lastError = err;
            await addLog(`步骤 ${step}：Yahoo 顶部邮件检查异常：${err.message}`, 'warn');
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
            if (skipAuthPageResendForYahoo) {
              await addLog(`步骤 ${step}：本轮未读到验证码，下一轮将继续回 Yahoo 标准收件箱刷新，不在认证页点击重新发送（${round + 1}/${maxRounds}）...`, 'warn');
            } else {
              await addLog(`步骤 ${step}：已到 25 秒重发间隔，准备重新发送验证码（第 ${round + 1}/${maxRounds} 轮）...`, 'warn');
            }
          }
          break;
        }
      }

      throw lastError || new Error(`步骤 ${step}：无法获取新的${getVerificationCodeLabel(step)}验证码。`);
    }

    async function pollYahooVerificationCodeByForegroundRefresh(step, state, mail, pollOverrides = {}) {
      const {
        onResendRequestedAt,
        maxRounds: _ignoredMaxRounds,
        maxResendRequests: _ignoredMaxResendRequests,
        ...payloadOverrides
      } = pollOverrides;
      const stateKey = getVerificationCodeStateKey(step);
      const rejectedCodes = new Set();
      if (state[stateKey]) {
        rejectedCodes.add(state[stateKey]);
      }
      for (const code of (payloadOverrides.excludeCodes || [])) {
        if (code) rejectedCodes.add(code);
      }

      const refreshIntervalMs = Math.max(1000, Number(pollOverrides.yahooForegroundRefreshIntervalMs) || 5000);
      const refreshesPerResend = Math.max(1, Number(pollOverrides.yahooForegroundRefreshesPerResend) || 3);
      const maxPageRefreshes = Math.max(refreshesPerResend, Number(pollOverrides.yahooForegroundMaxPageRefreshes) || 60);
      let totalPageRefreshes = 0;
      let lastError = null;
      let lastResendAt = 0;
      let resendCycle = 0;

      await addLog(
        `步骤 ${step}：已进入 Yahoo 前台刷新取码分支 interval=${refreshIntervalMs}ms refreshesPerResend=${refreshesPerResend} maxPageRefreshes=${maxPageRefreshes} 当前邮箱=${mail?.label || mail?.provider || 'unknown'}`,
        'warn'
      );

      while (totalPageRefreshes <= maxPageRefreshes) {
        throwIfStopped();
        resendCycle += 1;
        await addLog(`步骤 ${step}：Yahoo 前台刷新第 ${resendCycle} 轮开始，先在认证页重新获取${getVerificationCodeLabel(step)}验证码，再切到 Yahoo 收件箱检查顶部邮件。当前总刷新=${totalPageRefreshes}/${maxPageRefreshes}`, 'warn');
        lastResendAt = await requestVerificationCodeResend(step, pollOverrides);
        await addLog(`步骤 ${step}：认证页重新获取${getVerificationCodeLabel(step)}验证码已点击完成 requestedAt=${lastResendAt}。`, 'warn');

        let filterAfterTimestamp = lastResendAt;
        if (typeof onResendRequestedAt === 'function') {
          const nextFilterAfterTimestamp = await onResendRequestedAt(lastResendAt);
          if (nextFilterAfterTimestamp !== undefined && nextFilterAfterTimestamp !== null) {
            filterAfterTimestamp = nextFilterAfterTimestamp;
          }
        }

        await addLog(`步骤 ${step}：本轮 Yahoo 顶部邮件匹配时间窗 filterAfterTimestamp=${filterAfterTimestamp} excludedCodes=${[...rejectedCodes].filter(Boolean).join(',') || '(none)'}`, 'info');

        await ensureYahooInboxBeforePolling(step, mail, {
          waitMs: 2500,
          logLevel: 'warn',
          logMessage: `步骤 ${step}：已重新获取验证码，切到 Yahoo 标准收件箱后开始检查最顶部邮件。`,
        });
        await addLog(`步骤 ${step}：已确认/切换到 Yahoo 收件箱页 ${mail?.url || ''}，准备检查顶部邮件。`, 'warn');

        let refreshesThisCycle = 0;

        while (true) {
          throwIfStopped();
          const payload = getVerificationPollPayload(step, state, {
            ...payloadOverrides,
            filterAfterTimestamp,
            excludeCodes: [...rejectedCodes],
            maxAttempts: 1,
            keepRefreshingUntilCode: false,
          });

          try {
            const timedPoll = await applyMailPollingTimeBudget(
              step,
              payload,
              pollOverrides,
              `检查 Yahoo 收件箱顶部${getVerificationCodeLabel(step)}验证码邮件`
            );
            const result = await sendToMailContentScriptResilient(
              mail,
              {
                type: 'YAHOO_CHECK_TOP_MESSAGE',
                step,
                source: 'background',
                payload: timedPoll.payload,
              },
              {
                timeoutMs: Math.min(timedPoll.timeoutMs, 30000),
                maxRecoveryAttempts: 2,
                responseTimeoutMs: Math.min(timedPoll.responseTimeoutMs, 30000),
              }
            );

            if (result && result.error) {
              throw new Error(result.error);
            }

            if (result && result.code) {
              await addLog(`步骤 ${step}：Yahoo 顶部邮件检查成功，命中${getVerificationCodeLabel(step)}验证码 ${result.code}，emailTimestamp=${result.emailTimestamp || 0}`, 'warn');
              return {
                ...result,
                lastResendAt,
                remainingResendRequests: 0,
                totalPageRefreshes,
              };
            }

            await addLog(`步骤 ${step}：Yahoo 顶部邮件本次未命中，原因：${result?.reason || 'unknown'}。`, 'warn');
            lastError = new Error(`步骤 ${step}：${result?.reason || 'Yahoo 收件箱顶部邮件未命中验证码。'}`);
          } catch (err) {
            if (isStopError(err)) {
              throw err;
            }
            if (await reopenYahooMailTabIfNeeded(mail, err)) {
              lastError = err;
              await addLog(`步骤 ${step}：Yahoo 收件箱标签页已重开，继续检查顶部邮件。`, 'warn');
              continue;
            }
            lastError = err;
            await addLog(`步骤 ${step}：${err.message}`, 'warn');
          }

          if (totalPageRefreshes >= maxPageRefreshes) {
            await addLog(`步骤 ${step}：Yahoo 总刷新次数已达到上限 ${totalPageRefreshes}/${maxPageRefreshes}，停止继续前台刷新。`, 'warn');
            break;
          }

          if (refreshesThisCycle >= refreshesPerResend) {
            await addLog(`步骤 ${step}：连续 ${refreshesPerResend} 次前台刷新仍未命中顶部验证码，返回认证页重新获取验证码。`, 'warn');
            break;
          }

          refreshesThisCycle += 1;
          totalPageRefreshes += 1;
          await addLog(`步骤 ${step}：保持 Yahoo 收件箱在前台，${Math.round(refreshIntervalMs / 1000)} 秒后执行第 ${totalPageRefreshes}/${maxPageRefreshes} 次页面刷新并再次检查顶部邮件。`, 'warn');
          await sleepWithStop(refreshIntervalMs);
          await reuseOrCreateTab(mail.source, mail.url, {
            inject: mail.inject,
            injectSource: mail.injectSource,
            reloadIfSameUrl: true,
          });
          await addLog(`步骤 ${step}：Yahoo 收件箱前台刷新已触发 cycle=${resendCycle} cycleRefresh=${refreshesThisCycle}/${refreshesPerResend} totalRefresh=${totalPageRefreshes}/${maxPageRefreshes}`, 'warn');
          await sleepWithStop(2500);
        }

        if (totalPageRefreshes >= maxPageRefreshes) {
          break;
        }
      }

      throw lastError || new Error(`步骤 ${step}：Yahoo 前台刷新 ${maxPageRefreshes} 次后仍未获取到新的${getVerificationCodeLabel(step)}验证码。`);
    }

    async function pollFreshVerificationCode(step, state, mail, pollOverrides = {}) {
      const {
        onResendRequestedAt,
        maxRounds: _ignoredMaxRounds,
        maxResendRequests: _ignoredMaxResendRequests,
        ...cleanPollOverrides
      } = pollOverrides;

      await addLog(
        `步骤 ${step}：进入 pollFreshVerificationCode provider=${mail?.provider || 'unknown'} useYahooForegroundRefreshFlow=${Boolean(pollOverrides.useYahooForegroundRefreshFlow)} resendIntervalMs=${Number(pollOverrides.resendIntervalMs) || 0} intervalMs=${Number(pollOverrides.intervalMs) || 0} maxAttempts=${Number(pollOverrides.maxAttempts) || 0}`,
        'warn'
      );

      if (mail.provider === 'yahoo' && pollOverrides.useYahooForegroundRefreshFlow) {
        await addLog(`步骤 ${step}：本次将走 Yahoo 前台刷新取码逻辑，不走旧版 POLL_EMAIL 轮询。`, 'warn');
        return pollYahooVerificationCodeByForegroundRefresh(step, state, mail, pollOverrides);
      }

      if (mail.provider === 'yahoo') {
        await addLog(`步骤 ${step}：！！！DEBUG：当前 Yahoo 仍落入旧邮箱轮询逻辑，请检查 useYahooForegroundRefreshFlow 透传是否生效。`, 'warn');
      }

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

      if (Number(pollOverrides.resendIntervalMs) > 0) {
        return pollFreshVerificationCodeWithResendInterval(step, state, mail, pollOverrides);
      }

      const stateKey = getVerificationCodeStateKey(step);
      const rejectedCodes = new Set();
      if (state[stateKey]) {
        rejectedCodes.add(state[stateKey]);
      }
      for (const code of (pollOverrides.excludeCodes || [])) {
        if (code) rejectedCodes.add(code);
      }

      let lastError = null;
      let filterAfterTimestamp = cleanPollOverrides.filterAfterTimestamp ?? getVerificationPollPayload(step, state).filterAfterTimestamp;
      const maxResendRequests = resolveMaxResendRequests(pollOverrides);
      const maxRounds = maxResendRequests + 1;
      let usedResendRequests = 0;

      const skipAuthPageResendForYahoo = mail?.provider === 'yahoo';

      for (let round = 1; round <= maxRounds; round++) {
        throwIfStopped();
        if (round > 1) {
          if (skipAuthPageResendForYahoo) {
            await ensureYahooInboxBeforePolling(step, mail, {
              waitMs: 2500,
              logLevel: 'warn',
              logMessage: `步骤 ${step}：Yahoo 模式不在 /email-verification 页面请求重发，改为回标准收件箱继续刷新（第 ${round}/${maxRounds} 轮）...`,
            });
          } else {
            const requestedAt = await requestVerificationCodeResend(step, pollOverrides);
            usedResendRequests += 1;
            if (typeof onResendRequestedAt === 'function') {
              const nextFilterAfterTimestamp = await onResendRequestedAt(requestedAt);
              if (nextFilterAfterTimestamp !== undefined) {
                filterAfterTimestamp = nextFilterAfterTimestamp;
              }
            }
          }
        }

        await ensureYahooInboxBeforePolling(step, mail, {
          logMessage: skipAuthPageResendForYahoo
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
            const yahooDebugPrefix = mail?.provider === 'yahoo' ? '【DEBUG-OLD-YAHOO-BRANCH】' : '';
            throw new Error(`步骤 ${step}：${yahooDebugPrefix}邮箱轮询结束，但未获取到验证码。`);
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
          if (await reopenYahooMailTabIfNeeded(mail, err)) {
            lastError = err;
            await addLog(`步骤 ${step}：Yahoo 标签页已按要求重开，继续当前轮验证码轮询。`, 'warn');
            continue;
          }
          lastError = err;
          await addLog(`步骤 ${step}：${err.message}`, 'warn');
          if (round < maxRounds) {
            if (skipAuthPageResendForYahoo) {
              await addLog(`步骤 ${step}：下一轮继续回 Yahoo 收件箱刷新，不在认证页点击重新发送（${round + 1}/${maxRounds}）...`, 'warn');
            } else {
              await addLog(`步骤 ${step}：将重新发送验证码后重试（${round + 1}/${maxRounds}）...`, 'warn');
            }
          }
        }
      }

      throw lastError || new Error(`步骤 ${step}：无法获取新的${getVerificationCodeLabel(step)}验证码。`);
    }

    async function submitVerificationCode(step, code, options = {}) {
      const signupTabId = await getTabId('signup-page');
      if (!signupTabId) {
        throw new Error('认证页面标签页已关闭，无法填写验证码。');
      }

      await chrome.tabs.update(signupTabId, { active: true });
      const result = await sendToContentScript('signup-page', {
        type: 'FILL_CODE',
        step,
        source: 'background',
        payload: { code },
      }, {
        responseTimeoutMs: await getResponseTimeoutMsForStep(
          step,
          options,
          step === 7 ? 45000 : 30000,
          `填写${getVerificationCodeLabel(step)}验证码`
        ),
      });

      if (result && result.error) {
        throw new Error(result.error);
      }

      return result || {};
    }

    async function reopenYahooInboxForRetry(step, mail) {
      if (mail?.provider !== 'yahoo' || typeof reuseOrCreateTab !== 'function') {
        return false;
      }

      const targetUrl = String(mail?.url || 'https://mail.yahoo.com/n/inbox/all?listFilter=ALL_INBOX').trim()
        || 'https://mail.yahoo.com/n/inbox/all?listFilter=ALL_INBOX';
      await addLog(`步骤 ${step}：验证码被拒绝后，先回到 Yahoo 收件箱页并刷新，再重新读取新验证码。`, 'warn');
      await reuseOrCreateTab(mail.source, targetUrl, {
        inject: mail.inject,
        injectSource: mail.injectSource,
      });
      await sleepWithStop(2500);
      return true;
    }

    async function resolveVerificationStep(step, state, mail, options = {}) {
      const stateKey = getVerificationCodeStateKey(step);
      const rejectedCodes = new Set();
      const hotmailPollConfig = mail.provider === HOTMAIL_PROVIDER
        ? getHotmailVerificationPollConfig(step)
        : null;
      const beforeSubmit = typeof options.beforeSubmit === 'function'
        ? options.beforeSubmit
        : null;
      const ignorePersistedLastCode = Boolean(hotmailPollConfig?.ignorePersistedLastCode);
      if (state[stateKey] && !ignorePersistedLastCode) {
        rejectedCodes.add(state[stateKey]);
      }

      let nextFilterAfterTimestamp = options.filterAfterTimestamp ?? null;
      const requestFreshCodeFirst = options.requestFreshCodeFirst !== undefined
        ? Boolean(options.requestFreshCodeFirst)
        : (hotmailPollConfig?.requestFreshCodeFirst ?? false);

      await addLog(
        `步骤 ${step}：resolveVerificationStep 启动 provider=${mail?.provider || 'unknown'} requestFreshCodeFirst=${requestFreshCodeFirst} useYahooForegroundRefreshFlow=${Boolean(options.useYahooForegroundRefreshFlow)} filterAfterTimestamp=${nextFilterAfterTimestamp ?? 'null'}`,
        'warn'
      );
      let remainingAutomaticResendCount = options.maxResendRequests !== undefined
        ? normalizeVerificationResendCount(
          options.maxResendRequests,
          getLegacyVerificationResendCountDefault(step, { requestFreshCodeFirst })
        )
        : getConfiguredVerificationResendCount(step, state, { requestFreshCodeFirst });
      const maxSubmitAttempts = 15;
      const resendIntervalMs = Math.max(0, Number(options.resendIntervalMs) || 0);
      let lastResendAt = Number(options.lastResendAt) || 0;

      const updateFilterAfterTimestampForVerificationStep = async (_requestedAt) => {
        return nextFilterAfterTimestamp;
      };

      await clear2925MailboxBeforePolling(step, mail, options);

      if (requestFreshCodeFirst) {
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
            await addLog(`步骤 ${step}：等待 ${Math.round(initialDelayMs / 1000)} 秒，让 Hotmail 验证码邮件先到达...`, 'info');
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
            useYahooForegroundRefreshFlow: Boolean(options.useYahooForegroundRefreshFlow),
            yahooForegroundRefreshIntervalMs: options.yahooForegroundRefreshIntervalMs,
            yahooForegroundRefreshesPerResend: options.yahooForegroundRefreshesPerResend,
            yahooForegroundMaxPageRefreshes: options.yahooForegroundMaxPageRefreshes,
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
          await addLog(
            `步骤 ${step}：第 ${attempt}/${maxSubmitAttempts} 次取码前参数 provider=${mail?.provider || 'unknown'} useYahooForegroundRefreshFlow=${Boolean(pollOptions.useYahooForegroundRefreshFlow)} intervalMs=${Number(pollOptions.yahooForegroundRefreshIntervalMs || pollOptions.intervalMs || 0)} maxAttempts=${Number(pollOptions.yahooForegroundMaxPageRefreshes || pollOptions.maxAttempts || 0)} filterAfterTimestamp=${pollOptions.filterAfterTimestamp ?? 'null'}`,
            'warn'
          );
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
              throw new Error(`步骤 ${step}：验证码连续失败，已达到 ${maxSubmitAttempts} 次重试上限。`);
            }

            const remainingBeforeResendMs = resendIntervalMs > 0 && lastResendAt > 0
              ? Math.max(0, resendIntervalMs - (Date.now() - lastResendAt))
              : 0;
            if (mail?.provider === 'yahoo' || remainingBeforeResendMs > 0) {
              const immediateMailboxRetryFilterAfterTimestamp = Date.now();
              nextFilterAfterTimestamp = immediateMailboxRetryFilterAfterTimestamp;
              await reopenYahooInboxForRetry(step, mail);
              await addLog(
                mail?.provider === 'yahoo'
                  ? `步骤 ${step}：Yahoo 模式禁止在认证页重新发送验证码，改为回标准收件箱继续刷新新验证码（${attempt + 1}/${maxSubmitAttempts}）。`
                  : `步骤 ${step}：验证码被拒绝后，先等待新验证码到达并重新读取邮箱，不立即重发（${attempt + 1}/${maxSubmitAttempts}）。`,
                'warn'
              );
              const retryResult = await pollFreshVerificationCode(step, state, mail, {
                ...pollOptions,
                filterAfterTimestamp: immediateMailboxRetryFilterAfterTimestamp,
              });
              lastResendAt = Number(retryResult?.lastResendAt) || lastResendAt;
              remainingAutomaticResendCount = normalizeVerificationResendCount(
                retryResult?.remainingResendRequests,
                remainingAutomaticResendCount
              );
              await addLog(`步骤 ${step}：已在页面报错后重新读取到新的${getVerificationCodeLabel(step)}验证码：${retryResult.code}`, 'info');
              const retrySubmitResult = await submitVerificationCode(step, retryResult.code, options);
              if (retrySubmitResult.invalidCode) {
                rejectedCodes.add(retryResult.code);
                await addLog(`步骤 ${step}：重新读取的新验证码仍被拒绝：${retrySubmitResult.errorText || retryResult.code}`, 'warn');
                continue;
              }
              if (retrySubmitResult.addPhonePage) {
                const urlPart = retrySubmitResult.url ? ` URL: ${retrySubmitResult.url}` : '';
                throw new Error(`步骤 ${step}：验证码提交后页面进入手机号页面，当前流程无法继续自动授权。${urlPart}`.trim());
              }
              await setState({
                lastEmailTimestamp: retryResult.emailTimestamp,
                [stateKey]: retryResult.code,
              });
              await completeStepFromBackground(step, {
                emailTimestamp: retryResult.emailTimestamp,
                code: retryResult.code,
              });
              triggerPostSuccessMailboxCleanup(step, mail);
              return;
            }

            if (remainingAutomaticResendCount <= 0) {
              await addLog(`步骤 ${step}：已达到自动重新发送验证码次数上限，将直接使用当前时间窗口继续重试。`, 'warn');
              continue;
            }

            lastResendAt = await requestVerificationCodeResend(step, options);
            remainingAutomaticResendCount -= 1;
            await updateFilterAfterTimestampForVerificationStep(lastResendAt);
            await addLog(`步骤 ${step}：提交失败后已请求新验证码（${attempt + 1}/${maxSubmitAttempts}）...`, 'warn');
            continue;
          }

          if (submitResult.addPhonePage) {
            const urlPart = submitResult.url ? ` URL: ${submitResult.url}` : '';
            throw new Error(`步骤 ${step}：验证码提交后页面进入手机号页面，当前流程无法继续自动授权。${urlPart}`.trim());
          }

          await setState({
            lastEmailTimestamp: result.emailTimestamp,
            [stateKey]: result.code,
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
