const localTest = location.origin === 'http://127.0.0.1:4173' && location.pathname === '/pay/';
const API = (localTest ? 'http://127.0.0.1:8790' : 'https://ygovjotfqiawjidbvsya.supabase.co')
  + '/functions/v1/twigly-api/v1/payments/tosspay/';
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ORDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOTICES = {
  fulfilled: ['결제가 완료됐어요', '뽑기 1회가 진행됐어요. Twigly 앱에서 결과를 확인해 주세요.'],
  expired: ['주문 시간이 지났어요', 'Twigly 앱에서 주문 상태를 확인해 주세요.'],
  refund_required: ['자동으로 전액 환불될 예정이에요', '동물 위젯을 지급할 수 없어 결제 금액 전액이 자동 환불돼요.'],
  refunded: ['환불이 완료된 주문이에요', '결제 금액이 반영되기까지 결제사에 따라 며칠이 걸릴 수 있어요.']
};

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const session = params.get('toss_session');
const result = params.get('result');
const submit = $('pay-submit');
const consent = [$('pay-consent-purchase'), $('pay-consent-terms')];
const all = $('pay-consent-all');
const purchaseTerms = $('pay-terms').textContent;
const delivery = document.querySelector('.footer-service-terms dd');
const purchaseDelivery = delivery.textContent;
let expiresAt;
let timer;
let busy = false;

function show(id) {
  for (const view of ['pay-loading', 'pay-checkout', 'pay-notice']) $(view).hidden = view !== id;
}

function notice(title, detail, retry = false) {
  clearInterval(timer);
  $('pay-notice-title').textContent = title;
  $('pay-notice-text').textContent = detail;
  $('pay-retry').hidden = !retry;
  show('pay-notice');
  $('pay-notice-title').focus();
}

async function request(path, body) {
  const options = { credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' };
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

async function checkout() {
  show('pay-loading');
  try {
    const order = await request('checkout?session_id=' + session);
    expiresAt = Date.parse(order.expires_at);
    if (!ORDER.test(order.order_id) || order.amount !== 1900 || order.currency !== 'KRW'
        || !Number.isFinite(expiresAt)) throw new Error('order');
    const selected = isSelectedPurchase(order);
    const title = (selected ? '동물 위젯 구매' : '동물 위젯 뽑기') + (localTest ? ' (토스페이 TEST)' : '');
    document.title = title + ' — Twigly';
    document.querySelector('.pay-title').textContent = title;
    delivery.textContent = selected ? purchaseDelivery : '결제 확인 즉시 뽑기 1회가 진행되고 동물 위젯이 계정에 반영됩니다.';
    if (selected && order.status === 'fulfilled') {
      return notice('결제가 완료됐어요', order.character_name + ' 위젯을 계정에 지급했어요. Twigly 앱에서 확인해 주세요.');
    }
    if (Object.hasOwn(NOTICES, order.status)) return notice(...NOTICES[order.status]);
    if (order.status !== 'pending') throw new Error('status');
    if (result === 'return') {
      return notice('결제를 확인하고 있어요', '다시 결제하지 말고 Twigly 앱에서 결제 완료를 눌러 주세요.', true);
    }
    if (result === 'cancel') return notice('결제가 취소됐어요', 'Twigly 앱에서 주문 상태를 확인해 주세요.');
    if (Date.now() >= expiresAt) return notice(...NOTICES.expired);
    $('pay-order-name').textContent = selected ? order.order_name + ' (ID ' + order.character_id + ')' : order.order_name;
    document.querySelector('.pay-item-desc').textContent = selected
      ? 'Windows 앱에서 선택한 캐릭터가 맞는지 확인해 주세요.' : '결제 확인 즉시 뽑기 1회가 진행돼요.';
    document.querySelector('.pay-summary div:last-child dd').textContent = selected
      ? '결제 확인 즉시 선택한 캐릭터 지급' : '결제 확인 즉시 뽑기 1회';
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
  } catch {
    notice('결제 정보를 확인하지 못했어요', '잠시 후 다시 시도해 주세요.', true);
  }
}

async function start() {
  if (busy || !consent.every(box => box.checked) || Date.now() >= expiresAt) return;
  busy = true;
  updateConsent();
  try {
    const data = await request('start', { session_id: session });
    const url = new URL(data.checkout_url);
    if (url.origin !== 'https://pay.toss.im' || url.username || url.password || Date.now() >= expiresAt) throw new Error('url');
    location.assign(url.href);
  } catch {
    notice('결제창을 열지 못했어요', '결제 상태를 다시 확인해 주세요.', true);
  }
}

document.querySelector('.pay-buyer').remove();
$('pay-consent-privacy').closest('li').remove();
document.querySelector('.pay-secure').textContent = '토스페이로 결제해요.';
const drawTerms = '동물 위젯 뽑기 1회 1,900원입니다. 결제가 완료되면 즉시 뽑기 1회가 진행되며, 디지털 콘텐츠 제공이 시작된 것으로 보아 이후 단순 변심 및 뽑기 결과에 따른 청약철회(환불)가 제한될 수 있습니다. 결제 후 동물 위젯이 지급되지 않았거나 중복 결제·결제 오류가 있는 경우에는 환불을 요청할 수 있으며, 지급할 수 없는 결제(결제 전 탈퇴, 모든 위젯 보유 등)는 결제 금액 전액이 자동으로 환불됩니다. 위 내용을 확인했으며 결제에 동의합니다.';
submit.textContent = '토스페이로 1,900원 결제하기';
all.addEventListener('change', () => {
  consent.forEach(box => { box.checked = all.checked; });
  updateConsent();
});
consent.forEach(box => box.addEventListener('change', updateConsent));
submit.addEventListener('click', start);
$('pay-retry').addEventListener('click', checkout);
if (!SESSION.test(session) || params.getAll('toss_session').length !== 1 || params.has('payment_id')
    || params.getAll('result').length > 1 || (result !== null && !['return', 'cancel'].includes(result))) {
  notice('결제 링크를 확인해 주세요', 'Twigly 앱에서 결제 페이지를 다시 열어 주세요.');
} else {
  checkout();
}
