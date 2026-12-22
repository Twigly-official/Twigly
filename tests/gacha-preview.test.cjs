const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const read=file=>fs.readFileSync(path.join(__dirname,'../dist',file),'utf8');
const html=read('index.html');
const pricing=read('pricing/index.html');

test('step one shares the catalog carousel and reduced motion fallback',()=>{
 const step=html.slice(html.indexOf('<span class="step-label">STEP 1'),html.indexOf('<span class="step-label">STEP 2'));
 assert(step.includes("<p>마음에 드는 캐릭터를 직접 골라 보세요.</p>"));
 assert.match(step,/href="pricing\/".*1,900원/);
 assert.doesNotMatch(step,/<video|<button|gacha/);
 assert.doesNotMatch(read('app.js'),/gachaObserver|gachaVideo/);
 const app=read('app.js');
 assert.match(step,/character-preview friends-carousel/);
 assert.equal(html.match(/class="[^"]*\bfriends-carousel\b[^"]*"/g).length,2);
 assert(app.includes("for(const friendsCarousel of $$('.friends-carousel'))"));
 const groups=vm.runInNewContext(app.match(/of (\[characters\.slice.*?\])\.entries/)[1],{characters:Array.from({length:26},(_,index)=>index)});
 assert.deepEqual(Array.from(groups,group=>group.length),[13,13]);
 assert.deepEqual(Array.from(groups.flat()),Array.from({length:26},(_,index)=>index));
 for(const index of groups.flat()){
  assert(fs.existsSync(path.join(__dirname,'../dist/assets',`native-photo-${String(index).padStart(2,'0')}.png`)));
 }
 assert.match(read('landing.css'),/prefers-reduced-motion:reduce\)\{\.friends-viewport\{overflow-x:auto\}\.friends-track\{animation:none/);
});

test('landing and pricing show the same catalog and price without draw or ownership claims',()=>{
 assert.doesNotMatch(pricing,/windows|윈도우/i);
 // The hero note was restored to the original free-ticket line (user decision 2026-12-22). It is the only
 // allowed mention on the landing page: it must match exactly once, and the rest of the page is still checked.
 const HERO_NOTE='<span class="hero-note">신규 회원 전원 무료 뽑기권 1장</span>';
 assert.equal(html.split(HERO_NOTE).length,2);
 for(const page of [html.replace(HERO_NOTE,''),pricing]){
  assert.doesNotMatch(page,/뽑|확률|가챠|랜덤|무작위|영구\s*소장|KG이니시스/);
  assert.match(page,/1,900/);
 }
 const names=vm.runInNewContext(read('app.js').match(/const names = (\[[^;]+\]);/)[1]);
 assert.equal(names.length,26);
 names.forEach((name,index)=>assert(pricing.includes(`data-character-id="${index}"><h4>${name}</h4>`)));
});

test('notice preserves 975892f except for the purchase sentence and removed duplicate-draw sentence',()=>{
 const notice=read('releases/index.html').match(/<div class="release-notice-body">([\s\S]*?)<\/div>/)[1].trim().replaceAll('\r\n','\n');
 assert.equal(notice,`<p>안녕하세요! 트위글리(Twigly)입니다.</p>
<p>추가 캐릭터 뽑기 및 뽑기권 구매와 관련하여 많은 문의를 주셔서 안내드립니다.</p>
<h3>🎟️ 무료 뽑기권 지급 안내</h3>
<p>현재 신규 가입 회원 전원에게 무료 뽑기권 1장을 지급해 드리고 있습니다.</p>
<p>무료 뽑기권은 최초 가입 시 1회만 지급되며, 일정 시간이 지나도 자동으로 충전되지 않습니다.</p>
<h3>🐱 추가 캐릭터 뽑기 및 배치 안내</h3>
<p>추후 결제 기능이 도입되면 캐릭터를 추가로 구매할 수 있습니다.</p>
<p>추가로 획득한 캐릭터는 기존에 보유하고 계신 캐릭터와 함께 화면에 배치할 수 있으며, 각 캐릭터에 원하는 기능을 연결하여 사용하실 수 있습니다.</p>
<h3>🗓️ 결제 기능 도입 일정</h3>
<p>현재 결제 기능 도입을 위한 준비를 진행하고 있으며, 결제 연동 및 심사 절차를 고려해 약 1주 정도 소요될 것으로 예상하고 있습니다.</p>
<p>결제 기능이 도입되는 즉시 홈페이지 내 공지사항과 공식 인스타그램(@twigly.official)을 통해 안내해 드릴 예정입니다.</p>
<p>많은 분들께서 기다려 주시는 만큼, 보다 안정적이고 편리하게 추가 뽑기를 이용하실 수 있도록 열심히 준비하고 있으니 조금만 더 기다려 주시면 감사하겠습니다!🙇🏻‍♀️</p>
<p>서비스 공개 이후 보내주시는 많은 관심과 사랑에 진심으로 감사드리며, 앞으로도 더욱 다양한 캐릭터와 편리한 기능으로 찾아뵙겠습니다.</p>
<p>감사합니다.💚</p>`);
});

test('checkout uses the server order and supports the separately deployed payment page',()=>{
 const checkout=read('pay/index.html');
 const pay=read('pay/pay.js');
 assert.match(checkout,/1,900/);
 assert.match(pay,/paymentId: order\.payment_id, orderName: order\.order_name/);
 if(checkout.includes('포트원·KG이니시스')){
  assert.doesNotMatch(pay,/value\.character_id/);
  return;
 }
 assert.match(checkout,/포트원·NHN KCP/);
 assert.doesNotMatch(checkout,/뽑|확률|가챠|랜덤|무작위|영구\s*소장|KG이니시스/);
 const names=vm.runInNewContext(pay.match(/const characters = (\[[^;]+\]);/)[1]);
 assert.equal(names.length,26);
 names.forEach((name,index)=>assert(pricing.includes(`data-character-id="${index}"><h4>${name}</h4>`)));
});
