const localTest = location.origin === 'http://127.0.0.1:4173' && location.pathname === '/pay/';
const API = (localTest ? 'http://127.0.0.1:8790' : 'https://ygovjotfqiawjidbvsya.supabase.co')
  + '/functions/v1/twigly-api/v1/payments/tosspay/';
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ORDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOTICES = {
  fulfilled: ['결제가 완료됐어요', '뽑기 1회가 진행됐어요. Twigly 앱에서 결과를 확인해 주세요.'],
  // The server reads an order cancelled in the app back as expired too.
  expired: ['유효하지 않은 결제창이에요', 'Twigly 앱에서 다시 구매해 주세요.'],
  refund_required: ['자동으로 전액 환불될 예정이에요', '동물 위젯을 지급할 수 없어 결제 금액 전액이 자동 환불돼요.'],
  refunded: ['환불이 완료된 주문이에요', '결제 금액이 반영되기까지 결제사에 따라 며칠이 걸릴 수 있어요.']
};

const STOPPED = ['아직 결제 결과를 확인하지 못했어요', '다시 결제하지 말고 Twigly 앱에서 결제 완료를 눌러 확인해 주세요.'];
const CANCELLED = ['결제가 취소됐어요', 'Twigly 앱에서 주문 상태를 확인해 주세요.'];
const CHECK_INTERVAL = 2000;
const CHECK_LIMIT = 60000;
const CANCEL_CHECK_LIMIT = 20000;
// A payment confirmed late can still turn an expired order into a completed one.
const EXPIRED_CHECK_LIMIT = 10000;
// While the checkout is open: at most 180 reads in the 15 minutes of an order. The server allows 600 an hour per address.
const WATCH_INTERVAL = 5000;
const WATCH_RETRY = 60000;
const WATCH_TIMEOUT = 10000;

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const session = params.get('toss_session');
const result = params.get('result');
const submit = $('pay-submit');
const consent = [$('pay-consent-purchase'), $('pay-consent-terms')];
const all = $('pay-consent-all');
const purchaseTerms = $('pay-terms').textContent;
const live = $('pay-status');
const spinner = document.createElement('div');
spinner.className = 'pay-spinner';
spinner.setAttribute('aria-hidden', 'true');
const delivery = document.querySelector('.footer-service-terms dd');
const purchaseDelivery = delivery.textContent;
let expiresAt;
let timer;
let watchTimer;
let watchRun = 0;
let busy = false;

function show(id) {
  for (const view of ['pay-loading', 'pay-checkout', 'pay-notice']) $(view).hidden = view !== id;
}

function notice(title, detail, retry = '') {
  clearInterval(timer);
  stopWatching();
  spinner.remove();
  live.textContent = title;
  $('pay-notice-title').textContent = title;
  $('pay-notice-text').textContent = detail;
  $('pay-retry').textContent = retry;
  $('pay-retry').hidden = !retry;
  show('pay-notice');
  $('pay-notice-title').focus();
}

