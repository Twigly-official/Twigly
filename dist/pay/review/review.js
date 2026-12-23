'use strict';
// Payment review page: opens a TEST channel's payment window through the PortOne V2 browser SDK.
// There is no server order, no payment verification and no delivery here; never present a result as a purchase.
// storeId/channelKey never live in this repository: the public site gets them from the review-channel function,
// local previews from the untracked channel.local.json next to this file. They are never shown, logged or stored.
(() => {
  const SDK_URL = 'https://cdn.portone.io/v2/browser-sdk.js';
  const CONFIG_URL = 'https://ygovjotfqiawjidbvsya.supabase.co/functions/v1/review-channel';
  const LOCAL_CONFIG_URL = 'channel.local.json';
  const LOCAL_HOST = '127.0.0.1';
  const AMOUNT = 1900;
  const CHARACTERS = ['치즈냥', '네이비냥', '말티즈', '푸들', '골든햄', '회색햄', '밤다람', '눈다람', '삼색기니', '복실기니', '백토끼', '회색토끼', '갈색쿼카', '크림쿼카', '초록개골', '청개골', '구름양', '초코양', '노랑삐약', '검정삐약', '갈색몽키', '황금몽키', '사막여우', '북극여우', '브라운곰', '북극곰'];
  const EMAIL = /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?\.)+[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?$/i;
  const NOTHING_DELIVERED = '실제 구매가 아니며 지급된 동물 위젯은 없어요.';
  const SETTINGS_ERROR = '지금은 심사용 결제창을 열 수 없어요. 잠시 후 다시 시도해 주세요.';
  const SDK_ERROR = '결제 모듈을 불러오지 못했어요. 네트워크 연결을 확인하고 다시 시도해 주세요.';

  function validConfig(value) {
    const ok = (text, prefix) => typeof text === 'string' && text.startsWith(prefix) && /^[a-z0-9-]+$/.test(text) && text.length > prefix.length;
    return value && ok(value.storeId, 'store-') && ok(value.channelKey, 'channel-key-') ? { storeId: value.storeId, channelKey: value.channelKey } : null;
  }

  // Same buyer rules and messages as ../pay.js. Returns [field key, message] pairs for normalized values.
  function invalidBuyer({ name, phone, email }) {
    const invalid = [];
    if (typeof name !== 'string' || !name || name !== name.trim() || new TextEncoder().encode(name).length > 30) invalid.push(['name', '이름을 입력해 주세요. (한글 10자 이내)']);
    if (typeof phone !== 'string' || !/^01[016789]\d{7,8}$/.test(phone)) invalid.push(['phone', '휴대폰 번호를 숫자로 정확히 입력해 주세요.']);
    if (typeof email !== 'string' || email.length > 254 || !EMAIL.test(email)) invalid.push(['email', '이메일 주소를 정확히 입력해 주세요.']);
    return invalid;
  }

  const configURL = hostname => (hostname === LOCAL_HOST ? LOCAL_CONFIG_URL : CONFIG_URL);
  // The function answers { store_id, channel_key }; the local file holds { storeId, channelKey }.
  const readConfig = value => validConfig(value && 'store_id' in value ? { storeId: value.store_id, channelKey: value.channel_key } : value);

  // result: requestPayment response, or the query values of a mobile redirect. Only the presence of an error
  // code and our own payment id are read; neither proves a payment.
  function outcome(result, paymentId) {
    const code = typeof result?.code === 'string' ? result.code : '';
    if (code) {
      const cancelled = [code, result.message, result.pgCode, result.pgMessage].some(text => /취소|cancel/i.test(text ?? ''));
      if (cancelled) return { state: 'cancelled', title: '테스트 결제를 취소했어요', text: `결제가 진행되지 않았어요. ${NOTHING_DELIVERED}` };
      const shown = /^[\w.-]{1,60}$/.test(code) ? ` (오류 코드: ${code})` : '';
      return { state: 'failed', title: '테스트 결제를 완료하지 못했어요', text: `결제창에서 오류가 발생했어요.${shown} ${NOTHING_DELIVERED}` };
    }
    if (!result?.paymentId || result.paymentId !== paymentId) {
      return { state: 'unknown', title: '테스트 결제 결과를 확인하지 못했어요', text: `결제창에서 결과를 받지 못했어요. ${NOTHING_DELIVERED}` };
    }
    return { state: 'done', title: '테스트 결제창 확인이 끝났어요', text: `심사용 테스트 결제 절차를 마쳤어요. ${NOTHING_DELIVERED}` };
  }

  async function start(env) {
    const $ = id => env.document.getElementById(id);
    const ui = {
      status: $('review-status'), checkout: $('review-checkout'), form: $('review-form'), orderName: $('review-order-name'), name: $('pay-name'), phone: $('pay-phone'), email: $('pay-email'),
      all: $('review-consent-all'), consents: ['purchase', 'terms', 'privacy'].map(id => $(`review-consent-${id}`)),
      error: $('review-error'), submit: $('review-submit'), reload: $('review-reload'),
      result: $('review-result'), title: $('review-result-title'), text: $('review-result-text'), retry: $('review-retry')
    };
    const characters = [...env.document.querySelectorAll('input[name="character"]')];
    let config = null, busy = false, loading = false, sdk = null;

    const selected = () => CHARACTERS[Number(characters.find(input => input.checked)?.value)] ?? CHARACTERS[0];
    const orderName = () => `Twigly 동물 위젯 ${selected()}`;
    function update() {
      const agreed = ui.consents.every(box => box.checked);
      ui.all.checked = agreed;
      ui.submit.disabled = busy || !config || !agreed;
      ui.orderName.textContent = orderName();
    }
    function showError(text) { ui.error.textContent = text; ui.error.hidden = !text; }
    function showResult(value) {
      ui.title.textContent = value.title; ui.text.textContent = value.text; ui.result.dataset.state = value.state;
      ui.checkout.hidden = true; ui.result.hidden = false;
      ui.status.textContent = `${value.title}. ${value.text}`;
      ui.title.focus();
    }
    // Loaded ahead of the click so the window opens within the user gesture; a failed load is retried on the next click.
    function loadSdk() { return sdk ??= env.loadSdk(SDK_URL).catch(error => { sdk = null; throw error; }); }

    async function loadConfig() {
      if (loading) return;
      loading = true; ui.reload.disabled = true;
      try { config = readConfig(await env.loadConfig(configURL(env.hostname()))); } catch { config = null; }
      loading = false; ui.reload.disabled = false;
      const retried = !ui.reload.hidden;
      ui.reload.hidden = !!config;
      showError(config ? '' : SETTINGS_ERROR);
      update();
      if (!config) return;
      if (retried) (ui.submit.disabled ? ui.all : ui.submit).focus(); // the retry button that had focus is gone
      loadSdk().catch(() => {});
    }

    // Buyer values go only to the payment window: never stored, logged or sent to a Twigly server.
    function buyer() {
      for (const field of [ui.name, ui.phone, ui.email]) field.setAttribute('aria-invalid', 'false');
      const value = { name: ui.name.value.trim().replace(/\s+/g, ' '), phone: ui.phone.value.replace(/[\s-]/g, ''), email: ui.email.value.trim() };
      const invalid = invalidBuyer(value);
      if (invalid.length) {
        for (const [key] of invalid) ui[key].setAttribute('aria-invalid', 'true');
        showError(invalid[0][1]); ui[invalid[0][0]].focus();
        return null;
      }
      return { fullName: value.name, phoneNumber: value.phone, email: value.email };
    }

    async function pay() {
      if (busy || !config || !ui.consents.every(box => box.checked)) return;
      showError('');
      const customer = buyer();
      if (!customer) return;
      busy = true; update();
      try {
        let portOne;
        try { portOne = await loadSdk(); } catch { showError(SDK_ERROR); return; }
        const paymentId = `review-${env.uuid().replaceAll('-', '')}`; // 39 chars; KICC allows up to 40
        env.remember(paymentId);
        try {
          const result = await portOne.requestPayment({
            ...config, paymentId, orderName: orderName(), totalAmount: AMOUNT, currency: 'KRW', payMethod: 'CARD', customer, redirectUrl: env.pageURL()
          });
          showResult(outcome(result, paymentId));
        } catch (error) {
          showResult(outcome({ code: typeof error?.code === 'string' && error.code ? error.code : 'WINDOW_OPEN_FAILED' }, paymentId));
        }
      } finally { busy = false; update(); }
    }

    for (const input of characters) input.addEventListener('change', update);
    for (const box of ui.consents) box.addEventListener('change', update);
    ui.all.addEventListener('change', () => { for (const box of ui.consents) box.checked = ui.all.checked; update(); });
    ui.form.addEventListener('submit', event => { event.preventDefault(); return pay(); });
    ui.retry.addEventListener('click', () => { ui.result.hidden = true; ui.checkout.hidden = false; ui.submit.focus(); });
    update();

    // Return from a mobile redirect: ?paymentId=...&code=...&message=...
    const query = new URLSearchParams(env.search());
    if (query.has('paymentId') || query.has('code')) {
      env.clearSearch();
      showResult(outcome(Object.fromEntries(query), env.recall()));
    }

    ui.reload.addEventListener('click', loadConfig);
    await loadConfig();
  }

  if (typeof module !== 'undefined') { module.exports = { start, outcome, validConfig, configURL, CHARACTERS }; return; }
  const KEY = 'twigly.pay.review.id'; // last test payment id, this tab only
  start({
    document,
    uuid: () => crypto.randomUUID(),
    pageURL: () => location.origin + location.pathname,
    hostname: () => location.hostname,
    search: () => location.search,
    clearSearch: () => history.replaceState(null, '', location.pathname),
    remember: id => { try { sessionStorage.setItem(KEY, id); } catch { /* storage blocked */ } },
    recall: () => { try { return sessionStorage.getItem(KEY); } catch { return null; } },
    loadConfig: async url => {
      const response = await fetch(url, { cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('CONFIG_UNAVAILABLE');
      return response.json();
    },
    loadSdk: url => new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const fail = () => { script.remove(); reject(new Error('SDK_LOAD_FAILED')); };
      script.src = url;
      script.onload = () => (window.PortOne?.requestPayment ? resolve(window.PortOne) : fail());
      script.onerror = fail;
      document.head.append(script);
    })
  });
})();
