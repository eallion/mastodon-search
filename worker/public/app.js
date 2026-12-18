(function () {
  var PAGE_SIZE = 20;
  var isLoggedIn = false;
  var role = null;
  var currentUsername = null;
  var currentHasPassword = false;
  var authMode = 'login';
  var twoFactorChallengeToken = null;
  var config = null;
  var hasPasskeys = false;
  var turnstileVerified = false;
  var turnstileWidgetId = null;
  var searchTimeout = null;
  var isComposing = false;
  var currentQuery = '';
  var currentCursor = null;
  var currentItems = [];
  var currentTotal = 0;
  var searchAbortController = null;
  var conditionalAbortController = null;
  var polyfillPromise = null;

  var els = {
    instanceInfo: document.getElementById('instanceInfo'),
    themeToggleBtn: document.getElementById('themeToggleBtn'),
    themeToggleText: document.getElementById('themeToggleText'),
    loginBtn: document.getElementById('loginBtn'),
    openPasskeyBtn: document.getElementById('openPasskeyBtn'),
    logoutBtn: document.getElementById('logoutBtn'),

    stepTurnstile: document.getElementById('stepTurnstile'),
    turnstileWidget: document.getElementById('turnstileWidget'),
    turnstileStatus: document.getElementById('turnstileStatus'),
    turnstileStatusText: document.getElementById('turnstileStatusText'),
    backFromTurnstileBtn: document.getElementById('backFromTurnstileBtn'),

    stepAuth: document.getElementById('stepAuth'),
    mastodonLoginSection: document.getElementById('mastodonLoginSection'),
    passkeyLoginSection: document.getElementById('passkeyLoginSection'),
    passkeyLoginBtn: document.getElementById('passkeyLoginBtn'),
    loginForm: document.getElementById('loginForm'),
    loginSwitch: document.getElementById('loginSwitch'),
    usernameInput: document.getElementById('usernameInput'),
    passwordInput: document.getElementById('passwordInput'),
    showRegisterBtn: document.getElementById('showRegisterBtn'),
    registerForm: document.getElementById('registerForm'),
    registerUsernameInput: document.getElementById('registerUsernameInput'),
    registerPasswordInput: document.getElementById('registerPasswordInput'),
    registerBtn: document.getElementById('registerBtn'),
    showLoginBtn: document.getElementById('showLoginBtn'),
    togglePasswordBtn: document.getElementById('togglePasswordBtn'),
    eyeIcon: document.getElementById('eyeIcon'),
    eyeOffIcon: document.getElementById('eyeOffIcon'),
    authBtn: document.getElementById('authBtn'),
    twoFactorForm: document.getElementById('twoFactorForm'),
    twoFactorCodeInput: document.getElementById('twoFactorCodeInput'),
    twoFactorBtn: document.getElementById('twoFactorBtn'),
    cancelTwoFactorBtn: document.getElementById('cancelTwoFactorBtn'),
    authError: document.getElementById('authError'),
    authErrorText: document.getElementById('authErrorText'),
    backFromAuthBtn: document.getElementById('backFromAuthBtn'),

    stepSearch: document.getElementById('stepSearch'),
    searchForm: document.getElementById('searchForm'),
    searchInput: document.getElementById('searchInput'),
    searchBtn: document.getElementById('searchBtn'),
    feedSummary: document.getElementById('feedSummary'),
    clearSearchBtn: document.getElementById('clearSearchBtn'),
    loadingInitial: document.getElementById('loadingInitial'),
    resultsFeed: document.getElementById('resultsFeed'),
    emptyState: document.getElementById('emptyState'),
    loadMoreWrap: document.getElementById('loadMoreWrap'),
    loadMoreBtn: document.getElementById('loadMoreBtn'),

    passkeyDialog: document.getElementById('passkeyDialog'),
    closePasskeyDialogBtn: document.getElementById('closePasskeyDialogBtn'),
    startAddPasskeyBtn: document.getElementById('startAddPasskeyBtn'),
    cancelAddPasskeyBtn: document.getElementById('cancelAddPasskeyBtn'),
    createPasskeyForm: document.getElementById('createPasskeyForm'),
    passkeyNameInput: document.getElementById('passkeyNameInput'),
    createPasskeyBtn: document.getElementById('createPasskeyBtn'),
    passkeyDialogStatus: document.getElementById('passkeyDialogStatus'),
    passkeyDialogStatusText: document.getElementById('passkeyDialogStatusText'),
    passkeyList: document.getElementById('passkeyList'),
    passkeyEmpty: document.getElementById('passkeyEmpty'),
    accountAvatar: document.getElementById('accountAvatar'),
    accountUsername: document.getElementById('accountUsername'),
    accountRole: document.getElementById('accountRole'),
    accountHandle: document.getElementById('accountHandle'),
    syncDefaultsHint: document.getElementById('syncDefaultsHint'),
    accountIdentities: document.getElementById('accountIdentities'),
    linkMastodonBtn: document.getElementById('linkMastodonBtn'),
    startUsernameEditBtn: document.getElementById('startUsernameEditBtn'),
    cancelUsernameBtn: document.getElementById('cancelUsernameBtn'),
    usernameForm: document.getElementById('usernameForm'),
    usernameChangeInput: document.getElementById('usernameChangeInput'),
    usernamePasswordField: document.getElementById('usernamePasswordField'),
    usernameCurrentPassword: document.getElementById('usernameCurrentPassword'),
    setUsernameBtn: document.getElementById('setUsernameBtn'),
    startPasswordEditBtn: document.getElementById('startPasswordEditBtn'),
    cancelPasswordBtn: document.getElementById('cancelPasswordBtn'),
    passwordForm: document.getElementById('passwordForm'),
    currentPasswordField: document.getElementById('currentPasswordField'),
    currentPasswordInput: document.getElementById('currentPasswordInput'),
    newPasswordInput: document.getElementById('newPasswordInput'),
    setPasswordBtn: document.getElementById('setPasswordBtn'),
    twoFactorStatus: document.getElementById('twoFactorStatus'),
    startTwoFactorBtn: document.getElementById('startTwoFactorBtn'),
    startDisableTwoFactorBtn: document.getElementById('startDisableTwoFactorBtn'),
    cancelDisableTwoFactorBtn: document.getElementById('cancelDisableTwoFactorBtn'),
    cancelTwoFactorSetupBtn: document.getElementById('cancelTwoFactorSetupBtn'),
    twoFactorSetup: document.getElementById('twoFactorSetup'),
    twoFactorQr: document.getElementById('twoFactorQr'),
    twoFactorSecret: document.getElementById('twoFactorSecret'),
    twoFactorUri: document.getElementById('twoFactorUri'),
    twoFactorEnableForm: document.getElementById('twoFactorEnableForm'),
    twoFactorEnableCode: document.getElementById('twoFactorEnableCode'),
    enableTwoFactorBtn: document.getElementById('enableTwoFactorBtn'),
    twoFactorEnabledBox: document.getElementById('twoFactorEnabledBox'),
    twoFactorDisableForm: document.getElementById('twoFactorDisableForm'),
    twoFactorDisablePasswordField: document.getElementById('twoFactorDisablePasswordField'),
    twoFactorDisablePassword: document.getElementById('twoFactorDisablePassword'),
    twoFactorDisableCode: document.getElementById('twoFactorDisableCode'),
    disableTwoFactorBtn: document.getElementById('disableTwoFactorBtn'),
    twoFactorRecoveryBox: document.getElementById('twoFactorRecoveryBox'),
    twoFactorRecoveryCodes: document.getElementById('twoFactorRecoveryCodes')
  };

  // ---- Color Scheme Toggle ----
  var colorSchemeMeta = document.querySelector('meta[name="color-scheme"]');
  var darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

  function getSystemScheme() {
    return darkQuery.matches ? 'dark' : 'light';
  }
  function getStoredScheme() {
    try {
      var val = localStorage.getItem('color-scheme');
      return val === 'light' || val === 'dark' ? val : null;
    } catch (e) { return null; }
  }
  function getEffectiveScheme() {
    return getStoredScheme() || getSystemScheme();
  }
  function updateThemeToggleLabel() {
    var effective = getEffectiveScheme();
    var label = effective === 'dark' ? '切换为浅色主题' : '切换为深色主题';
    els.themeToggleBtn.setAttribute('aria-label', label);
    els.themeToggleBtn.setAttribute('title', label);
    els.themeToggleText.textContent = label;
  }
  els.themeToggleBtn.addEventListener('click', function () {
    var target = getEffectiveScheme() === 'dark' ? 'light' : 'dark';
    var sys = getSystemScheme();
    try {
      if (target === sys) {
        localStorage.removeItem('color-scheme');
        colorSchemeMeta.content = 'light dark';
      } else {
        localStorage.setItem('color-scheme', target);
        colorSchemeMeta.content = target;
      }
    } catch (e) {
      colorSchemeMeta.content = target === sys ? 'light dark' : target;
    }
    updateThemeToggleLabel();
    if (els.stepTurnstile && !els.stepTurnstile.hidden) renderTurnstile();
  });
  darkQuery.addEventListener('change', updateThemeToggleLabel);
  window.addEventListener('storage', function (e) {
    if (e.key === 'color-scheme') {
      colorSchemeMeta.content = getStoredScheme() || 'light dark';
      updateThemeToggleLabel();
    }
  });
  updateThemeToggleLabel();

  // ---- Safari Fallback for <dialog closedby="any"> ----
  if (els.passkeyDialog && !('closedBy' in HTMLDialogElement.prototype)) {
    var pressedOutside = false;
    var isOutsideDialog = function (e) {
      var r = els.passkeyDialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    els.passkeyDialog.addEventListener('pointerdown', function (e) { pressedOutside = isOutsideDialog(e); });
    els.passkeyDialog.addEventListener('pointerup', function (e) {
      if (pressedOutside && isOutsideDialog(e)) els.passkeyDialog.close();
      pressedOutside = false;
    });
  }

  // ---- WebAuthn Helpers & Polyfill Loader ----
  function isValidBase64Url(value) {
    return typeof value === 'string' && value.length > 0 && value.length % 4 !== 1 && /^[A-Za-z0-9_-]+$/.test(value);
  }
  async function ensureWebAuthnReady() {
    if (!window.PublicKeyCredential) return false;
    if (!PublicKeyCredential.getClientCapabilities ||
        !PublicKeyCredential.parseRequestOptionsFromJSON ||
        !PublicKeyCredential.parseCreationOptionsFromJSON ||
        !PublicKeyCredential.prototype.toJSON) {
      try {
        polyfillPromise = polyfillPromise || import('/vendor/webauthn-polyfills.js');
        await polyfillPromise;
      } catch (err) {
        console.warn('Failed to load WebAuthn polyfills:', err);
        return false;
      }
    }
    return Boolean(
      PublicKeyCredential.parseRequestOptionsFromJSON &&
      PublicKeyCredential.parseCreationOptionsFromJSON &&
      PublicKeyCredential.prototype.toJSON
    );
  }
  async function signalUnknownCredentialSafe(rpId, credentialId) {
    if (!rpId || !isValidBase64Url(credentialId)) return;
    if (!window.PublicKeyCredential || !PublicKeyCredential.signalUnknownCredential) return;
    try {
      await PublicKeyCredential.signalUnknownCredential({ rpId: rpId, credentialId: credentialId });
    } catch (e) { console.warn('signalUnknownCredential warning:', e); }
  }
  async function syncAcceptedCredentialsSafe(rpId, userId, credentials) {
    if (!window.PublicKeyCredential || !PublicKeyCredential.signalAllAcceptedCredentials) return;
    var ids = (credentials || []).map(function (c) { return c.id; });
    if (!rpId || !isValidBase64Url(userId) || !ids.every(isValidBase64Url)) return;
    try {
      await PublicKeyCredential.signalAllAcceptedCredentials({
        rpId: rpId,
        userId: userId,
        allAcceptedCredentialIds: ids
      });
    } catch (e) { console.warn('signalAllAcceptedCredentials warning:', e); }
  }

  function isPublicSearch() {
    return !config || config.publicSearch !== false
  }
  function isRegistrationEnabled() {
    return !config || config.registrationEnabled !== false
  }

  // ---- View Routing & Status Banners ----
  function setBanner(bannerEl, textEl, message, kind) {
    if (!message) {
      bannerEl.hidden = true;
      textEl.textContent = '';
      return;
    }
    bannerEl.className = 'status-banner ' + (kind || 'error');
    textEl.textContent = message;
    bannerEl.hidden = false;
  }
  function abortConditionalAuth() {
    if (conditionalAbortController) {
      conditionalAbortController.abort();
      conditionalAbortController = null;
    }
  }
  function updateTopbar() {
    els.loginBtn.hidden = isLoggedIn || !isPublicSearch();
    els.logoutBtn.hidden = !isLoggedIn;
    els.openPasskeyBtn.hidden = !isLoggedIn;
    if (els.backFromTurnstileBtn) els.backFromTurnstileBtn.hidden = !isPublicSearch();
    if (els.backFromAuthBtn) els.backFromAuthBtn.hidden = !isPublicSearch();
  }
  function showStep(stepId) {
    els.stepTurnstile.hidden = stepId !== 'stepTurnstile';
    els.stepAuth.hidden = stepId !== 'stepAuth';
    els.stepSearch.hidden = stepId !== 'stepSearch';
    updateTopbar();
    if (stepId !== 'stepAuth') abortConditionalAuth();
  }

  // ---- Turnstile ----
  function renderTurnstile() {
    setBanner(els.turnstileStatus, els.turnstileStatusText, '');
    if (!config || !config.turnstileEnabled || !config.turnstileSiteKey) {
      turnstileVerified = true;
      showAuthView();
      return;
    }
    if (!window.turnstile) {
      setTimeout(renderTurnstile, 250);
      return;
    }
    if (turnstileWidgetId !== null) {
      try { window.turnstile.remove(turnstileWidgetId); } catch (e) {}
      turnstileWidgetId = null;
    }
    turnstileWidgetId = window.turnstile.render('#turnstileWidget', {
      sitekey: config.turnstileSiteKey,
      theme: getEffectiveScheme(),
      callback: async function (token) {
        try {
          var res = await fetch('/api/auth/turnstile', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ turnstile_token: token })
          });
          if (res.ok) {
            turnstileVerified = true;
            await showAuthView();
          } else {
            var data = await res.json().catch(function () { return {}; });
            setBanner(els.turnstileStatus, els.turnstileStatusText, data.error || '人机验证失败，请重试', 'error');
            if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
          }
        } catch (e) {
          setBanner(els.turnstileStatus, els.turnstileStatusText, '网络异常，请重试人机验证', 'error');
          if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
        }
      },
      'error-callback': function () {
        setBanner(els.turnstileStatus, els.turnstileStatusText, '验证组件加载异常，请刷新重试', 'error');
      },
      'expired-callback': function () {
        if (window.turnstile && turnstileWidgetId !== null) window.turnstile.reset(turnstileWidgetId);
      }
    });
  }

  // ---- Auth Flow ----
  function openLoginFlow() {
    if (!config || !config.turnstileEnabled || turnstileVerified) {
      showAuthView();
    } else {
      renderTurnstile();
      showStep('stepTurnstile');
    }
  }
  function applyAuthMode() {
    if (authMode === 'register' && !isRegistrationEnabled()) authMode = 'login'
    var register = authMode === 'register'
    els.loginForm.hidden = register
    els.loginSwitch.hidden = register || !isRegistrationEnabled()
    els.registerForm.hidden = !register
    els.twoFactorForm.hidden = true
  }
  function showLoginMode() {
    authMode = 'login';
    applyAuthMode();
    setBanner(els.authError, els.authErrorText, '');
  }
  function showRegisterMode() {
    if (!isRegistrationEnabled()) return
    authMode = 'register';
    applyAuthMode();
    setBanner(els.authError, els.authErrorText, '');
    els.registerUsernameInput.focus();
  }
  async function showAuthView() {
    setBanner(els.authError, els.authErrorText, '');
    var webAuthnSupported = await ensureWebAuthnReady();
    els.twoFactorForm.hidden = true;
    els.mastodonLoginSection.hidden = !(config && config.mastodonLoginEnabled);
    els.passkeyLoginSection.hidden = !webAuthnSupported;
    applyAuthMode();
    showStep('stepAuth');
    if (webAuthnSupported && hasPasskeys) {
      initializeConditionalAutofill();
      els.passkeyLoginBtn.focus();
    } else if (authMode === 'register') {
      els.registerUsernameInput.focus();
    } else {
      els.usernameInput.focus();
    }
  }
  async function initializeConditionalAutofill() {
    if (!hasPasskeys || !window.PublicKeyCredential || !PublicKeyCredential.getClientCapabilities) return;
    try {
      var capabilities = await PublicKeyCredential.getClientCapabilities();
      if (capabilities.conditionalGet !== true) return;
      abortConditionalAuth();
      conditionalAbortController = new AbortController();
      var signal = conditionalAbortController.signal;
      var optRes = await fetch('/api/auth/passkey/options', { method: 'POST', signal: signal });
      if (!optRes.ok) return;
      var optionsJSON = await optRes.json();
      var publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(optionsJSON);
      var credential = await navigator.credentials.get({ publicKey: publicKey, signal: signal, mediation: 'conditional' });
      if (!credential) return;
      var encoded = credential.toJSON();
      var verifyRes = await fetch('/api/auth/passkey/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ credential: encoded })
      });
      if (verifyRes.ok) {
        await onLoginSuccess({ role: 'admin', method: 'passkey' });
        return;
      }
      var errData = await verifyRes.json().catch(function () { return {}; });
      if (verifyRes.status === 404) await signalUnknownCredentialSafe(publicKey.rpId, encoded.id);
      if (errData.code === 'TURNSTILE_REQUIRED') {
        turnstileVerified = false;
        renderTurnstile();
        showStep('stepTurnstile');
        return;
      }
      setBanner(els.authError, els.authErrorText, errData.error || 'PassKey 登录失败', 'error');
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) return;
      console.warn('Conditional PassKey auth warning:', err);
    }
  }
  async function triggerPasskeyLogin() {
    setBanner(els.authError, els.authErrorText, '');
    if (!(await ensureWebAuthnReady())) {
      setBanner(els.authError, els.authErrorText, '当前浏览器或非 HTTPS 环境不支持 PassKey', 'error');
      return;
    }
    abortConditionalAuth();
    els.passkeyLoginBtn.disabled = true;
    try {
      var optRes = await fetch('/api/auth/passkey/options', { method: 'POST' });
      var optData = await optRes.json().catch(function () { return {}; });
      if (!optRes.ok) {
        if (optData.code === 'TURNSTILE_REQUIRED') {
          turnstileVerified = false;
          renderTurnstile();
          showStep('stepTurnstile');
          return;
        }
        setBanner(els.authError, els.authErrorText, optData.error || '无法发起 PassKey 登录', 'error');
        return;
      }
      var publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(optData);
      var credential;
      try {
        credential = await navigator.credentials.get({ publicKey: publicKey });
      } catch (webauthnErr) {
        if (webauthnErr.name === 'NotAllowedError') {
          setBanner(els.authError, els.authErrorText, '已取消 PassKey 验证', 'info');
        } else if (webauthnErr.name === 'SecurityError') {
          setBanner(els.authError, els.authErrorText, '域名与 RP ID 配置不匹配，无法调用 PassKey', 'error');
        } else if (webauthnErr.name !== 'AbortError') {
          setBanner(els.authError, els.authErrorText, '未能读取 PassKey：' + webauthnErr.message, 'error');
        }
        if (hasPasskeys) initializeConditionalAutofill();
        return;
      }
      var encoded = credential.toJSON();
      try {
        var verifyRes = await fetch('/api/auth/passkey/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credential: encoded })
        });
        if (verifyRes.ok) {
          await onLoginSuccess({ role: 'admin', method: 'passkey' });
          return;
        }
        var errData = await verifyRes.json().catch(function () { return {}; });
        if (verifyRes.status === 404) await signalUnknownCredentialSafe(publicKey.rpId, encoded.id);
        if (errData.code === 'TURNSTILE_REQUIRED') {
          turnstileVerified = false;
          renderTurnstile();
          showStep('stepTurnstile');
          return;
        }
        setBanner(els.authError, els.authErrorText, errData.error || 'PassKey 验证失败', 'error');
      } catch (netErr) {
        setBanner(els.authError, els.authErrorText, '网络请求失败，请稍后重试', 'error');
      }
    } finally {
      els.passkeyLoginBtn.disabled = false;
    }
  }
  els.passkeyLoginBtn.addEventListener('click', triggerPasskeyLogin);
  els.loginBtn.addEventListener('click', openLoginFlow);
  els.showRegisterBtn.addEventListener('click', showRegisterMode);
  els.showLoginBtn.addEventListener('click', showLoginMode);
  els.backFromTurnstileBtn.addEventListener('click', function () { showStep('stepSearch'); });
  els.backFromAuthBtn.addEventListener('click', function () { showStep('stepSearch'); });

  function showTwoFactorForm() {
    els.loginForm.hidden = true;
    els.registerForm.hidden = true;
    els.loginSwitch.hidden = true;
    els.mastodonLoginSection.hidden = true;
    els.passkeyLoginSection.hidden = true;
    els.twoFactorForm.hidden = false;
    setBanner(els.authError, els.authErrorText, '');
    showStep('stepAuth');
    els.twoFactorCodeInput.value = '';
    els.twoFactorCodeInput.focus();
  }
  els.cancelTwoFactorBtn.addEventListener('click', async function () {
    twoFactorChallengeToken = null;
    await showAuthView();
  });
  els.twoFactorForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    var code = els.twoFactorCodeInput.value.trim();
    if (!code) {
      setBanner(els.authError, els.authErrorText, '请输入两步验证码', 'error');
      return;
    }
    els.twoFactorBtn.disabled = true;
    try {
      var res = await fetch('/api/auth/2fa/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge_token: twoFactorChallengeToken, code: code })
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        setBanner(els.authError, els.authErrorText, data.error || '两步验证失败', 'error');
        els.twoFactorCodeInput.select();
        return;
      }
      twoFactorChallengeToken = null;
      await onLoginSuccess({ role: data.role, method: data.method || 'password' });
    } catch (err) {
      setBanner(els.authError, els.authErrorText, '网络错误，请稍后重试', 'error');
    } finally {
      els.twoFactorBtn.disabled = false;
    }
  });

  els.togglePasswordBtn.addEventListener('click', function () {
    var showing = els.passwordInput.type === 'text';
    els.passwordInput.type = showing ? 'password' : 'text';
    els.togglePasswordBtn.setAttribute('aria-pressed', showing ? 'false' : 'true');
    els.togglePasswordBtn.setAttribute('aria-label', showing ? '显示密码' : '隐藏密码');
    els.eyeIcon.hidden = !showing;
    els.eyeOffIcon.hidden = showing;
  });

  els.loginForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    var username = els.usernameInput.value.trim();
    var password = els.passwordInput.value;
    if (!username || !password) {
      setBanner(els.authError, els.authErrorText, '请输入账号和密码', 'error');
      (username ? els.passwordInput : els.usernameInput).focus();
      return;
    }
    els.authBtn.disabled = true;
    setBanner(els.authError, els.authErrorText, '');
    try {
      var res = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username, password: password })
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        if (data.code === 'TURNSTILE_REQUIRED' || data.code === 'TURNSTILE_FAILED') {
          turnstileVerified = false;
          renderTurnstile();
          showStep('stepTurnstile');
          return;
        }
        if (data.code === 'TWO_FACTOR_REQUIRED' && data.challengeToken) {
          twoFactorChallengeToken = data.challengeToken;
          els.passwordInput.value = '';
          showTwoFactorForm();
          return;
        }
        setBanner(els.authError, els.authErrorText, data.error || '登录验证失败', 'error');
        els.passwordInput.focus();
        els.passwordInput.select();
        return;
      }
      els.passwordInput.value = '';
      await onLoginSuccess({ role: data.role, method: data.method || 'password' });
    } catch (err) {
      setBanner(els.authError, els.authErrorText, '网络错误，请稍后重试', 'error');
    } finally {
      els.authBtn.disabled = false;
    }
  });

  els.registerForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    var username = els.registerUsernameInput.value.trim();
    var password = els.registerPasswordInput.value;
    if (!username || !password) {
      setBanner(els.authError, els.authErrorText, '请输入账号和密码', 'error');
      return;
    }
    els.registerBtn.disabled = true;
    setBanner(els.authError, els.authErrorText, '');
    try {
      var res = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: username, password: password })
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        if (data.code === 'TURNSTILE_REQUIRED' || data.code === 'TURNSTILE_FAILED') {
          turnstileVerified = false;
          renderTurnstile();
          showStep('stepTurnstile');
          return;
        }
        setBanner(els.authError, els.authErrorText, data.error || '注册失败', 'error');
        return;
      }
      els.registerPasswordInput.value = '';
      await onLoginSuccess({ role: data.role, method: data.method || 'password' });
    } catch (err) {
      setBanner(els.authError, els.authErrorText, '网络错误，请稍后重试', 'error');
    } finally {
      els.registerBtn.disabled = false;
    }
  });

  async function onLoginSuccess(info) {
    isLoggedIn = true;
    role = info && info.role ? info.role : 'user';
    setBanner(els.authError, els.authErrorText, '');
    try { await refreshAuthStatus(); } catch (e) {}
    showStep('stepSearch');
    await loadStatuses({ reset: true });
  }

  els.logoutBtn.addEventListener('click', async function () {
    var res = await fetch('/api/auth', { method: 'DELETE' }).catch(function () { return null; });
    var data = res ? await res.json().catch(function () { return {}; }) : {};
    isLoggedIn = false;
    role = null;
    turnstileVerified = Boolean(data.turnstileVerified);
    currentItems = [];
    currentCursor = null;
    currentQuery = '';
    els.searchInput.value = '';
    els.passwordInput.value = '';
    els.resultsFeed.replaceChildren();
    els.resultsFeed.hidden = true;
    els.emptyState.hidden = true;
    els.loadMoreWrap.hidden = true;
    if (isPublicSearch()) {
      showStep('stepSearch');
      await loadStatuses({ reset: true });
    } else {
      openLoginFlow();
    }
  });

  // ---- Bootstrap ----
  async function refreshAuthStatus() {
    var authRes = await fetch('/api/auth');
    var authData = await authRes.json().catch(function () { return {}; });
    hasPasskeys = Boolean(authData.hasPasskeys);
    turnstileVerified = Boolean(authData.turnstileVerified);
    isLoggedIn = Boolean(authData.authenticated);
    role = authData.role || null;
    currentUsername = authData.username || null;
    currentHasPassword = Boolean(authData.hasPassword);
    if (config && authData.registrationEnabled !== undefined) {
      config.registrationEnabled = authData.registrationEnabled;
    }
    updateTopbar();
    return authData;
  }
  async function bootstrap() {
    try {
      var res = await fetch('/api/config');
      if (!res.ok) { setTimeout(bootstrap, 1000); return; }
      config = await res.json();
      els.instanceInfo.textContent = config.instance
        ? (config.account ? '@' + config.account + ' · ' + config.instance : config.instance)
        : 'Mastodon 归档搜索';
      var authData = await refreshAuthStatus();
      var params = new URLSearchParams(window.location.search);
      var authError = params.get('auth_error');
      if (authError) {
        openLoginFlow();
        setBanner(els.authError, els.authErrorText, authError, 'error');
        if (isPublicSearch()) await loadStatuses({ reset: true });
      } else if (isPublicSearch() || authData.authenticated) {
        showStep('stepSearch');
        await loadStatuses({ reset: true });
      } else {
        openLoginFlow();
      }
      if (authData.authenticated && params.has('login')) {
        window.history.replaceState({}, '', window.location.pathname);
      }
    } catch (e) {
      setTimeout(bootstrap, 1000);
    }
  }

  // ---- Search & Latest Feed ----
  async function loadStatuses(opts) {
    var reset = Boolean(opts && opts.reset);
    if (reset) {
      if (searchAbortController) searchAbortController.abort();
      searchAbortController = new AbortController();
    }
    var signal = searchAbortController ? searchAbortController.signal : undefined;
    var q = els.searchInput.value.trim();
    if (reset) {
      currentQuery = q;
      currentCursor = null;
      currentItems = [];
      els.resultsFeed.replaceChildren();
      els.resultsFeed.hidden = true;
      els.emptyState.hidden = true;
      els.loadMoreWrap.hidden = true;
      els.loadingInitial.hidden = false;
      els.feedSummary.textContent = q ? '正在搜索…' : '正在加载最新嘟文…';
    } else {
      els.loadMoreBtn.disabled = true;
      els.loadMoreBtn.textContent = '加载中…';
    }
    els.clearSearchBtn.hidden = !currentQuery;
    try {
      var params = new URLSearchParams();
      if (currentQuery) params.set('q', currentQuery);
      params.set('limit', String(PAGE_SIZE));
      if (!reset && currentCursor) params.set('cursor', currentCursor);
      var res = await fetch('/api/search?' + params.toString(), { signal: signal });
      if (!res.ok) {
        var errData = await res.json().catch(function () { return {}; });
        if (res.status === 401 && errData.code === 'LOGIN_REQUIRED') {
          els.loadingInitial.hidden = true;
          showStep('stepAuth');
          openLoginFlow();
          if (errData.error) setBanner(els.authError, els.authErrorText, errData.error, 'info');
          return;
        }
        showFeedError(errData.error || '读取嘟文失败');
        return;
      }
      var data = await res.json();
      var items = Array.isArray(data.items) ? data.items : [];
      if (data.total !== null && data.total !== undefined) currentTotal = Number(data.total || 0);
      currentItems = reset ? items : currentItems.concat(items);
      currentCursor = data.nextCursor || null;
      renderFeed(items, Boolean(data.hasMore), reset);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      showFeedError('网络异常：' + err.message);
    } finally {
      els.loadingInitial.hidden = true;
      els.loadMoreBtn.disabled = false;
      els.loadMoreBtn.textContent = '加载更多';
    }
  }
  function showFeedError(msg) {
    els.resultsFeed.hidden = true;
    els.loadMoreWrap.hidden = true;
    els.emptyState.textContent = msg;
    els.emptyState.hidden = false;
    els.feedSummary.textContent = '加载失败';
  }
  function decodeEntitiesToText(raw) {
    if (!raw) return '';
    if (raw.indexOf('&') === -1 && raw.indexOf('<') === -1) return raw;
    var doc = new DOMParser().parseFromString(raw, 'text/html');
    return doc.body.textContent || '';
  }
  function appendHighlightedText(parent, text, query) {
    if (!query) { parent.textContent = text; return; }
    var lowerText = text.toLowerCase();
    var lowerQuery = query.toLowerCase();
    var pos = 0;
    var idx = lowerText.indexOf(lowerQuery, pos);
    if (idx === -1) { parent.textContent = text; return; }
    var frag = document.createDocumentFragment();
    while (idx !== -1) {
      if (idx > pos) frag.appendChild(document.createTextNode(text.slice(pos, idx)));
      var mark = document.createElement('mark');
      mark.textContent = text.slice(idx, idx + query.length);
      frag.appendChild(mark);
      pos = idx + query.length;
      idx = lowerText.indexOf(lowerQuery, pos);
    }
    if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
    parent.replaceChildren(frag);
  }
  function formatRelativeTime(iso) {
    var ts = new Date(iso).getTime();
    if (Number.isNaN(ts)) return '';
    var diff = Date.now() - ts;
    var m = Math.floor(diff / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return m + ' 分钟前';
    var h = Math.floor(m / 60);
    if (h < 24) return h + ' 小时前';
    var d = Math.floor(h / 24);
    if (d < 7) return d + ' 天前';
    if (d < 31) return Math.floor(d / 7) + ' 周前';
    if (d < 365) return Math.floor(d / 30) + ' 个月前';
    return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ts));
  }
  function formatFullTime(iso) {
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    }).format(d);
  }
  function createFallbackAvatarUri(name) {
    var ch = (name || '?').trim().charAt(0).toUpperCase() || '?';
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36">' +
      '<rect width="36" height="36" rx="8" fill="#364fc7"/>' +
      '<text x="18" y="23" text-anchor="middle" fill="#ffffff" font-size="16" font-weight="600" font-family="sans-serif">' +
      ch.replace(/[<>&"]/g, '') + '</text></svg>';
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  }
  function createStatusNode(item) {
    var article = document.createElement('article');
    article.className = 'status-item';
    var head = document.createElement('div');
    head.className = 'status-head';
    var displayName = item.account && item.account.displayName ? item.account.displayName
      : (item.account && item.account.username ? item.account.username : '未知用户');
    var handle = item.account && item.account.username ? '@' + item.account.username : '';
    var avatar = document.createElement('img');
    avatar.className = 'status-avatar';
    avatar.width = 36;
    avatar.height = 36;
    avatar.alt = '';
    avatar.loading = 'lazy';
    avatar.decoding = 'async';
    avatar.referrerPolicy = 'no-referrer';
    avatar.src = (item.account && item.account.avatar) ? item.account.avatar : createFallbackAvatarUri(displayName);
    head.appendChild(avatar);
    var author = document.createElement('div');
    author.className = 'status-author';
    var authorRow = document.createElement('div');
    authorRow.className = 'status-author-row';
    var nameSpan = document.createElement('span');
    nameSpan.className = 'status-display-name';
    nameSpan.textContent = displayName;
    authorRow.appendChild(nameSpan);
    if (item.inReplyToId) {
      var replyBadge = document.createElement('span');
      replyBadge.className = 'reply-badge';
      replyBadge.textContent = '回复';
      authorRow.appendChild(replyBadge);
    }
    author.appendChild(authorRow);
    if (handle) {
      var handleDiv = document.createElement('div');
      handleDiv.className = 'status-handle';
      handleDiv.textContent = handle;
      author.appendChild(handleDiv);
    }
    head.appendChild(author);
    if (item.statusUrl) {
      var timeLink = document.createElement('a');
      timeLink.className = 'status-time-link';
      timeLink.href = item.statusUrl;
      timeLink.target = '_blank';
      timeLink.rel = 'noopener noreferrer';
      timeLink.title = formatFullTime(item.rawDate);
      var timeEl = document.createElement('time');
      timeEl.dateTime = item.rawDate || '';
      timeEl.textContent = formatRelativeTime(item.rawDate);
      timeLink.appendChild(timeEl);
      var extIcon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      extIcon.setAttribute('width', '12');
      extIcon.setAttribute('height', '12');
      extIcon.setAttribute('viewBox', '0 0 24 24');
      extIcon.setAttribute('fill', 'none');
      extIcon.setAttribute('stroke', 'currentColor');
      extIcon.setAttribute('stroke-width', '2');
      extIcon.setAttribute('aria-hidden', 'true');
      var extPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      extPath.setAttribute('d', 'M14 3h7v7M10 14 21 3M18 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5');
      extIcon.appendChild(extPath);
      timeLink.appendChild(extIcon);
      head.appendChild(timeLink);
    } else {
      var timePlain = document.createElement('time');
      timePlain.className = 'status-time-link';
      timePlain.dateTime = item.rawDate || '';
      timePlain.textContent = formatRelativeTime(item.rawDate);
      head.appendChild(timePlain);
    }
    article.appendChild(head);
    var contentDiv = document.createElement('div');
    contentDiv.className = 'status-content';
    var plainText = decodeEntitiesToText(item.content || '');
    if (item.sensitive && item.spoilerText) {
      var spoiler = document.createElement('div');
      spoiler.className = 'status-spoiler';
      spoiler.textContent = '内容警告：' + item.spoilerText;
      article.appendChild(spoiler);
      contentDiv.textContent = plainText;
    } else {
      appendHighlightedText(contentDiv, plainText, currentQuery);
    }
    article.appendChild(contentDiv);
    if (Array.isArray(item.tags) && item.tags.length > 0) {
      var tagsWrap = document.createElement('div');
      tagsWrap.className = 'status-tags';
      item.tags.forEach(function (tag) {
        var tagBtn = document.createElement('button');
        tagBtn.type = 'button';
        tagBtn.className = 'tag-chip';
        tagBtn.textContent = '#' + tag;
        tagBtn.addEventListener('click', function () {
          els.searchInput.value = tag;
          loadStatuses({ reset: true });
        });
        tagsWrap.appendChild(tagBtn);
      });
      article.appendChild(tagsWrap);
    }
    return article;
  }
  function renderFeed(items, hasMore, reset) {
    if (reset) {
      if (!currentItems.length) {
        els.resultsFeed.replaceChildren();
        els.resultsFeed.hidden = true;
        els.loadMoreWrap.hidden = true;
        els.emptyState.textContent = currentQuery
          ? '没有找到包含「' + currentQuery + '」的嘟文'
          : '暂无已归档的嘟文';
        els.emptyState.hidden = false;
        els.feedSummary.textContent = currentQuery
          ? '搜索「' + currentQuery + '」· 0 条结果'
          : '最新嘟文 · 0 条';
        return;
      }
      els.resultsFeed.replaceChildren();
    }
    els.emptyState.hidden = true;
    els.feedSummary.textContent = currentQuery
      ? '搜索「' + currentQuery + '」· 已显示 ' + currentItems.length + (currentTotal ? ' / ' + currentTotal : '') + ' 条'
      : '最新嘟文 · 已显示 ' + currentItems.length + (currentTotal ? ' / ' + currentTotal : '') + ' 条';
    var nodes = items.map(createStatusNode);
    var frag = document.createDocumentFragment();
    nodes.forEach(function (node) { frag.appendChild(node); });
    els.resultsFeed.appendChild(frag);
    els.resultsFeed.hidden = false;
    els.loadMoreWrap.hidden = !hasMore;
  }

  els.searchForm.addEventListener('submit', function (e) {
    e.preventDefault();
    clearTimeout(searchTimeout);
    loadStatuses({ reset: true });
  });
  els.searchInput.addEventListener('compositionstart', function () { isComposing = true; });
  els.searchInput.addEventListener('compositionend', function () {
    isComposing = false;
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(function () { loadStatuses({ reset: true }); }, 300);
  });
  els.searchInput.addEventListener('input', function () {
    if (isComposing) return;
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(function () { loadStatuses({ reset: true }); }, 320);
  });
  els.clearSearchBtn.addEventListener('click', function () {
    els.searchInput.value = '';
    loadStatuses({ reset: true });
    els.searchInput.focus();
  });
  els.loadMoreBtn.addEventListener('click', function () { loadStatuses({ reset: false }); });

  // ---- PassKey Management Dialog ----
  function formatEpoch(ms) {
    if (!ms) return '未使用';
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    }).format(new Date(ms));
  }
  async function loadPasskeysPanel(syncSignal) {
    try {
      var res = await fetch('/api/passkeys');
      if (res.status === 401) {
        els.passkeyDialog.close();
        isLoggedIn = false;
        role = null;
        updateTopbar();
        showStep('stepSearch');
        return;
      }
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, data.error || '加载 PassKey 列表失败', 'error');
        return;
      }
      var list = Array.isArray(data.credentials) ? data.credentials : [];
      hasPasskeys = list.length > 0;
      renderPasskeyList(list);
      if (syncSignal) await syncAcceptedCredentialsSafe(data.rpId, data.userId, list);
    } catch (e) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '无法连接服务器读取 PassKey', 'error');
    }
  }
  function renderPasskeyList(credentials) {
    if (!credentials.length) {
      els.passkeyList.replaceChildren();
      els.passkeyEmpty.hidden = false;
      return;
    }
    els.passkeyEmpty.hidden = true;
    var rows = credentials.map(function (cred) {
      var li = document.createElement('li');
      li.className = 'passkey-row';
      var main = document.createElement('div');
      main.className = 'passkey-row-main';
      var info = document.createElement('div');
      info.className = 'passkey-info';
      var iconBox = document.createElement('div');
      iconBox.className = 'passkey-icon';
      iconBox.setAttribute('aria-hidden', 'true');
      var keySvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      keySvg.setAttribute('width', '16');
      keySvg.setAttribute('height', '16');
      keySvg.setAttribute('viewBox', '0 0 24 24');
      keySvg.setAttribute('fill', 'none');
      keySvg.setAttribute('stroke', 'currentColor');
      keySvg.setAttribute('stroke-width', '1.8');
      keySvg.setAttribute('stroke-linecap', 'round');
      keySvg.setAttribute('stroke-linejoin', 'round');
      var p1 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p1.setAttribute('d', 'm15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4');
      var p2 = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p2.setAttribute('d', 'm21 2-9.6 9.6');
      var c1 = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c1.setAttribute('cx', '7.5');
      c1.setAttribute('cy', '15.5');
      c1.setAttribute('r', '5.5');
      keySvg.appendChild(p1);
      keySvg.appendChild(p2);
      keySvg.appendChild(c1);
      iconBox.appendChild(keySvg);
      info.appendChild(iconBox);
      var textCol = document.createElement('div');
      var nameEl = document.createElement('div');
      nameEl.className = 'passkey-name';
      nameEl.textContent = cred.name || cred.providerName || 'PassKey';
      textCol.appendChild(nameEl);
      var metaParts = [];
      if (cred.providerName) metaParts.push('提供方：' + cred.providerName);
      metaParts.push(cred.backedUp ? '云端同步' : (cred.deviceType === 'multiDevice' ? '多设备' : '本机密钥'));
      metaParts.push('创建于 ' + formatEpoch(cred.registeredAt));
      metaParts.push('最近使用：' + (cred.lastUsedAt ? formatEpoch(cred.lastUsedAt) : '尚未使用'));
      var metaEl = document.createElement('div');
      metaEl.className = 'passkey-meta';
      metaEl.textContent = metaParts.join(' · ');
      textCol.appendChild(metaEl);
      info.appendChild(textCol);
      main.appendChild(info);
      var actions = document.createElement('div');
      actions.className = 'passkey-actions';
      var renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'ghost-btn btn-sm';
      renameBtn.textContent = '重命名';
      var deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'btn btn-danger-ghost';
      deleteBtn.textContent = '删除';
      actions.appendChild(renameBtn);
      actions.appendChild(deleteBtn);
      main.appendChild(actions);
      li.appendChild(main);
      var renameForm = document.createElement('form');
      renameForm.className = 'passkey-rename-form';
      renameForm.hidden = true;
      var renameInput = document.createElement('input');
      renameInput.type = 'text';
      renameInput.className = 'input';
      renameInput.maxLength = 64;
      renameInput.value = cred.name || '';
      renameInput.required = true;
      renameInput.setAttribute('aria-label', '新通行密钥名称');
      var saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'btn btn-primary btn-sm';
      saveBtn.textContent = '保存';
      var cancelRenameBtn = document.createElement('button');
      cancelRenameBtn.type = 'button';
      cancelRenameBtn.className = 'ghost-btn btn-sm';
      cancelRenameBtn.textContent = '取消';
      renameForm.appendChild(renameInput);
      renameForm.appendChild(saveBtn);
      renameForm.appendChild(cancelRenameBtn);
      li.appendChild(renameForm);
      renameBtn.addEventListener('click', function () {
        main.hidden = true;
        renameForm.hidden = false;
        renameInput.focus();
        renameInput.select();
      });
      cancelRenameBtn.addEventListener('click', function () {
        renameForm.hidden = true;
        main.hidden = false;
        renameInput.value = cred.name || '';
      });
      renameForm.addEventListener('submit', async function (e) {
        e.preventDefault();
        var newName = renameInput.value.trim();
        if (!newName) return;
        saveBtn.disabled = true;
        try {
          var res = await fetch('/api/passkeys/' + encodeURIComponent(cred.id), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: newName })
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok) {
            setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, data.error || '重命名失败', 'error');
            return;
          }
          setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '已更新通行密钥名称', 'ok');
          await loadPasskeysPanel(false);
        } finally {
          saveBtn.disabled = false;
        }
      });
      var armedDelete = false;
      var deleteTimer = null;
      deleteBtn.addEventListener('click', async function () {
        if (!armedDelete) {
          armedDelete = true;
          deleteBtn.textContent = '确认删除？';
          deleteTimer = setTimeout(function () {
            armedDelete = false;
            deleteBtn.textContent = '删除';
          }, 3000);
          return;
        }
        clearTimeout(deleteTimer);
        deleteBtn.disabled = true;
        try {
          var res = await fetch('/api/passkeys/' + encodeURIComponent(cred.id), { method: 'DELETE' });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok) {
            setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, data.error || '删除失败', 'error');
            return;
          }
          setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '已删除通行密钥', 'ok');
          await loadPasskeysPanel(true);
        } finally {
          deleteBtn.disabled = false;
        }
      });
      return li;
    });
    els.passkeyList.replaceChildren(...rows);
  }
  function renderIdentityList(identities, defaults, syncUsage) {
    els.accountIdentities.replaceChildren();
    var defaultsObj = defaults || { syncReblogs: false, syncReplies: true };
    var usage = syncUsage || null;
    function formatCount(value) {
      return Number(value || 0).toLocaleString('zh-CN');
    }
    if (els.syncDefaultsHint) {
      els.syncDefaultsHint.textContent = 'Cloudflare 默认：reblog ' + (defaultsObj.syncReblogs ? '同步' : '不同步') +
        ' · reply ' + (defaultsObj.syncReplies ? '同步' : '不同步') +
        '；以下选项按绑定账号单独覆盖。';
    }
    if (usage) {
      var usageBox = document.createElement('div');
      usageBox.className = 'sync-usage-box';
      var usageTitle = document.createElement('div');
      usageTitle.className = 'sync-usage-title';
      usageTitle.textContent = '今日 D1 写入额度（UTC ' + usage.date + '）';
      var usageText = document.createElement('div');
      usageText.className = 'sync-usage-text';
      usageText.textContent = '已用 ' + formatCount(usage.rowsWritten) + ' / ' + formatCount(usage.budget) +
        ' 行，剩余 ' + formatCount(usage.remaining) + ' 行（约 ' + formatCount(usage.estimatedStatuses) + ' 条新嘟文）';
      var usageBar = document.createElement('div');
      usageBar.className = 'sync-usage-bar';
      var usageFill = document.createElement('span');
      var pct = usage.budget > 0 ? Math.min(100, Math.round((usage.rowsWritten / usage.budget) * 100)) : 100;
      usageFill.style.width = pct + '%';
      if (pct >= 90) usageFill.className = 'danger';
      usageBar.appendChild(usageFill);
      usageBox.appendChild(usageTitle);
      usageBox.appendChild(usageText);
      usageBox.appendChild(usageBar);
      els.accountIdentities.appendChild(usageBox);
    }
    if (!identities.length) {
      var empty = document.createElement('div');
      empty.className = 'identity-empty';
      empty.textContent = '暂无绑定的 Mastodon 账号';
      els.accountIdentities.appendChild(empty);
      return;
    }
    identities.forEach(function (id) {
      var card = document.createElement('div');
      card.className = 'identity-card';
      var top = document.createElement('div');
      top.className = 'identity-top';
      var main = document.createElement('div');
      main.className = 'identity-main';
      var acctEl = document.createElement('div');
      acctEl.className = 'identity-acct';
      acctEl.textContent = '@' + (id.acct || id.username) + '@' + id.instance;
      var metaEl = document.createElement('div');
      metaEl.className = 'identity-meta';
      metaEl.textContent = (id.lastSyncAt ? '最近同步 ' + formatEpoch(id.lastSyncAt) : '尚未同步') +
        (id.syncOptionsOverridden ? ' · 已自定义同步选项' : '') +
        (id.activeJob ? ' · 导入暂停（已导入 ' + formatCount(id.activeJob.imported) + ' 条）' : '');
      main.appendChild(acctEl);
      main.appendChild(metaEl);

      var statusEl = document.createElement('span');
      statusEl.className = 'identity-status';
      if (!id.indexable) {
        statusEl.classList.add('warn');
        statusEl.textContent = '未开启索引';
      } else if (!id.syncAvailable) {
        statusEl.classList.add('warn');
        statusEl.textContent = '需重新授权';
      } else if (id.activeJob) {
        statusEl.classList.add('info');
        statusEl.textContent = '导入暂停';
      } else if (id.historyComplete) {
        statusEl.classList.add('ok');
        statusEl.textContent = '同步完成';
      } else if (id.lastSyncAt) {
        statusEl.classList.add('info');
        statusEl.textContent = '已同步';
      } else {
        statusEl.textContent = '待同步';
      }

      var actionsEl = document.createElement('div');
      actionsEl.className = 'identity-actions';
      actionsEl.appendChild(statusEl);
      var syncBtn = null;
      var syncPanel = document.createElement('div');
      syncPanel.className = 'identity-sync-panel';
      syncPanel.hidden = true;
      if (id.syncAvailable && id.indexable) {
        syncBtn = document.createElement('button');
        syncBtn.type = 'button';
        syncBtn.className = 'btn btn-secondary btn-sm identity-sync-btn';
        syncBtn.textContent = '同步历史嘟文';
        actionsEl.appendChild(syncBtn);

        var warningEl = document.createElement('div');
        warningEl.className = 'sync-warning';
        warningEl.setAttribute('role', 'alert');
        warningEl.textContent = '注意：同步会调用 Mastodon API 并写入 D1。嘟文较多时可能影响搜索等其他功能的正常使用，请确认后再继续。';
        syncPanel.appendChild(warningEl);

        var strategyField = document.createElement('label');
        strategyField.className = 'sync-field sync-strategy-field';
        var strategyLabel = document.createElement('span');
        strategyLabel.className = 'field-label';
        strategyLabel.textContent = '导入策略';
        var modeSelect = document.createElement('select');
        modeSelect.className = 'input';
        [
          { value: 'budget', label: '每日安全额度（推荐）' },
          { value: 'count', label: '只按条数' },
          { value: 'history', label: '完整历史（按历史游标）' }
        ].forEach(function (opt) {
          var option = document.createElement('option');
          option.value = opt.value;
          option.textContent = opt.label;
          modeSelect.appendChild(option);
        });
        strategyField.appendChild(strategyLabel);
        strategyField.appendChild(modeSelect);
        syncPanel.appendChild(strategyField);

        var usageNote = document.createElement('p');
        usageNote.className = 'sync-usage-note';
        if (usage) {
          usageNote.textContent = '今日写入 ' + formatCount(usage.rowsWritten) + ' / ' + formatCount(usage.budget) +
            ' 行，剩余 ' + formatCount(usage.remaining) + ' 行' +
            (Number(usage.remaining) <= 0 ? '；今日额度已用完，UTC 00:00（北京时间 08:00）后重置。' : '。');
          if (Number(usage.remaining) <= 0) usageNote.classList.add('error');
        } else {
          usageNote.hidden = true;
        }
        syncPanel.appendChild(usageNote);

        var jobBox = document.createElement('div');
        jobBox.className = 'sync-job';
        var jobText = document.createElement('div');
        jobText.className = 'sync-job-text';
        var resumeLabel = document.createElement('label');
        resumeLabel.className = 'identity-option sync-resume-option';
        var resumeInput = document.createElement('input');
        resumeInput.type = 'checkbox';
        resumeInput.checked = true;
        resumeLabel.appendChild(resumeInput);
        resumeLabel.appendChild(document.createTextNode('从上次进度继续'));
        jobBox.appendChild(jobText);
        jobBox.appendChild(resumeLabel);
        syncPanel.appendChild(jobBox);

        var fieldsEl = document.createElement('div');
        fieldsEl.className = 'sync-fields';
        function addField(labelText, inputEl) {
          var fieldLabel = document.createElement('label');
          fieldLabel.className = 'sync-field';
          var text = document.createElement('span');
          text.className = 'field-label';
          text.textContent = labelText;
          fieldLabel.appendChild(text);
          fieldLabel.appendChild(inputEl);
          fieldsEl.appendChild(fieldLabel);
        }
        var fromInput = document.createElement('input');
        fromInput.type = 'date';
        fromInput.className = 'input';
        addField('开始日期（可选）', fromInput);
        var toInput = document.createElement('input');
        toInput.type = 'date';
        toInput.className = 'input';
        addField('结束日期（可选）', toInput);
        var limitInput = document.createElement('input');
        limitInput.type = 'number';
        limitInput.className = 'input';
        limitInput.min = '1';
        limitInput.max = '2000';
        addField('本次同步条数（可选）', limitInput);
        syncPanel.appendChild(fieldsEl);

        var hintEl = document.createElement('p');
        hintEl.className = 'settings-hint';
        syncPanel.appendChild(hintEl);

        function isResumingJob() {
          return modeSelect.value === 'budget' && Boolean(id.activeJob) && resumeInput.checked;
        }
        function updateModeUi() {
          var mode = modeSelect.value;
          var isHistory = mode === 'history';
          fieldsEl.hidden = isHistory;
          limitInput.max = mode === 'budget' ? '2000' : '500';
          limitInput.placeholder = mode === 'budget' ? '留空按每日额度' : '留空默认 500';
          jobBox.hidden = !(mode === 'budget' && id.activeJob);
          if (id.activeJob) {
            jobText.textContent = '上次进度：已导入 ' + formatCount(id.activeJob.imported) +
              ' 条，更新 ' + formatCount(id.activeJob.updated) +
              ' 条，跳过 ' + formatCount(id.activeJob.skipped) +
              ' 条' + (id.activeJob.toDate ? '（至 ' + id.activeJob.toDate + '）' : '') + '。';
          }
          var resuming = isResumingJob();
          fromInput.disabled = resuming;
          toInput.disabled = resuming;
          limitInput.disabled = resuming;
          if (isHistory) {
            hintEl.textContent = '按历史游标继续同步；已存在且未编辑的嘟文不会重复写入。';
          } else if (mode === 'budget') {
            hintEl.textContent = '日期按 UTC 自然日计算；跳过未变化嘟文，只有 edited_at 变化才更新；今日写入额度用完会自动暂停，下次从游标继续。';
          } else {
            hintEl.textContent = '日期按 UTC 自然日计算；指定日期时最多同步 500 条；已存在且未编辑的嘟文不会重复写入。';
          }
        }
        modeSelect.addEventListener('change', updateModeUi);
        resumeInput.addEventListener('change', updateModeUi);
        updateModeUi();

        var panelActions = document.createElement('div');
        panelActions.className = 'settings-form-actions';
        var confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'btn btn-primary';
        confirmBtn.textContent = '确认同步历史嘟文';
        var cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-secondary';
        cancelBtn.textContent = '取消';
        panelActions.appendChild(confirmBtn);
        panelActions.appendChild(cancelBtn);
        syncPanel.appendChild(panelActions);
        var budgetExhausted = Boolean(usage && Number(usage.remaining) <= 0);
        if (budgetExhausted) confirmBtn.disabled = true;

        syncBtn.addEventListener('click', function () {
          syncPanel.hidden = false;
          syncBtn.hidden = true;
          updateModeUi();
          if (isResumingJob()) modeSelect.focus();
          else fromInput.focus();
        });
        cancelBtn.addEventListener('click', function () {
          syncPanel.hidden = true;
          syncBtn.hidden = false;
          modeSelect.value = 'budget';
          resumeInput.checked = true;
          fromInput.value = '';
          toInput.value = '';
          limitInput.value = '';
          updateModeUi();
          setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '');
        });
        confirmBtn.addEventListener('click', async function () {
          var mode = modeSelect.value;
          var resuming = isResumingJob();
          var fromDate = fromInput.value.trim();
          var toDate = toInput.value.trim();
          var limitValue = limitInput.value.trim();
          if (mode !== 'history' && !resuming) {
            if (fromDate && toDate && fromDate > toDate) {
              setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '开始日期不能晚于结束日期', 'error');
              return;
            }
            if (limitValue) {
              var parsedLimit = Number(limitValue);
              var maxAllowed = mode === 'budget' ? 2000 : 500;
              if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > maxAllowed) {
                setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '同步条数需为 1-' + maxAllowed + ' 的整数', 'error');
                return;
              }
            }
          }
          confirmBtn.disabled = true;
          cancelBtn.disabled = true;
          confirmBtn.textContent = '同步中…';
          var payload = { mode: mode };
          if (mode === 'budget') {
            if (resuming) {
              payload.resume = true;
              payload.restart = false;
            } else {
              payload.resume = false;
              payload.restart = Boolean(id.activeJob);
            }
          }
          if (mode !== 'history' && !resuming) {
            if (fromDate) payload.from_date = fromDate;
            if (toDate) payload.to_date = toDate;
            if (limitValue) payload.limit = Number(limitValue);
          }
          try {
            var syncRes = await fetch('/api/auth/identities/' + encodeURIComponent(id.id) + '/sync', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload)
            });
            var syncData = await syncRes.json().catch(function () { return {}; });
            if (!syncRes.ok) {
              var errMessage = syncData.error || '同步历史嘟文失败';
              if (syncData.detail) errMessage += '：' + syncData.detail;
              setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, errMessage, 'error');
              return;
            }
            var parts = [];
            if (syncData.inserted) parts.push('新增 ' + syncData.inserted + ' 条');
            if (syncData.updated) parts.push('更新 ' + syncData.updated + ' 条');
            if (syncData.skipped) parts.push('跳过 ' + syncData.skipped + ' 条');
            var message = (parts.length ? parts.join('，') : '已同步 0 条') + '，写入 ' + (syncData.rowsWritten || 0) + ' 行';
            if (syncData.jobStatus === 'completed' && syncData.mode === 'budget') {
              message += '；导入任务已完成';
            } else if (syncData.budgetReached) {
              message += '；今日额度已用完，明天可继续';
            } else if (syncData.jobStatus === 'paused' && syncData.reachedLimit) {
              message += '；本次达到条数上限，可继续上次进度';
            } else if (syncData.jobStatus === 'paused' && syncData.truncated) {
              message += '；达到扫描页数上限，可继续上次进度';
            } else if (syncData.truncated) {
              message += '；达到扫描上限，请缩小日期范围或分批同步';
            } else if (syncData.reachedLimit) {
              message += '；已达到指定条数';
            }
            setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, message, 'ok');
            await loadAccountPanel();
            if (isPublicSearch()) await loadStatuses({ reset: true });
          } catch (e) {
            setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '网络错误，请稍后重试', 'error');
          } finally {
            confirmBtn.disabled = budgetExhausted;
            cancelBtn.disabled = false;
            confirmBtn.textContent = '确认同步历史嘟文';
          }
        });
      }
      top.appendChild(main);
      top.appendChild(actionsEl);
      card.appendChild(top);

      var optionsEl = document.createElement('div');
      optionsEl.className = 'identity-options';
      var reblogLabel = document.createElement('label');
      reblogLabel.className = 'identity-option';
      var reblogInput = document.createElement('input');
      reblogInput.type = 'checkbox';
      reblogInput.checked = Boolean(id.syncReblogs);
      reblogLabel.appendChild(reblogInput);
      reblogLabel.appendChild(document.createTextNode('同步 reblog'));
      var replyLabel = document.createElement('label');
      replyLabel.className = 'identity-option';
      var replyInput = document.createElement('input');
      replyInput.type = 'checkbox';
      replyInput.checked = Boolean(id.syncReplies);
      replyLabel.appendChild(replyInput);
      replyLabel.appendChild(document.createTextNode('同步 reply'));
      async function saveSyncOptions() {
        reblogInput.disabled = true;
        replyInput.disabled = true;
        var desired = { sync_reblogs: reblogInput.checked, sync_replies: replyInput.checked };
        try {
          var optRes = await fetch('/api/auth/identities/' + encodeURIComponent(id.id) + '/sync-options', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(desired)
          });
          var optData = await optRes.json().catch(function () { return {}; });
          if (!optRes.ok) {
            reblogInput.checked = Boolean(id.syncReblogs);
            replyInput.checked = Boolean(id.syncReplies);
            setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, optData.error || '保存同步选项失败', 'error');
            return;
          }
          id.syncReblogs = desired.sync_reblogs;
          id.syncReplies = desired.sync_replies;
          setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '同步选项已更新', 'ok');
          await loadAccountPanel();
        } catch (e) {
          reblogInput.checked = Boolean(id.syncReblogs);
          replyInput.checked = Boolean(id.syncReplies);
          setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '网络错误，请稍后重试', 'error');
        } finally {
          reblogInput.disabled = false;
          replyInput.disabled = false;
        }
      }
      reblogInput.addEventListener('change', saveSyncOptions);
      replyInput.addEventListener('change', saveSyncOptions);
      optionsEl.appendChild(reblogLabel);
      optionsEl.appendChild(replyLabel);
      card.appendChild(optionsEl);
      if (syncBtn) card.appendChild(syncPanel);

      els.accountIdentities.appendChild(card);
    });
  }
  function setAccountAvatar(username, avatarUrl) {
    els.accountAvatar.replaceChildren();
    if (avatarUrl) {
      var img = document.createElement('img');
      img.src = avatarUrl;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.loading = 'lazy';
      els.accountAvatar.appendChild(img);
    } else {
      els.accountAvatar.textContent = (username || '?').charAt(0).toUpperCase() || '?';
    }
  }
  async function loadAccountPanel() {
    try {
      var authData = await refreshAuthStatus();
      var username = authData.username || '未登录';
      els.accountUsername.textContent = username;
      els.accountHandle.textContent = authData.username ? '@' + authData.username : '';
      setAccountAvatar(username, null);
      els.accountRole.textContent = authData.role === 'admin' ? '管理员' : (authData.role === 'user' ? '用户' : '');
      els.accountRole.hidden = !authData.role;
      els.usernameForm.hidden = true;
      els.startUsernameEditBtn.hidden = false;
      els.usernameChangeInput.value = authData.username || '';
      els.usernamePasswordField.hidden = !authData.hasPassword;
      els.usernameCurrentPassword.value = '';
      els.passwordForm.hidden = true;
      els.startPasswordEditBtn.hidden = false;
      els.currentPasswordField.hidden = !authData.hasPassword;
      els.currentPasswordInput.value = '';
      els.newPasswordInput.value = '';
      els.linkMastodonBtn.hidden = !(config && config.mastodonLoginEnabled);
      var twoFactorOn = Boolean(authData.twoFactorEnabled);
      els.twoFactorStatus.textContent = twoFactorOn ? '已启用' : '未启用';
      els.twoFactorStatus.className = 'identity-status ' + (twoFactorOn ? 'ok' : '');
      els.startTwoFactorBtn.hidden = twoFactorOn;
      els.startDisableTwoFactorBtn.hidden = !twoFactorOn;
      els.twoFactorEnabledBox.hidden = true;
      els.twoFactorSetup.hidden = true;
      els.twoFactorQr.hidden = true;
      els.twoFactorQr.replaceChildren();
      els.twoFactorRecoveryBox.hidden = true;
      els.twoFactorDisablePasswordField.hidden = !authData.hasPassword;
      els.twoFactorDisablePassword.value = '';
      els.twoFactorDisableCode.value = '';
      els.createPasskeyForm.hidden = true;
      els.startAddPasskeyBtn.hidden = false;
      els.passkeyNameInput.value = '';
      var res = await fetch('/api/auth/identities');
      if (!res.ok) return;
      var data = await res.json().catch(function () { return {}; });
      var identities = Array.isArray(data.identities) ? data.identities : [];
      var boundAvatar = identities.find(function (id) { return id.avatar; });
      if (boundAvatar) setAccountAvatar(username, boundAvatar.avatar);
      renderIdentityList(
        identities,
        data.defaults || { syncReblogs: false, syncReplies: true },
        data.syncUsage || null
      );
    } catch (e) {}
  }
  els.startUsernameEditBtn.addEventListener('click', function () {
    els.startUsernameEditBtn.hidden = true;
    els.usernameForm.hidden = false;
    els.usernameChangeInput.value = currentUsername || '';
    els.usernameCurrentPassword.value = '';
    els.usernameChangeInput.focus();
    els.usernameChangeInput.select();
  });
  els.cancelUsernameBtn.addEventListener('click', function () {
    els.usernameForm.hidden = true;
    els.startUsernameEditBtn.hidden = false;
    els.usernameChangeInput.value = currentUsername || '';
    els.usernameCurrentPassword.value = '';
    setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '');
  });
  els.startPasswordEditBtn.addEventListener('click', function () {
    els.startPasswordEditBtn.hidden = true;
    els.passwordForm.hidden = false;
    els.currentPasswordInput.value = '';
    els.newPasswordInput.value = '';
    (currentHasPassword ? els.currentPasswordInput : els.newPasswordInput).focus();
  });
  els.cancelPasswordBtn.addEventListener('click', function () {
    els.passwordForm.hidden = true;
    els.startPasswordEditBtn.hidden = false;
    els.currentPasswordInput.value = '';
    els.newPasswordInput.value = '';
    setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '');
  });

  els.usernameForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    var newUsername = els.usernameChangeInput.value.trim();
    if (!newUsername) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '请输入新账号名', 'error');
      return;
    }
    els.setUsernameBtn.disabled = true;
    try {
      var res = await fetch('/api/auth/username', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: newUsername,
          current_password: els.usernameCurrentPassword.value
        })
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, data.error || '修改账号名失败', 'error');
        return;
      }
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '账号名已更新', 'ok');
      await loadAccountPanel();
    } catch (err) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '网络错误，请稍后重试', 'error');
    } finally {
      els.setUsernameBtn.disabled = false;
    }
  });

  els.startTwoFactorBtn.addEventListener('click', async function () {
    els.startTwoFactorBtn.disabled = true;
    try {
      var res = await fetch('/api/auth/2fa/setup', { method: 'POST' });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, data.error || '初始化两步验证失败', 'error');
        return;
      }
      els.twoFactorSecret.textContent = data.secret || '';
      els.twoFactorUri.textContent = data.otpauthUri || '';
      els.twoFactorQr.replaceChildren();
      if (window.qrcode && data.otpauthUri) {
        try {
          var qr = window.qrcode(0, 'M');
          qr.addData(data.otpauthUri);
          qr.make();
          var qrImg = document.createElement('img');
          qrImg.src = qr.createDataURL(4, 8);
          qrImg.width = 172;
          qrImg.height = 172;
          qrImg.alt = '两步验证二维码';
          els.twoFactorQr.appendChild(qrImg);
          els.twoFactorQr.hidden = false;
        } catch (qrErr) {
          els.twoFactorQr.hidden = true;
        }
      } else {
        els.twoFactorQr.hidden = true;
      }
      els.twoFactorSetup.hidden = false;
      els.startTwoFactorBtn.hidden = true;
      els.twoFactorEnableCode.value = '';
      els.twoFactorEnableCode.focus();
    } catch (err) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '网络错误，请稍后重试', 'error');
    } finally {
      els.startTwoFactorBtn.disabled = false;
    }
  });
  els.cancelTwoFactorSetupBtn.addEventListener('click', function () {
    els.twoFactorSetup.hidden = true;
    els.twoFactorQr.hidden = true;
    els.twoFactorQr.replaceChildren();
    els.startTwoFactorBtn.hidden = false;
    els.twoFactorEnableCode.value = '';
    setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '');
  });
  els.startDisableTwoFactorBtn.addEventListener('click', function () {
    els.startDisableTwoFactorBtn.hidden = true;
    els.twoFactorEnabledBox.hidden = false;
    els.twoFactorDisablePassword.value = '';
    els.twoFactorDisableCode.value = '';
    (currentHasPassword ? els.twoFactorDisablePassword : els.twoFactorDisableCode).focus();
  });
  els.cancelDisableTwoFactorBtn.addEventListener('click', function () {
    els.twoFactorEnabledBox.hidden = true;
    els.startDisableTwoFactorBtn.hidden = false;
    els.twoFactorDisablePassword.value = '';
    els.twoFactorDisableCode.value = '';
    setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '');
  });
  els.twoFactorEnableForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    var code = els.twoFactorEnableCode.value.trim();
    if (!code) return;
    els.enableTwoFactorBtn.disabled = true;
    try {
      var res = await fetch('/api/auth/2fa/enable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code })
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, data.error || '启用两步验证失败', 'error');
        return;
      }
      var codes = Array.isArray(data.recoveryCodes) ? data.recoveryCodes : [];
      els.twoFactorRecoveryCodes.replaceChildren();
      codes.forEach(function (recoveryCode) {
        var li = document.createElement('li');
        li.textContent = recoveryCode;
        els.twoFactorRecoveryCodes.appendChild(li);
      });
      els.twoFactorSetup.hidden = true;
      els.twoFactorEnabledBox.hidden = true;
      els.twoFactorRecoveryBox.hidden = codes.length === 0;
      els.twoFactorStatus.textContent = '已启用';
      els.twoFactorStatus.className = 'identity-status ok';
      els.startTwoFactorBtn.hidden = true;
      els.startDisableTwoFactorBtn.hidden = false;
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '两步验证已启用', 'ok');
      await refreshAuthStatus();
    } catch (err) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '网络错误，请稍后重试', 'error');
    } finally {
      els.enableTwoFactorBtn.disabled = false;
    }
  });
  els.twoFactorDisableForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    var code = els.twoFactorDisableCode.value.trim();
    if (!code) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '请输入验证码或恢复码', 'error');
      return;
    }
    els.disableTwoFactorBtn.disabled = true;
    try {
      var res = await fetch('/api/auth/2fa/disable', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: els.twoFactorDisablePassword.value,
          code: code
        })
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, data.error || '关闭两步验证失败', 'error');
        return;
      }
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '两步验证已关闭', 'ok');
      await loadAccountPanel();
      await refreshAuthStatus();
    } catch (err) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '网络错误，请稍后重试', 'error');
    } finally {
      els.disableTwoFactorBtn.disabled = false;
    }
  });

  els.passwordForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    var newPassword = els.newPasswordInput.value;
    if (newPassword.length < 8) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '新密码至少 8 位', 'error');
      return;
    }
    els.setPasswordBtn.disabled = true;
    try {
      var res = await fetch('/api/auth/password', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          current_password: els.currentPasswordInput.value,
          new_password: newPassword
        })
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) {
        setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, data.error || '设置密码失败', 'error');
        return;
      }
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '密码已更新', 'ok');
      await loadAccountPanel();
    } catch (err) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '网络错误，请稍后重试', 'error');
    } finally {
      els.setPasswordBtn.disabled = false;
    }
  });
  els.startAddPasskeyBtn.addEventListener('click', async function () {
    var supported = await ensureWebAuthnReady();
    if (!supported) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '当前浏览器或非 HTTPS 环境不支持注册 PassKey', 'error');
      return;
    }
    els.startAddPasskeyBtn.hidden = true;
    els.createPasskeyForm.hidden = false;
    els.createPasskeyBtn.disabled = false;
    els.passkeyNameInput.value = '';
    els.passkeyNameInput.focus();
  });
  els.cancelAddPasskeyBtn.addEventListener('click', function () {
    els.createPasskeyForm.hidden = true;
    els.startAddPasskeyBtn.hidden = false;
    els.passkeyNameInput.value = '';
    setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '');
  });
  els.openPasskeyBtn.addEventListener('click', async function () {
    setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '');
    els.passkeyNameInput.value = '';
    var supported = await ensureWebAuthnReady();
    els.createPasskeyBtn.disabled = !supported;
    if (!supported) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '当前浏览器或非 HTTPS 环境不支持注册 PassKey', 'error');
    }
    els.passkeyDialog.showModal();
    await loadAccountPanel();
    await loadPasskeysPanel(true);
  });
  els.closePasskeyDialogBtn.addEventListener('click', function () { els.passkeyDialog.close(); });
  els.createPasskeyForm.addEventListener('submit', async function (e) {
    e.preventDefault();
    setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '');
    if (!(await ensureWebAuthnReady())) {
      setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '当前环境不支持 PassKey', 'error');
      return;
    }
    var customName = els.passkeyNameInput.value.trim();
    els.createPasskeyBtn.disabled = true;
    try {
      var optRes = await fetch('/api/passkeys/register/options', { method: 'POST' });
      if (optRes.status === 401) {
        els.passkeyDialog.close();
        return;
      }
      var optData = await optRes.json().catch(function () { return {}; });
      if (!optRes.ok) {
        setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, optData.error || '无法发起注册', 'error');
        return;
      }
      var publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(optData);
      var credential;
      try {
        credential = await navigator.credentials.create({ publicKey: publicKey });
      } catch (webauthnErr) {
        if (webauthnErr.name === 'InvalidStateError') {
          setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '该 PassKey 已经绑定过，无需重复添加', 'info');
        } else if (webauthnErr.name === 'SecurityError') {
          setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '域名安全上下文或 RP ID 不匹配', 'error');
        } else if (webauthnErr.name === 'NotAllowedError') {
          setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '已取消创建 PassKey', 'info');
        } else if (webauthnErr.name !== 'AbortError') {
          setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '创建 PassKey 失败：' + webauthnErr.message, 'error');
        }
        return;
      }
      var encodedResponse = credential.toJSON();
      try {
        var verifyRes = await fetch('/api/passkeys/register/verify', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ credential: encodedResponse, name: customName })
        });
        var verifyData = await verifyRes.json().catch(function () { return {}; });
        if (!verifyRes.ok) {
          await signalUnknownCredentialSafe(publicKey.rp && publicKey.rp.id, encodedResponse.id);
          setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, verifyData.error || '服务端校验失败', 'error');
          return;
        }
        els.passkeyNameInput.value = '';
        els.createPasskeyForm.hidden = true;
        els.startAddPasskeyBtn.hidden = false;
        setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, 'PassKey 添加成功', 'ok');
        await loadPasskeysPanel(true);
      } catch (serverErr) {
        await signalUnknownCredentialSafe(publicKey.rp && publicKey.rp.id, encodedResponse.id);
        setBanner(els.passkeyDialogStatus, els.passkeyDialogStatusText, '提交校验失败，请重试', 'error');
      }
    } finally {
      els.createPasskeyBtn.disabled = false;
    }
  });

  bootstrap();
})();