async function request(path, body, signal) {
  const options = { credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal };
  if (body) {
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(API + path, options);
  if (!response.ok) throw new Error('checkout');
  return response.json();
}

// The session lookup alone identifies the product. Older draw orders omit both character fields.
function isSelectedPurchase(order) {
  if (!Object.hasOwn(order, 'character_id') && !Object.hasOwn(order, 'character_name')) {
    if (order.order_name !== '동물 위젯 뽑기 1회') throw new Error('order');
    return false;
  }
  const { character_id: id, character_name: name } = order;
  if (!Number.isInteger(id) || id < 0 || id > 25 || typeof name !== 'string' || !name.trim()
      || name.trim() !== name || order.order_name !== '동물 위젯 ' + name) throw new Error('order');
  return true;
}

function updateConsent() {
  all.checked = consent.every(box => box.checked);
  submit.disabled = busy || !all.checked || Date.now() >= expiresAt;
}

function tick() {
  const remaining = Math.ceil((expiresAt - Date.now()) / 1000);
  if (remaining <= 0) {
    submit.disabled = true;
    notice(...NOTICES.expired);
    return;
  }
  $('pay-remaining').textContent = Math.floor(remaining / 60) + ':' + String(remaining % 60).padStart(2, '0');
}

async function readOrder(signal) {
  const order = await request('checkout?session_id=' + session, undefined, signal);
  if (!ORDER.test(order.order_id) || order.amount !== 1900 || order.currency !== 'KRW'
      || !Number.isFinite(Date.parse(order.expires_at))) throw new Error('order');
  isSelectedPurchase(order);
  return order;
}

// The notice of an order that is no longer pending. Only the server's "fulfilled" is a completed payment.
function settled(order) {
  if (order.status === 'fulfilled' && isSelectedPurchase(order)) {
    return [NOTICES.fulfilled[0], order.character_name + ' 위젯을 계정에 지급했어요. Twigly 앱에서 확인해 주세요.'];
  }
  // A confirmed cancellation closes the order, so it is read back as expired.
  if (order.status === 'expired' && result === 'cancel') return CANCELLED;
  if (Object.hasOwn(NOTICES, order.status)) return NOTICES[order.status];
  if (order.status !== 'pending') throw new Error('status');
  return null;
}

// Also drops the answer of a read that is still on its way.
function stopWatching() {
  clearTimeout(watchTimer);
  watchRun += 1;
}

// The order can be cancelled in the app while this checkout is open. A failed read never closes the checkout.
async function watch() {
  stopWatching();
  if (document.hidden || busy || $('pay-checkout').hidden) return;
  const run = watchRun;
  let final = null;
  let delay = WATCH_INTERVAL;
  try {
    final = settled(await readOrder(AbortSignal.timeout(WATCH_TIMEOUT)));
  } catch { delay = WATCH_RETRY; }
  if (run !== watchRun) return;
  if (final) return notice(...final);
  watchTimer = setTimeout(watch, delay);
}

// Back from Toss Pay, paid or cancelled, before the server recorded which: reading the order again never starts or approves a payment.
async function waitForResult(first) {
  notice('결제를 확인하고 있어요', '다시 결제하지 말고 잠시 기다려 주세요. Twigly 앱에서도 결과를 확인할 수 있어요.');
  $('pay-notice').prepend(spinner);
  let end = Date.now() + (result === 'cancel' ? CANCEL_CHECK_LIMIT : CHECK_LIMIT);
  let failures = 0;
  let expired = false;
  const expire = () => {
    if (!expired) end = Math.min(end, Date.now() + EXPIRED_CHECK_LIMIT);
    expired = true;
  };
  if (first === NOTICES.expired) expire();
  while (Date.now() < end && failures < 3) {
    await new Promise(resolve => setTimeout(resolve, CHECK_INTERVAL));
    try {
      const final = settled(await readOrder());
      if (final === NOTICES.expired) expire();
      else if (final) return notice(...final);
      failures = 0;
    } catch { failures += 1; }
  }
  if (expired) return notice(...NOTICES.expired);
  notice(...STOPPED, '다시 확인');
}

async function checkout() {
  clearInterval(timer);
  stopWatching();
  show('pay-loading');
  try {
    const order = await readOrder();
    expiresAt = Date.parse(order.expires_at);
    const selected = isSelectedPurchase(order);
    const title = (selected ? '캐릭터 구매' : '동물 위젯 뽑기') + (localTest ? ' (토스페이 TEST)' : '');
    document.title = title + ' — Twigly';
    document.querySelector('.pay-title').textContent = title;
    delivery.textContent = selected ? purchaseDelivery : '결제 확인 즉시 뽑기 1회가 진행되고 동물 위젯이 계정에 반영됩니다.';
    const final = settled(order);
    if (final === NOTICES.expired && result === 'return') return waitForResult(final);
    if (final) return notice(...final);
    if (result === 'return' || result === 'cancel') return waitForResult();
    if (Date.now() >= expiresAt) return notice(...NOTICES.expired);
    $('pay-order-name').textContent = selected ? order.character_name : order.order_name;
    if (selected) showPhoto(order.character_id);
    document.querySelector('.pay-item-desc').textContent = selected
      ? 'Windows 앱에서 선택한 캐릭터가 맞는지 확인해 주세요.' : '결제 확인 즉시 뽑기 1회가 진행돼요.';
    $('toss-product').textContent = selected ? 'Twigly 동물 위젯 ' + order.character_name : order.order_name;
    $('pay-terms').textContent = selected
      ? order.order_name + ' 1,900원입니다. ' + purchaseTerms + ' 위 내용을 확인했으며 결제에 동의합니다.'
      : drawTerms;
    $('pay-amount').textContent = '1,900원';
    consent.forEach(box => { box.checked = false; });
    busy = false;
    updateConsent();
    show('pay-checkout');
    $('pay-checkout-heading').focus();
    tick();
    timer = setInterval(tick, 1000);
    watchTimer = setTimeout(watch, WATCH_INTERVAL);
  } catch {
    if (result === 'return') notice(...STOPPED, '다시 확인');
    else notice('결제 정보를 확인하지 못했어요', '잠시 후 다시 시도해 주세요.', '다시 시도');
  }
}

function showPhoto(id) {
  const photo = new Image(336, 448);
  photo.className = 'pay-item-photo';
  photo.alt = '';
  const icon = document.querySelector('.pay-item-icon');
  if (!icon) return;
  photo.addEventListener('error', () => photo.replaceWith(icon));
  photo.src = '../assets/native-photo-' + String(id).padStart(2, '0') + '.png?v=brand-colors-20261125';
  icon.replaceWith(photo);
}

function summaryRow(term, value, id) {
  const row = document.createElement('div');
  const name = document.createElement('dt');
  const detail = document.createElement('dd');
  name.textContent = term;
  detail.textContent = value;
  if (id) detail.id = id;
  row.append(name, detail);
  return row;
}

async function start() {
  if (busy || !consent.every(box => box.checked) || Date.now() >= expiresAt) return;
  busy = true;
  clearInterval(timer);
  stopWatching();
  updateConsent();
  const closed = async () => {
    try { return settled(await readOrder(AbortSignal.timeout(WATCH_TIMEOUT))); } catch { return null; }
  };
  const final = await closed();
  if (final) return notice(...final);
  try {
    const data = await request('start', { session_id: session });
    const url = new URL(data.checkout_url);
    if (url.origin !== 'https://pay.toss.im' || url.username || url.password || Date.now() >= expiresAt) throw new Error('url');
    location.assign(url.href);
  } catch {
    // The order may have been cancelled between the two requests.
    notice(...(await closed() ?? ['결제창을 열지 못했어요', '결제 상태를 다시 확인해 주세요.', '다시 시도']));
  }
}

document.querySelector('.pay-buyer').remove();
$('pay-consent-privacy').closest('li').remove();
document.querySelector('.pay-secure').remove();
const summary = document.querySelector('.pay-summary');
summary.lastElementChild.remove();
summary.prepend(summaryRow('상품명', '', 'toss-product'), summaryRow('결제수단', '토스페이'));
const drawTerms = '동물 위젯 뽑기 1회 1,900원입니다. 결제가 완료되면 즉시 뽑기 1회가 진행되며, 디지털 콘텐츠 제공이 시작된 것으로 보아 이후 단순 변심 및 뽑기 결과에 따른 청약철회(환불)가 제한될 수 있습니다. 결제 후 동물 위젯이 지급되지 않았거나 중복 결제·결제 오류가 있는 경우에는 환불을 요청할 수 있으며, 지급할 수 없는 결제(결제 전 탈퇴, 모든 위젯 보유 등)는 결제 금액 전액이 자동으로 환불됩니다. 위 내용을 확인했으며 결제에 동의합니다.';
submit.textContent = '토스페이로 1,900원 결제하기';
all.addEventListener('change', () => {
  consent.forEach(box => { box.checked = all.checked; });
  updateConsent();
});
consent.forEach(box => box.addEventListener('change', updateConsent));
submit.addEventListener('click', start);
$('pay-retry').addEventListener('click', checkout);
document.addEventListener('visibilitychange', watch);
window.addEventListener('pagehide', () => {
  clearInterval(timer);
  stopWatching();
});
// The back button on the Toss Pay screen can restore this page as it was left.
window.addEventListener('pageshow', event => {
  if (event.persisted && !$('pay-checkout').hidden) checkout();
});
if (!SESSION.test(session) || params.getAll('toss_session').length !== 1 || params.has('payment_id')
    || params.getAll('result').length > 1 || (result !== null && !['return', 'cancel'].includes(result))) {
  notice('결제 링크를 확인해 주세요', 'Twigly 앱에서 결제 페이지를 다시 열어 주세요.');
} else {
  checkout();
}
