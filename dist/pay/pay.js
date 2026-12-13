'use strict';
// Twigly payment page. The Windows app opens /pay/?payment_id=twigly-<uuid> in the system browser.
// Amount, store and channel always come from the server checkout response. The browser result of
// the payment window is never trusted: success is shown only after the server's `complete` call.
(() => {
  const API = 'https://ygovjotfqiawjidbvsya.supabase.co/functions/v1/twigly-api/v1/payments/portone/';
  const SDK_URL = 'https://cdn.portone.io/v2/browser-sdk.js';
  const PAYMENT_ID = /^twigly-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const EMAIL = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?\.)+[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?$/i;
  const METHODS = ['CARD', 'EASY_PAY'];
  const TRANSIENT = new Set(['NETWORK', 'TIMEOUT', 'PAYMENT_PROVIDER_UNAVAILABLE', 'SERVER_UNAVAILABLE', 'PAYMENT_RATE_LIMITED', 'BAD_RESPONSE']);
  const RETRY_DELAYS = [1000, 2000, 4000];
  const FAILURE_TEXT = '결제가 취소되었거나 완료되지 않았어요. 결제된 금액은 없으며 다시 시도할 수 있어요.';
  const CONSENT_ERROR = '결제 전 안내를 확인하고 동의해 주세요.';
  // Opt-in "remember in this browser" (user decision 2026-12-13): buyer fields only, this device only,
  // never sent to the Twigly server. Written only after a payment attempt passes validation.
  const BUYER_KEY = 'twigly.pay.buyer.v1';

  class APIError extends Error { constructor(code, status) { super(code); this.code = code; this.status = status; } }

  async function start(env) {
    const $ = id => env.document.getElementById(id);
    const ui = {
      status: $('pay-status'), loading: $('pay-loading'), loadingText: $('pay-loading-text'),
      checkout: $('pay-checkout'), checkoutHeading: $('pay-checkout-heading'), orderName: $('pay-order-name'),
      amount: $('pay-amount'), expires: $('pay-expires'), form: $('pay-form'), name: $('pay-name'), phone: $('pay-phone'),
      email: $('pay-email'), remember: $('pay-remember'), consent: $('pay-consent'), error: $('pay-error'), card: $('pay-card'), easy: $('pay-easy'),
      notice: $('pay-notice'), noticeTitle: $('pay-notice-title'), noticeText: $('pay-notice-text'), retry: $('pay-retry'), help: $('pay-help')
    };
    const buttons = [ui.card, ui.easy];
    let order = null, busy = false, retryAction = null, expiryTimer = null, sdk = null;

    const announce = text => { ui.status.textContent = ''; ui.status.textContent = text; };
    function show(view) {
      for (const section of [ui.loading, ui.checkout, ui.notice]) section.hidden = section !== view;
    }
    function loading(text) { ui.loadingText.textContent = text; show(ui.loading); announce(text); }
    function notice(title, text, options = {}) {
      clearExpiryTimer();
      ui.noticeTitle.textContent = title; ui.noticeText.textContent = text;
      retryAction = options.retry ?? null;
      ui.retry.hidden = !retryAction; ui.retry.disabled = false;
      ui.retry.textContent = options.retryLabel ?? '다시 시도';
      ui.help.hidden = !options.help;
      ui.notice.dataset.state = options.state ?? '';
      show(ui.notice); announce(`${title}. ${text}`);
      ui.noticeTitle.focus();
    }
    // Payment buttons stay disabled until the pre-payment notice is agreed to (user decision 2026-12-08).
    function updateButtons() { for (const button of buttons) button.disabled = busy || !ui.consent.checked; }
    function setBusy(value) {
      busy = value;
      updateButtons();
      ui.form.setAttribute('aria-busy', String(value));
    }
    function formError(text) { ui.error.textContent = text; ui.error.hidden = !text; }
    function clearExpiryTimer() { if (expiryTimer !== null) { env.clearTimeout(expiryTimer); expiryTimer = null; } }

    async function call(path, init) {
      let response;
      try {
        response = await env.fetch(API + path, { mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: env.timeout(20000), ...init });
      } catch (error) {
        throw new APIError(error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK', 0);
      }
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new APIError(body?.error?.code || (response.status >= 500 ? 'SERVER_UNAVAILABLE' : 'UNKNOWN'), response.status);
      if (!body || typeof body !== 'object') throw new APIError('BAD_RESPONSE', response.status);
      return body;
    }
    async function withRetry(task, retryable) {
      for (let attempt = 0; ; attempt++) {
        try { return await task(); }
        catch (error) {
          if (!(error instanceof APIError) || !retryable(error) || attempt >= RETRY_DELAYS.length) throw error;
          await env.sleep(RETRY_DELAYS[attempt]);
        }
      }
    }

    // ---- Server state -> screen ----
    function showFinalStatus(status) {
      if (status === 'paid' || status === 'fulfilled')
        return notice('결제가 완료됐어요', 'Twigly 앱으로 돌아가면 뽑기가 시작돼요. 이 창은 닫아도 괜찮아요.', { state: 'done' }), true;
      if (status === 'expired')
        return notice('주문 시간이 지났어요', '이 주문은 결제할 수 없어요. Twigly 앱에서 다시 시도해 주세요.', { state: 'expired' }), true;
      if (status === 'refund_required')
        return notice('자동으로 전액 환불될 예정이에요', '주문 유효 시각이 지난 뒤 결제가 확인되어 뽑기가 진행되지 않았어요. 결제한 금액은 결제 수단으로 전액 환불돼요. Twigly 앱에서 다시 시도할 수 있어요.', { state: 'refund_required', help: true }), true;
      if (status === 'refunded')
        return notice('환불이 완료된 주문이에요', '이 주문의 결제는 전액 환불 처리됐어요. 환불 금액이 결제 수단에 반영되기까지 카드사·결제사에 따라 며칠이 걸릴 수 있어요.', { state: 'refunded', help: true }), true;
      return false;
    }
    function validCheckout(value) {
      return value && value.status === 'pending' && value.payment_id === paymentId && Number.isSafeInteger(value.amount) && value.amount > 0
        && typeof value.currency === 'string' && /^[A-Z]{3}$/.test(value.currency) && typeof value.order_name === 'string' && value.order_name
        && typeof value.store_id === 'string' && value.store_id && typeof value.channel_key === 'string' && value.channel_key
        && typeof value.expires_at === 'string' && Number.isFinite(Date.parse(value.expires_at));
    }
    function formatAmount(amount, currency) {
      return currency === 'KRW' ? `${amount.toLocaleString('ko-KR')}원` : `${amount.toLocaleString('ko-KR')} ${currency}`;
    }
    function formatTime(iso) {
      return new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
    }

    async function loadCheckout(failureText = '') {
      clearExpiryTimer(); order = null;
      loading('결제 정보를 불러오고 있어요.');
      let value;
      try {
        value = await withRetry(() => call(`checkout?payment_id=${encodeURIComponent(paymentId)}`, { method: 'GET' }), error => TRANSIENT.has(error.code));
      } catch (error) { return checkoutError(error); }
      if (showFinalStatus(value.status)) return;
      if (!validCheckout(value)) return notice('결제 정보를 확인하지 못했어요', '잠시 후 다시 시도해 주세요. 문제가 계속되면 Twigly 앱에서 다시 시도해 주세요.', { retry: () => loadCheckout(), help: true, state: 'error' });
      if (Date.parse(value.expires_at) <= env.now()) return showFinalStatus('expired');
      order = value;
      ui.orderName.textContent = value.order_name;
      ui.amount.textContent = formatAmount(value.amount, value.currency);
      ui.expires.textContent = formatTime(value.expires_at);
      ui.expires.setAttribute('datetime', value.expires_at);
      formError(failureText);
      setBusy(false);
      show(ui.checkout);
      announce(failureText || `${value.order_name}, ${formatAmount(value.amount, value.currency)}. 결제 수단을 선택해 주세요.`);
      ui.checkoutHeading.focus();
      // Close the window on expiry so nobody pays for an order the server will refund.
      expiryTimer = env.setTimeout(() => { expiryTimer = null; if (!busy) loadCheckout(); }, Math.min(Date.parse(value.expires_at) - env.now() + 1000, 2147483647));
      loadSDK().catch(() => {});
    }
    function checkoutError(error) {
      const code = error instanceof APIError ? error.code : 'UNKNOWN';
      if (code === 'ORDER_NOT_FOUND') return notice('주문을 찾을 수 없어요', 'Twigly 앱에서 뽑기를 다시 시작해 주세요.', { state: 'not_found' });
      if (code === 'INVALID_ARGUMENT') return invalidLink();
      if (code === 'PAYMENT_UNAVAILABLE') return notice('지금은 결제할 수 없어요', '결제 서비스를 준비하고 있어요. 잠시 후 다시 시도해 주세요.', { retry: () => loadCheckout(), state: 'unavailable' });
      return notice('결제 정보를 불러오지 못했어요', '네트워크 연결을 확인한 뒤 다시 시도해 주세요.', { retry: () => loadCheckout(), state: 'error' });
    }
    function invalidLink() {
      return notice('결제 링크가 올바르지 않아요', '이 페이지는 Twigly 앱에서 결제를 시작했을 때 열려요. Twigly 앱에서 뽑기를 다시 시작해 주세요.', { state: 'invalid' });
    }

    // ---- Remembered buyer (localStorage) ----
    // Any storage failure (blocked storage, private mode, quota) is ignored: payment must not depend on it.
    function storage() { try { return env.storage() || null; } catch { return null; } }
    function forgetBuyer() { try { storage()?.removeItem(BUYER_KEY); } catch { /* ignore */ } }
    function rememberBuyer(value) {
      try { storage()?.setItem(BUYER_KEY, JSON.stringify({ name: value.name, phone: value.phone, email: value.email })); } catch { /* ignore */ }
    }
    function restoreBuyer() {
      let raw;
      try { raw = storage()?.getItem(BUYER_KEY); } catch { return; }
      if (raw === null || raw === undefined) return;
      let value = null;
      try { value = JSON.parse(raw); } catch { /* corrupt */ }
      const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort().join() : '';
      if (keys !== 'email,name,phone' || invalidBuyer(value).length) { forgetBuyer(); return; }
      ui.name.value = value.name; ui.phone.value = value.phone; ui.email.value = value.email;
      ui.remember.checked = true;
    }

    // ---- PortOne SDK ----
    function loadSDK() {
      if (env.getPortOne()) return Promise.resolve(env.getPortOne());
      if (!sdk) sdk = env.loadScript(SDK_URL).then(() => {
        const portOne = env.getPortOne();
        if (!portOne || typeof portOne.requestPayment !== 'function') throw new Error('SDK');
        return portOne;
      }).catch(error => { sdk = null; throw error; });
      return sdk;
    }

    // Returns [field key, message] pairs for normalized values; also used to vet a remembered buyer.
    function invalidBuyer({ name, phone, email }) {
      const invalid = [];
      if (typeof name !== 'string' || !name || name !== name.trim() || new TextEncoder().encode(name).length > 30) invalid.push(['name', '이름을 입력해 주세요. (한글 10자 이내)']);
      if (typeof phone !== 'string' || !/^01[016789]\d{7,8}$/.test(phone)) invalid.push(['phone', '휴대폰 번호를 숫자로 정확히 입력해 주세요.']);
      if (typeof email !== 'string' || email.length > 254 || !EMAIL.test(email)) invalid.push(['email', '이메일 주소를 정확히 입력해 주세요.']);
      return invalid;
    }
    function buyer() {
      const fields = [ui.name, ui.phone, ui.email];
      for (const field of fields) field.setAttribute('aria-invalid', 'false');
      const value = { name: ui.name.value.trim().replace(/\s+/g, ' '), phone: ui.phone.value.replace(/[\s-]/g, ''), email: ui.email.value.trim() };
      const invalid = invalidBuyer(value);
      if (invalid.length) {
        for (const [key] of invalid) ui[key].setAttribute('aria-invalid', 'true');
        formError(invalid[0][1]); ui[invalid[0][0]].focus();
        return null;
      }
      if (!ui.consent.checked) { formError(CONSENT_ERROR); ui.consent.focus(); return null; }
      if (ui.remember.checked) rememberBuyer(value);
      return { fullName: value.name, phoneNumber: value.phone, email: value.email };
    }

    async function pay(method) {
      if (busy || !order || !METHODS.includes(method)) return;
      formError('');
      const customer = buyer();
      if (!customer) return;
      if (Date.parse(order.expires_at) <= env.now()) return loadCheckout();
      setBusy(true);
      announce('결제창을 여는 중이에요.');
      let portOne;
      try { portOne = await loadSDK(); }
      catch { setBusy(false); formError('결제창을 불러오지 못했어요. 네트워크 연결을 확인하고 다시 시도해 주세요.'); return; }
      const request = {
        storeId: order.store_id, channelKey: order.channel_key, paymentId: order.payment_id, orderName: order.order_name,
        totalAmount: order.amount, currency: order.currency, payMethod: method, customer,
        // Mobile browsers return here with the result in the query string (handled by resumeFromRedirect).
        redirectUrl: `${env.pageURL()}?payment_id=${encodeURIComponent(order.payment_id)}`
      };
      let response;
      try { response = await portOne.requestPayment(request); }
      catch { setBusy(false); formError('결제창을 열지 못했어요. 잠시 후 다시 시도해 주세요.'); return; }
      if (response == null) { loading('결제창으로 이동하고 있어요.'); return; } // redirect flow
      if (response.code !== undefined && response.code !== null) {
        // Contract §5.3: call `complete` whatever the window reported. A failure report is usually
        // final, but if the server finds the payment PAID we show that instead of asking to pay again.
        if (await settledDespiteFailure()) return;
        setBusy(false);
        formError(FAILURE_TEXT);
        return;
      }
      clearExpiryTimer();
      return confirm(true);
    }

    async function settledDespiteFailure() {
      try {
        const value = await call('complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payment_id: paymentId }) });
        return value.status !== 'pending' && showFinalStatus(value.status);
      } catch { return false; } // 409 PAYMENT_NOT_COMPLETED / PAYMENT_FAILED expected here
    }

    // `complete` asks the server to read the payment from PortOne; only its answer counts.
    async function confirm(reportedSuccess) {
      clearExpiryTimer();
      loading('결제를 확인하고 있어요. 창을 닫지 말고 잠시만 기다려 주세요.');
      let value;
      try {
        value = await withRetry(
          () => call('complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payment_id: paymentId }) }),
          error => TRANSIENT.has(error.code) || (reportedSuccess && error.code === 'PAYMENT_NOT_COMPLETED'));
      } catch (error) { return completeError(error); }
      if (showFinalStatus(value.status)) return;
      if (value.status === 'pending') return completeError(new APIError('PAYMENT_NOT_COMPLETED', 409));
      return notice('결제 상태를 확인하지 못했어요', 'Twigly 앱으로 돌아가 결제 상태를 확인해 주세요.', { retry: () => confirm(false), retryLabel: '다시 확인', help: true, state: 'error' });
    }
    function completeError(error) {
      const code = error instanceof APIError ? error.code : 'UNKNOWN';
      if (code === 'PAYMENT_NOT_COMPLETED')
        return notice('결제가 아직 확인되지 않았어요', '결제를 마쳤다면 잠시 후 다시 확인해 주세요. Twigly 앱에서도 결제 완료 여부를 확인할 수 있어요.', { retry: () => confirm(false), retryLabel: '다시 확인', state: 'not_completed' });
      if (code === 'PAYMENT_FAILED')
        return notice('결제가 완료되지 않았어요', '결제가 승인되지 않았어요. 결제된 금액은 없으며 다시 결제할 수 있어요.', { retry: () => loadCheckout(), retryLabel: '다시 결제하기', state: 'failed' });
      if (code === 'ORDER_NOT_FOUND') return notice('주문을 찾을 수 없어요', 'Twigly 앱에서 뽑기를 다시 시작해 주세요.', { state: 'not_found' });
      if (code === 'INVALID_ARGUMENT') return invalidLink();
      if (code === 'PAYMENT_MISMATCH' || code === 'PAYMENT_PARTIALLY_CANCELLED' || code === 'PAYMENT_EVENT_CONFLICT')
        return notice('결제 확인에 문제가 있어요', '결제 내용을 자동으로 확인하지 못했어요. 결제 내역이 있다면 문의해 주세요. 확인 후 안내해 드릴게요.', { help: true, state: 'mismatch' });
      if (code === 'PAYMENT_UNAVAILABLE')
        return notice('지금은 결제를 확인할 수 없어요', '잠시 후 다시 확인해 주세요. Twigly 앱에서도 결제 완료 여부를 확인할 수 있어요.', { retry: () => confirm(false), retryLabel: '다시 확인', state: 'unavailable' });
      return notice('결제 확인이 늦어지고 있어요', '네트워크 연결을 확인하고 다시 확인해 주세요. 결제를 마쳤다면 Twigly 앱에서도 결제 완료 여부를 확인할 수 있어요.', { retry: () => confirm(false), retryLabel: '다시 확인', state: 'error' });
    }

    // ---- Wiring ----
    for (const button of buttons) button.addEventListener('click', () => pay(button.dataset.method));
    ui.form.addEventListener('submit', event => event.preventDefault());
    ui.remember.addEventListener('change', () => { if (!ui.remember.checked) forgetBuyer(); });
    restoreBuyer();
    ui.consent.addEventListener('change', () => { updateButtons(); if (ui.consent.checked && ui.error.textContent === CONSENT_ERROR) formError(''); });
    ui.retry.addEventListener('click', () => {
      if (!retryAction || ui.retry.disabled) return;
      ui.retry.disabled = true;
      const action = retryAction; retryAction = null; action();
    });

    const params = new URLSearchParams(env.search());
    const paymentId = params.get('payment_id') ?? '';
    if (!PAYMENT_ID.test(paymentId)) return invalidLink();
    // Redirect return (mobile): PortOne appends paymentId and, on failure, code/message.
    const returned = params.has('paymentId') || params.has('code');
    if (returned) {
      env.replaceURL(`?payment_id=${encodeURIComponent(paymentId)}`);
      if (params.has('paymentId') && params.get('paymentId') !== paymentId) return invalidLink();
      if (params.has('code')) { loading('결제 결과를 확인하고 있어요.'); return (await settledDespiteFailure()) || loadCheckout(FAILURE_TEXT); }
      return confirm(true);
    }
    return loadCheckout();
  }

  function browserEnv() {
    return {
      document, fetch: (...args) => window.fetch(...args), now: () => Date.now(), search: () => window.location.search,
      pageURL: () => `${window.location.origin}${window.location.pathname}`,
      replaceURL: query => { try { window.history.replaceState(null, '', query); } catch { /* ignore */ } },
      sleep: ms => new Promise(resolve => window.setTimeout(resolve, ms)),
      setTimeout: (fn, ms) => window.setTimeout(fn, ms), clearTimeout: id => window.clearTimeout(id),
      timeout: ms => (typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined),
      getPortOne: () => window.PortOne,
      storage: () => window.localStorage, // may throw (blocked storage); callers guard it
      loadScript: src => new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src; script.async = true; script.onload = resolve; script.onerror = () => { script.remove(); reject(new Error('SDK')); };
        document.head.appendChild(script);
      })
    };
  }

  // Local verification harness (tests/pay-harness.html) loads this file with data-manual and injects fakes.
  const current = document.currentScript;
  if (current && current.dataset.manual === 'true') window.TwiglyPay = { start, browserEnv };
  else start(browserEnv());
})();
