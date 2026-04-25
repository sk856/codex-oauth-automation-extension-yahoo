(function attachBackgroundStep4(root, factory) {
  root.MultiPageBackgroundStep4 = factory();
})(typeof self !== 'undefined' ? self : globalThis, function createBackgroundStep4Module() {
  const MAIL_2925_FILTER_LOOKBACK_MS = 10 * 60 * 1000;
  const YAHOO_MAILBOX_REFRESH_INTERVAL_MS = 5 * 1000;
  const YAHOO_MAILBOX_REFRESH_ROUNDS_BEFORE_RESEND = 3;
  const YAHOO_MAILBOX_REFRESH_MAX_ATTEMPTS = 60;
  const YAHOO_MAILBOX_RESEND_INTERVAL_MS = YAHOO_MAILBOX_REFRESH_INTERVAL_MS * YAHOO_MAILBOX_REFRESH_ROUNDS_BEFORE_RESEND;

  function createStep4Executor(deps = {}) {
    const {
      addLog,
      chrome,
      completeStepFromBackground,
      confirmCustomVerificationStepBypass,
      ensureMail2925MailboxSession,
      getMailConfig,
      getTabId,
      HOTMAIL_PROVIDER,
      isTabAlive,
      LUCKMAIL_PROVIDER,
      CLOUDFLARE_TEMP_EMAIL_PROVIDER,
      resolveVerificationStep,
      reuseOrCreateTab,
      sendToContentScriptResilient,
      shouldUseCustomRegistrationEmail,
      STANDARD_MAIL_VERIFICATION_RESEND_INTERVAL_MS,
      throwIfStopped,
    } = deps;

    function getExpectedMail2925MailboxEmail(state = {}) {
      if (Boolean(state?.mail2925UseAccountPool)) {
        const currentAccountId = String(state?.currentMail2925AccountId || '').trim();
        const accounts = Array.isArray(state?.mail2925Accounts) ? state.mail2925Accounts : [];
        const currentAccount = accounts.find((account) => String(account?.id || '') === currentAccountId) || null;
        const accountEmail = String(currentAccount?.email || '').trim().toLowerCase();
        if (accountEmail) {
          return accountEmail;
        }
      }

      return String(state?.mail2925BaseEmail || '').trim().toLowerCase();
    }

    async function focusOrOpenMailTab(mail) {
      const forceNavigateOnReuse = mail.navigateOnReuse || mail.provider === 'yahoo';
      const alive = await isTabAlive(mail.source);
      if (alive) {
        if (mail.provider === 'yahoo') {
          const existingTabId = await getTabId(mail.source);
          if (Number.isInteger(existingTabId)) {
            await chrome.tabs.remove(existingTabId).catch(() => {});
            await new Promise((resolve) => setTimeout(resolve, 400));
          }
          await reuseOrCreateTab(mail.source, mail.url, {
            inject: mail.inject,
            injectSource: mail.injectSource,
          });
          return;
        }

        if (forceNavigateOnReuse) {
          await reuseOrCreateTab(mail.source, mail.url, {
            inject: mail.inject,
            injectSource: mail.injectSource,
          });
          return;
        }

        const tabId = await getTabId(mail.source);
        await chrome.tabs.update(tabId, { active: true });
        return;
      }

      await reuseOrCreateTab(mail.source, mail.url, {
        inject: mail.inject,
        injectSource: mail.injectSource,
      });
    }

    function resolveEffectiveMailProvider(mail = {}, state = {}) {
      const explicitProvider = String(mail?.provider || '').trim().toLowerCase();
      if (explicitProvider) return explicitProvider;

      const stateProvider = String(state?.mailProvider || '').trim().toLowerCase();
      if (stateProvider) return stateProvider;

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

    async function executeStep4(state) {
      const rawMail = getMailConfig(state);
      if (rawMail.error) throw new Error(rawMail.error);
      const effectiveProvider = resolveEffectiveMailProvider(rawMail, state);
      const mail = effectiveProvider && effectiveProvider !== rawMail.provider
        ? { ...rawMail, provider: effectiveProvider }
        : rawMail;

      const stepStartedAt = Date.now();
      const verificationFilterAfterTimestamp = mail.provider === '2925'
        ? Math.max(0, stepStartedAt - MAIL_2925_FILTER_LOOKBACK_MS)
        : stepStartedAt;
      const verificationSessionKey = `4:${stepStartedAt}`;
      const signupTabId = await getTabId('signup-page');

      if (!signupTabId) {
        throw new Error('认证页面标签页已关闭，无法继续步骤 4。请先执行步骤 1 或步骤 2，重新打开认证页后再试。');
      }

      await chrome.tabs.update(signupTabId, { active: true });
      throwIfStopped();
      await addLog('步骤 4：正在确认注册验证码页面是否就绪，必要时自动恢复密码页超时报错...');

      const prepareResult = await sendToContentScriptResilient(
        'signup-page',
        {
          type: 'PREPARE_SIGNUP_VERIFICATION',
          step: 4,
          source: 'background',
          payload: {
            password: state.password || state.customPassword || '',
            prepareSource: 'step4_execute',
            prepareLogLabel: '步骤 4 执行',
          },
        },
        {
          timeoutMs: 30000,
          retryDelayMs: 700,
          logMessage: '步骤 4：认证页正在切换，等待页面重新就绪后继续检测...',
        }
      );

      if (prepareResult && prepareResult.error) {
        throw new Error(prepareResult.error);
      }
      if (prepareResult?.alreadyVerified) {
        await completeStepFromBackground(4, {});
        return;
      }

      if (shouldUseCustomRegistrationEmail(state)) {
        await confirmCustomVerificationStepBypass(4);
        return;
      }

      throwIfStopped();
      if (
        mail.provider === HOTMAIL_PROVIDER
        || mail.provider === LUCKMAIL_PROVIDER
        || mail.provider === CLOUDFLARE_TEMP_EMAIL_PROVIDER
      ) {
        await addLog(`步骤 4：正在通过 ${mail.label} 轮询验证码...`);
      } else if (mail.provider === '2925') {
        await addLog(`步骤 4：正在打开${mail.label}...`);
        if (typeof ensureMail2925MailboxSession === 'function') {
          await ensureMail2925MailboxSession({
            accountId: state.currentMail2925AccountId || null,
            forceRelogin: false,
            allowLoginWhenOnLoginPage: Boolean(state?.mail2925UseAccountPool),
            expectedMailboxEmail: getExpectedMail2925MailboxEmail(state),
            actionLabel: '步骤 4：确认 2925 邮箱登录态',
          });
        } else {
          await focusOrOpenMailTab(mail);
        }
        await addLog(`步骤 4：将直接使用当前已登录的 ${mail.label} 轮询验证码。`, 'info');
      } else if (mail.provider === 'yahoo') {
        await addLog('步骤 4：Yahoo 已切换为专用取码流程：从认证页先重新获取验证码，再跳转收件箱检查顶部邮件；不会在进入步骤 4 时预先打开旧收件箱轮询。', 'warn');
      } else {
        await addLog(`步骤 4：正在打开${mail.label}，并等待新验证码邮件到达...`);
        await focusOrOpenMailTab(mail);
      }

      const useYahooMailboxRefreshResendCycle = effectiveProvider === 'yahoo';
      const shouldRequestFreshCodeFirst = useYahooMailboxRefreshResendCycle
        ? false
        : ![
          HOTMAIL_PROVIDER,
          CLOUDFLARE_TEMP_EMAIL_PROVIDER,
        ].includes(mail.provider);

      await addLog(`步骤 4：DEBUG step4 executor build=YHMAIN-20260426-0018 provider=${mail.provider} stateMailProvider=${String(state?.mailProvider || '').trim().toLowerCase() || 'unknown'} source=${mail.source || 'unknown'} effectiveProvider=${effectiveProvider || 'unknown'} useYahooMailboxRefreshResendCycle=${useYahooMailboxRefreshResendCycle} intervalMs=${useYahooMailboxRefreshResendCycle ? YAHOO_MAILBOX_REFRESH_INTERVAL_MS : 0} maxAttempts=${useYahooMailboxRefreshResendCycle ? YAHOO_MAILBOX_REFRESH_MAX_ATTEMPTS : 0} resendIntervalMs=${(mail.provider === HOTMAIL_PROVIDER || mail.provider === '2925') ? 0 : (useYahooMailboxRefreshResendCycle ? YAHOO_MAILBOX_RESEND_INTERVAL_MS : STANDARD_MAIL_VERIFICATION_RESEND_INTERVAL_MS)}`, 'warn');

      await resolveVerificationStep(4, state, mail, {
        filterAfterTimestamp: verificationFilterAfterTimestamp,
        sessionKey: verificationSessionKey,
        disableTimeBudgetCap: mail.provider === '2925',
        requestFreshCodeFirst: shouldRequestFreshCodeFirst,
        lastResendAt: useYahooMailboxRefreshResendCycle ? stepStartedAt : 0,
        intervalMs: useYahooMailboxRefreshResendCycle ? YAHOO_MAILBOX_REFRESH_INTERVAL_MS : undefined,
        maxAttempts: useYahooMailboxRefreshResendCycle ? YAHOO_MAILBOX_REFRESH_MAX_ATTEMPTS : undefined,
        refreshesBeforeResend: useYahooMailboxRefreshResendCycle ? YAHOO_MAILBOX_REFRESH_ROUNDS_BEFORE_RESEND : undefined,
        maxResendRequests: useYahooMailboxRefreshResendCycle ? 0 : undefined,
        keepRefreshingUntilCode: useYahooMailboxRefreshResendCycle ? false : undefined,
        resendIntervalMs: (mail.provider === HOTMAIL_PROVIDER || mail.provider === '2925')
          ? 0
          : (useYahooMailboxRefreshResendCycle
            ? YAHOO_MAILBOX_RESEND_INTERVAL_MS
            : STANDARD_MAIL_VERIFICATION_RESEND_INTERVAL_MS),
      });
    }

    return { executeStep4 };
  }

  return { createStep4Executor };
});
