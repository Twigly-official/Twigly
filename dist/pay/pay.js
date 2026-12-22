'use strict';
// Twigly payment page. The Windows app opens /pay/?payment_id=twigly-<32 lowercase hex> in the system browser
// (order UUID without hyphens, 39 chars: NHN KCP limits the order id to 40). The legacy twigly-<uuid> form is still accepted.
// Amount, store and channel always come from the server checkout response. The browser result of
// the payment window is never trusted: success is shown only after the server's `complete` call.
(() => {
  const API = 'https://ygovjotfqiawjidbvsya.supabase.co/functions/v1/twigly-api/v1/payments/portone/';
  const SDK_URL = 'https://cdn.portone.io/v2/browser-sdk.js';
  const PAYMENT_ID = /^twigly-(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
  const EMAIL = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?\.)+[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?$/i;
  const PAY_METHOD = 'CARD';
  const TRANSIENT = new Set(['NETWORK', 'TIMEOUT', 'PAYMENT_PROVIDER_UNAVAILABLE', 'SERVER_UNAVAILABLE', 'PAYMENT_RATE_LIMITED', 'BAD_RESPONSE']);
  const RETRY_DELAYS = [1000, 2000, 4000];
  const FAILURE_TEXT = '결제가 취소되었거나 완료되지 않았어요. 결제된 금액은 없으며 다시 시도할 수 있어요.';
  const CONSENT_ERROR = '결제 전 안내를 확인하고 필수 항목에 모두 동의해 주세요.';
  // Opt-in "remember in this browser" (user decision 2026-12-13): buyer fields only, this device only,
  // never sent to the Twigly server. Written only after a payment attempt passes validation.
  const BUYER_KEY = 'twigly.pay.buyer.v1';

  class APIError extends Error { constructor(code, status, requestId) { super(code); this.code = code; this.status = status; this.requestId = requestId; } }
  const LOG_PREFIX = '[Twigly pay]';

  async function start(env) {
    const $ = id => env.document.getElementById(id);
    const ui = {
      status: $('pay-status'), loading: $('pay-loading'), loadingText: $('pay-loading-text'),
      checkout: $('pay-checkout'), checkoutHeading: $('pay-checkout-heading'), orderName: $('pay-order-name'),
      amount: $('pay-amount'), remaining: $('pay-remaining'), remainingLive: $('pay-remaining-live'), form: $('pay-form'), name: $('pay-name'), phone: $('pay-phone'),
      email: $('pay-email'), remember: $('pay-remember'), consentAll: $('pay-consent-all'), error: $('pay-error'), submit: $('pay-submit'),
      consents: ['pay-consent-purchase', 'pay-consent-terms', 'pay-consent-privacy'].map($),
      notice: $('pay-notice'), noticeTitle: $('pay-notice-title'), noticeText: $('pay-notice-text'), retry: $('pay-retry'), help: $('pay-help')
    };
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
    // The pay button stays disabled until every required consent (refund notice / purchase, terms,
    // privacy and processing) is checked (user decisions 2026-12-08, 2026-12-13).
    const consented = () => ui.consents.every(box => box.checked);
    function updateButtons() { ui.submit.disabled = busy || !consented(); }
    function syncConsentAll() { ui.consentAll.checked = consented(); }
    // The countdown runs only while the checkout form is usable: it stops while the payment window is
    // open (busy) and restarts when the window closes without a completed payment.
    function setBusy(value) {
      busy = value;
      updateButtons();
      ui.form.setAttribute('aria-busy', String(value));
      if (value) clearExpiryTimer(); else if (order) startCountdown();
    }
    function formError(text) { ui.error.textContent = text; ui.error.hidden = !text; }
    function clearExpiryTimer() { if (expiryTimer !== null) { env.clearTimeout(expiryTimer); expiryTimer = null; } }

    // ---- Developer console diagnostics (env.console; the screen wording is unchanged) ----
    // Only error codes and the payment id are written. Buyer name/phone/email, storeId and channelKey never are.
    function logDiag(level, label, detail) {
      try { const out = env.console; if (out && typeof out[level] === 'function') out[level](`${LOG_PREFIX} ${label}`, detail); } catch { /* ignore */ }
    }
    const text = value => (typeof value === 'string' || typeof value === 'number' ? String(value) : undefined);
    // PortOne failure result (window response or redirect query): code, message, pgCode, pgMessage, paymentId.
    function logPortOneFailure(result, source) {
      logDiag('warn', 'PortOne requestPayment failed', {
        source, code: text(result.code), message: text(result.message), pgCode: text(result.pgCode), pgMessage: text(result.pgMessage), paymentId: text(result.paymentId)
      });
    }
    function logException(label, error) {
      logDiag('error', label, { name: text(error?.name) ?? typeof error, message: text(error?.message) ?? text(error), stack: text(error?.stack) });
    }

    // ---- Remaining time (countdown from the server's expires_at, read through env.now()) ----
    // Shown as "mm:ss 남음" and updated every second. Screen readers are not told every tick
    // (role=timer, aria-live=off); a polite message is announced only at 5 minutes and 1 minute left.
    const ANNOUNCE_AT = [300, 60];
    let lastSeconds = null;
    function formatRemaining(seconds) {
      return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')} 남음`;
    }
    function renderRemaining(ms) {
      const seconds = Math.max(0, Math.ceil(ms / 1000));
      ui.remaining.textContent = formatRemaining(seconds);
      ui.remaining.dataset.urgent = String(seconds <= 60);
      if (lastSeconds !== null) {
        const crossed = ANNOUNCE_AT.find(mark => lastSeconds > mark && seconds <= mark && seconds > 0);
        if (crossed) ui.remainingLive.textContent = `결제 가능 시간이 ${crossed / 60}분 남았어요.`;
      }
      lastSeconds = seconds;
      return seconds;
    }
    function startCountdown() {
      clearExpiryTimer();
      lastSeconds = null; ui.remainingLive.textContent = '';
      tick();
    }
    function tick() {
      expiryTimer = null;
      if (!order || busy) return;
      const left = Date.parse(order.expires_at) - env.now();
      renderRemaining(left);
      // At zero, re-read the order: the server answer (usually the expired screen) replaces the form,
      // so nobody pays for an order the server would refund.
      if (left <= 0) return loadCheckout();
      // Next tick when the displayed second changes.
      expiryTimer = env.setTimeout(tick, Math.min(left % 1000 || 1000, left));
    }

    async function call(path, init) {
      let response;
      try {
        response = await env.fetch(API + path, { mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store', signal: env.timeout(20000), ...init });
      } catch (error) {
        const failure = new APIError(error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK', 0);
        logDiag('warn', 'API request failed', { endpoint: endpointName(path), code: failure.code, status: 0, error: text(error?.name) });
        throw failure;
      }
      const body = await response.json().catch(() => null);
      let failure = null;
      if (!response.ok) failure = new APIError(body?.error?.code || (response.status >= 500 ? 'SERVER_UNAVAILABLE' : 'UNKNOWN'), response.status, text(body?.error?.request_id));
      else if (!body || typeof body !== 'object') failure = new APIError('BAD_RESPONSE', response.status);
      if (failure) {
        logDiag('warn', 'API request failed', { endpoint: endpointName(path), code: failure.code, status: failure.status, ...(failure.requestId ? { request_id: failure.requestId } : {}) });
        throw failure;
      }
      return body;
    }
    const endpointName = path => path.split('?')[0];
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
      if (status === 'paid')
        return notice('지급 처리 중이에요', '결제가 확인됐어요. 다시 결제하지 말고 잠시 후 Twigly 앱에서 구매 내역을 확인해 주세요.', { state: 'processing' }), true;
      if (status === 'fulfilled')
        return notice('결제가 완료됐어요', '캐릭터 지급이 완료됐어요. Twigly 앱에서 구매 내역을 확인해 주세요. 이 창은 닫아도 괜찮아요.', { state: 'done' }), true;
      if (status === 'expired')
        return notice('주문 시간이 지났어요', '이 주문은 결제할 수 없어요. Twigly 앱에서 다시 시도해 주세요.', { state: 'expired' }), true;
      if (status === 'refund_required')
        return notice('자동으로 전액 환불될 예정이에요', '동물 위젯을 지급할 수 없는 결제라 결제 금액이 전액 자동 환불돼요. 26종을 모두 보유해 더 받을 수 있는 동물 위젯이 없거나 탈퇴로 계정 연결이 끊긴 경우 등이 해당돼요. 환불 금액이 결제 수단에 반영되기까지 카드사·결제사에 따라 며칠이 걸릴 수 있어요.', { state: 'refund_required', help: true }), true;
      if (status === 'refunded')
        return notice('환불이 완료된 주문이에요', '이 주문의 결제는 전액 환불 처리됐어요. 환불 금액이 결제 수단에 반영되기까지 카드사·결제사에 따라 며칠이 걸릴 수 있어요.', { state: 'refunded', help: true }), true;
      return false;
    }
    const characters = [
      '치즈냥', '네이비냥', '말티즈', '푸들', '골든햄', '회색햄', '밤다람', '눈다람', '삼색기니', '복실기니',
      '백토끼', '회색토끼', '갈색쿼카', '크림쿼카', '초록개골', '청개골', '구름양', '초코양', '노랑삐약',
      '검정삐약', '갈색몽키', '황금몽키', '사막여우', '북극여우', '브라운곰', '북극곰'
    ];
    function validCheckout(value) {
      return value && value.status === 'pending' && value.payment_id === paymentId && paymentId.length <= 40 && value.amount === 1900
        && value.currency === 'KRW' && Number.isInteger(value.character_id) && characters[value.character_id]
        && value.order_name === `Twigly 동물 위젯 ${characters[value.character_id]}`
        && new TextEncoder().encode(value.order_name).length <= 100
        && typeof value.store_id === 'string' && value.store_id && typeof value.channel_key === 'string' && value.channel_key
        && typeof value.expires_at === 'string' && Number.isFinite(Date.parse(value.expires_at));
    }
    function formatAmount(amount, currency) {
      return currency === 'KRW' ? `${amount.toLocaleString('ko-KR')}원` : `${amount.toLocaleString('ko-KR')} ${currency}`;
    }

    function matchesOrder(value) {
      if (value.payment_id !== paymentId || value.order_id !== orderId
          || (order && value.character_id !== undefined && value.character_id !== order.character_id)
          || (order && value.order_name !== undefined && value.order_name !== order.order_name)) {
        completeError(new APIError('PAYMENT_MISMATCH', 409));
        return false;
      }
      return true;
    }
    const readCheckout = () => withRetry(() => call(`checkout?payment_id=${encodeURIComponent(paymentId)}`, { method: 'GET' }), error => TRANSIENT.has(error.code));
    // True only for a payable order (prepared pending, valid, not expired); otherwise shows the matching screen.
    function payable(value) {
      if (!matchesOrder(value)) return false;
      if (showFinalStatus(value.status)) return false;
      if (!validCheckout(value)) return notice('결제 정보를 확인하지 못했어요', '잠시 후 다시 시도해 주세요. 문제가 계속되면 Twigly 앱에서 다시 시도해 주세요.', { retry: () => loadCheckout(), help: true, state: 'error' }), false;
      if (Date.parse(value.expires_at) <= env.now()) return showFinalStatus('expired'), false;
      return true;
    }

    async function loadCheckout(failureText = '') {
      clearExpiryTimer(); order = null;
      loading('결제 정보를 불러오고 있어요.');
      let value;
      try { value = await readCheckout(); } catch (error) { return checkoutError(error); }
      if (!payable(value)) return;
      order = value;
      ui.orderName.textContent = value.order_name;
      ui.amount.textContent = formatAmount(value.amount, value.currency);
      ui.submit.textContent = `${formatAmount(value.amount, value.currency)} 결제하기`;
      formError(failureText);
      show(ui.checkout);
      setBusy(false); // starts the countdown
      announce(failureText || `${value.order_name}, ${formatAmount(value.amount, value.currency)}. 결제 가능 시간 ${Math.ceil((Date.parse(value.expires_at) - env.now()) / 60000)}분 남음. 결제자 정보를 입력하고 필수 항목에 동의해 주세요.`);
      ui.checkoutHeading.focus();
      loadSDK().catch(() => {});
    }
    function checkoutError(error) {
      const code = error instanceof APIError ? error.code : 'UNKNOWN';
      if (code === 'ORDER_NOT_FOUND') return notice('주문을 찾을 수 없어요', 'Twigly 앱에서 구매를 다시 시작해 주세요.', { state: 'not_found' });
      if (code === 'INVALID_ARGUMENT') return invalidLink();
      if (code === 'PAYMENT_UNAVAILABLE') return notice('지금은 결제할 수 없어요', '결제 서비스를 준비하고 있어요. 잠시 후 다시 시도해 주세요.', { retry: () => loadCheckout(), state: 'unavailable' });
      // 409: this order is not prepared yet, or another purchase of the account is in progress. Never offer to pay here.
      if (code === 'PAYMENT_IN_PROGRESS') return notice('결제가 진행 중이에요', '이미 진행 중인 결제가 있어 지금은 결제할 수 없어요. 잠시 후 Twigly 앱에서 결과를 확인해 주세요.', { retry: () => loadCheckout(), retryLabel: '다시 확인', state: 'in_progress' });
      return notice('결제 정보를 불러오지 못했어요', '네트워크 연결을 확인한 뒤 다시 시도해 주세요.', { retry: () => loadCheckout(), state: 'error' });
    }
    function invalidLink() {
      return notice('결제 링크가 올바르지 않아요', '이 페이지는 Twigly 앱에서 결제를 시작했을 때 열려요. Twigly 앱에서 구매를 다시 시작해 주세요.', { state: 'invalid' });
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
      const missing = ui.consents.find(box => !box.checked);
      if (missing) { formError(CONSENT_ERROR); missing.focus(); return null; }
      if (ui.remember.checked) rememberBuyer(value);
      return { fullName: value.name, phoneNumber: value.phone, email: value.email };
    }

    async function pay() {
      if (busy || !order) return;
      formError('');
      const customer = buyer();
      if (!customer) return;
      if (Date.parse(order.expires_at) <= env.now()) return loadCheckout();
      setBusy(true);
      announce('결제창을 여는 중이에요.');
      // Re-read the order right before opening the window: it may have been paid, expired or started
      // elsewhere (another tab, or a new order from the app) since this form was shown.
      let fresh;
      try { fresh = await readCheckout(); } catch (error) { order = null; return checkoutError(error); }
      if (!payable(fresh)) { order = null; return; }
      if (['character_id', 'order_name', 'store_id', 'channel_key'].some(key => fresh[key] !== order[key])) {
        order = null;
        return notice('주문 정보가 변경됐어요', 'Twigly 앱에서 구매할 캐릭터를 다시 선택해 주세요.', { state: 'error' });
      }
      order = fresh;
      let portOne;
      try { portOne = await loadSDK(); }
      catch (error) { logException('PortOne SDK load failed', error); setBusy(false); formError('결제창을 불러오지 못했어요. 네트워크 연결을 확인하고 다시 시도해 주세요.'); return; }
      const request = {
        storeId: order.store_id, channelKey: order.channel_key, paymentId: order.payment_id, orderName: order.order_name,
        totalAmount: order.amount, currency: order.currency, payMethod: PAY_METHOD, customer,
        // Mobile browsers return here with the result in the query string (handled by resumeFromRedirect).
        redirectUrl: `${env.pageURL()}?payment_id=${encodeURIComponent(order.payment_id)}`
      };
      let response;
      try { response = await portOne.requestPayment(request); }
      // After the window fails, cancels or throws, the form is rebuilt only from the server's answer
      // (the order may now be expired or settled), never left as it was.
      catch (error) { logException('PortOne requestPayment threw', error); return loadCheckout('결제창을 열지 못했어요. 잠시 후 다시 시도해 주세요.'); }
      if (response == null) { loading('결제창으로 이동하고 있어요.'); return; } // redirect flow
      if (response.paymentId !== undefined && response.paymentId !== paymentId)
        return completeError(new APIError('PAYMENT_MISMATCH', 409));
      if (response.code !== undefined && response.code !== null) {
        logPortOneFailure({ ...response, paymentId: response.paymentId ?? order.payment_id }, 'window');
        // Contract §5.3: call `complete` whatever the window reported. A failure report is usually
        // final, but if the server finds the payment PAID we show that instead of asking to pay again.
        if (await settledDespiteFailure()) return;
        return loadCheckout(FAILURE_TEXT);
      }
      clearExpiryTimer();
      return confirm(true);
    }

    async function settledDespiteFailure() {
      try {
        const value = await call('complete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payment_id: paymentId }) });
        if (!matchesOrder(value)) return true;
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
      if (!matchesOrder(value)) return;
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
      if (code === 'ORDER_NOT_FOUND') return notice('주문을 찾을 수 없어요', 'Twigly 앱에서 구매를 다시 시작해 주세요.', { state: 'not_found' });
      if (code === 'INVALID_ARGUMENT') return invalidLink();
      if (code === 'PAYMENT_MISMATCH' || code === 'PAYMENT_PARTIALLY_CANCELLED' || code === 'PAYMENT_EVENT_CONFLICT')
        return notice('결제 확인에 문제가 있어요', '결제 내용을 자동으로 확인하지 못했어요. 결제 내역이 있다면 문의해 주세요. 확인 후 안내해 드릴게요.', { help: true, state: 'mismatch' });
      if (code === 'PAYMENT_UNAVAILABLE')
        return notice('지금은 결제를 확인할 수 없어요', '잠시 후 다시 확인해 주세요. Twigly 앱에서도 결제 완료 여부를 확인할 수 있어요.', { retry: () => confirm(false), retryLabel: '다시 확인', state: 'unavailable' });
      return notice('결제 확인이 늦어지고 있어요', '네트워크 연결을 확인하고 다시 확인해 주세요. 결제를 마쳤다면 Twigly 앱에서도 결제 완료 여부를 확인할 수 있어요.', { retry: () => confirm(false), retryLabel: '다시 확인', state: 'error' });
    }

    // ---- Wiring ----
    ui.submit.addEventListener('click', () => pay());
    ui.form.addEventListener('submit', event => event.preventDefault());
    ui.remember.addEventListener('change', () => { if (!ui.remember.checked) forgetBuyer(); });
    restoreBuyer();
    const consentChanged = () => { syncConsentAll(); updateButtons(); if (consented() && ui.error.textContent === CONSENT_ERROR) formError(''); };
    ui.consentAll.addEventListener('change', () => { for (const box of ui.consents) box.checked = ui.consentAll.checked; consentChanged(); });
    for (const box of ui.consents) box.addEventListener('change', consentChanged);
    ui.retry.addEventListener('click', () => {
      if (!retryAction || ui.retry.disabled) return;
      ui.retry.disabled = true;
      const action = retryAction; retryAction = null; action();
    });

    const params = new URLSearchParams(env.search());
    const paymentId = params.get('payment_id') ?? '';
    const hex = paymentId.slice(7).replaceAll('-', '');
    const orderId = hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
    if (!PAYMENT_ID.test(paymentId)) return invalidLink();
    // Redirect return (mobile): PortOne appends paymentId and, on failure, code/message.
    const returned = params.has('paymentId') || params.has('code');
    if (returned) {
      env.replaceURL(`?payment_id=${encodeURIComponent(paymentId)}`);
      if (params.has('paymentId') && params.get('paymentId') !== paymentId) return invalidLink();
      if (params.has('code')) {
        logPortOneFailure({ code: params.get('code'), message: params.get('message') ?? undefined, pgCode: params.get('pgCode') ?? undefined,
          pgMessage: params.get('pgMessage') ?? undefined, paymentId: params.get('paymentId') ?? paymentId }, 'redirect');
        loading('결제 결과를 확인하고 있어요.'); return (await settledDespiteFailure()) || loadCheckout(FAILURE_TEXT); }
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
      console: window.console, // diagnostics only (logDiag); the harness swaps it to record calls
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
