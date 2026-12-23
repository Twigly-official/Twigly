const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const {start,outcome,validConfig,configURL,CHARACTERS}=require('../dist/pay/review/review.js');
const {handler}=require('../serve-local.cjs');
const read=file=>fs.readFileSync(path.join(__dirname,'..','dist',file),'utf8').replaceAll('\r\n','\n');
const page=read('pay/review/index.html');
const pricing=read('pricing/index.html');
const CONFIG={storeId:'store-dummy',channelKey:'channel-key-dummy'};
const BUYER={name:'홍길동',phone:'010-0000-0000',email:'test@example.com'};
const flush=()=>new Promise(resolve=>setImmediate(resolve));

function element(){return {textContent:'',hidden:false,checked:false,disabled:false,dataset:{},handlers:{},value:'',attributes:{},setAttribute(name,value){this.attributes[name]=value;},focus(){this.focused=true;},addEventListener(type,fn){this.handlers[type]=fn;}};}
async function open(options={}){
 const elements={},calls=[],sdkLoads=[],configLoads=[];let config=options.config;
 const get=id=>elements[id]??=element();
 get('review-result').hidden=true;get('review-error').hidden=true;get('review-reload').hidden=true;
 Object.entries(options.buyer??BUYER).forEach(([key,value])=>{get(`pay-${key}`).value=value;});
 const radios=CHARACTERS.map((_,index)=>Object.assign(element(),{value:String(index),checked:index===0}));
 const PortOne={requestPayment:async request=>{calls.push(request);return options.respond?options.respond(request):{paymentId:request.paymentId};}};
 let stored=options.stored??null,cleared=false;
 await start({
  document:{getElementById:get,querySelectorAll:()=>radios},
  uuid:()=>'3f2b8c1e-8a4d-4c2b-9f1e-0123456789ab',pageURL:()=>'http://127.0.0.1:4173/pay/review/',
  search:()=>options.search??'',clearSearch:()=>{cleared=true;},remember:id=>{stored=id;},recall:()=>stored,
  hostname:()=>options.hostname??'127.0.0.1',
  loadConfig:async url=>{configLoads.push(url);if(config===undefined)return CONFIG;if(config===null)throw new Error('503');return config;},
  loadSdk:async url=>{sdkLoads.push(url);if(options.sdkFails?.(sdkLoads.length))throw new Error('load');return PortOne;}
 });
 await flush();
 const agree=()=>{get('review-consent-all').checked=true;get('review-consent-all').handlers.change();};
 const pay=()=>get('review-form').handlers.submit({preventDefault(){}});
 const reload=value=>{config=value;return get('review-reload').handlers.click();};
 return {get,radios,calls,sdkLoads,configLoads,reload,agree,pay,cleared:()=>cleared};
}

test('pay is locked until every consent is checked and sends the chosen character and buyer',async()=>{
 const ui=await open();
 assert.equal(ui.get('review-submit').disabled,true);
 await ui.pay();assert.equal(ui.calls.length,0);
 ui.agree();assert.equal(ui.get('review-submit').disabled,false);
 ui.get('review-consent-terms').checked=false;ui.get('review-consent-terms').handlers.change();
 assert.equal(ui.get('review-submit').disabled,true);assert.equal(ui.get('review-consent-all').checked,false);
 ui.agree();
 ui.radios[0].checked=false;ui.radios[22].checked=true;ui.radios[22].handlers.change();
 assert.equal(ui.get('review-order-name').textContent,'Twigly 동물 위젯 사막여우');
 await ui.pay();
 assert.deepEqual(ui.calls,[{...CONFIG,paymentId:'review-3f2b8c1e8a4d4c2b9f1e0123456789ab',orderName:'Twigly 동물 위젯 사막여우',totalAmount:1900,currency:'KRW',payMethod:'CARD',customer:{fullName:'홍길동',phoneNumber:'01000000000',email:'test@example.com'},redirectUrl:'http://127.0.0.1:4173/pay/review/'}]);
 assert(ui.calls[0].paymentId.length<=40);
 assert.equal(ui.get('review-result').dataset.state,'done');
 assert.match(ui.get('review-result-text').textContent,/실제 구매가 아니며 지급된 동물 위젯은 없어요/);
 ui.get('review-retry').handlers.click();
 assert.equal(ui.get('review-checkout').hidden,false);assert.equal(ui.get('review-submit').disabled,false);
});

test('missing or malformed buyer fields never open the window and use the /pay/ messages',async()=>{
 const payScript=read('pay/pay.js');
 for(const [change,key,message] of [
  [{name:''},'name','이름을 입력해 주세요. (한글 10자 이내)'],[{name:'가나다라마바사아자차카'},'name','이름을 입력해 주세요. (한글 10자 이내)'],
  [{phone:''},'phone','휴대폰 번호를 숫자로 정확히 입력해 주세요.'],[{phone:'02-123-4567'},'phone','휴대폰 번호를 숫자로 정확히 입력해 주세요.'],
  [{email:''},'email','이메일 주소를 정확히 입력해 주세요.'],[{email:'test@example'},'email','이메일 주소를 정확히 입력해 주세요.']
 ]){
  const ui=await open({buyer:{...BUYER,...change}});ui.agree();await ui.pay();
  assert.equal(ui.calls.length,0);assert.equal(ui.get('review-error').textContent,message);assert(payScript.includes(message));
  assert.equal(ui.get(`pay-${key}`).attributes['aria-invalid'],'true');assert.equal(ui.get(`pay-${key}`).focused,true);
  ui.get(`pay-${key}`).value=BUYER[key];await ui.pay();
  assert.equal(ui.calls.length,1);assert.equal(ui.get(`pay-${key}`).attributes['aria-invalid'],'false');
 }
});

test('buyer fields and the pre-payment notice match /pay/',()=>{
 const pay=read('pay/index.html');
 const part=(source,pattern)=>source.match(pattern)[1];
 const buyer=/(<fieldset class="pay-buyer">[\s\S]*?<\/fieldset>)/;
 assert.equal(part(page,buyer),part(pay,buyer));
 assert.equal(part(page,/id="review-terms">([^<]*)</),part(pay,/id="pay-terms">([^<]*)</));
 assert.equal(part(page,/id="review-privacy-summary">([^<]*)</),part(pay,/id="pay-privacy-summary">([^<]*)</));
});

test('policy links and the privacy consent match /pay/ except for the path depth',()=>{
 const pay=read('pay/index.html').replaceAll('"../','"../../');
 const nav=/<nav id="pay-doc-links"[\s\S]*?<\/nav>/;
 assert.equal(page.match(nav)[0],pay.match(nav)[0]);
 const processing=/<a [^>]*#portone-processing"[\s\S]*?<\/a>/;
 assert.equal(page.match(processing)[0],pay.match(processing)[0]);
 const consent=/\(필수\) 개인정보[^<]*/;
 assert.equal(page.match(consent)[0],pay.match(consent)[0]);
 assert.match(page,/테스트 결제 진행에 동의합니다/);
 assert.equal(page.split('#service-delivery').length,2);
});

test('the privacy policy names the same payment agency as the review page',()=>{
 const policies=read('policies.html');
 assert.doesNotMatch(policies,/KCP|케이씨피/);
 const privacy=policies.slice(policies.indexOf('id="privacy"'),policies.indexOf('id="refund"'));
 assert.match(privacy.slice(privacy.indexOf('id="portone-processing"')),/<td>한국정보통신 주식회사\(KICC\)<\/td><td>카드 결제 처리 및 결제 대행<\/td>/);
 assert.match(page,/처리위탁\(포트원·KICC\) 동의/);
});

test('a double click opens one window',async()=>{
 let finish;const ui=await open({respond:request=>new Promise(resolve=>{finish=()=>resolve({paymentId:request.paymentId});})});
 ui.agree();const first=ui.pay();await ui.pay();await flush();
 assert.equal(ui.calls.length,1);assert.equal(ui.get('review-submit').disabled,true);
 finish();await first;assert.equal(ui.get('review-result').dataset.state,'done');
});

test('cancel, failure, thrown error and empty or foreign results never look completed',async()=>{
 for(const [respond,state] of [
  [()=>({code:'FAILURE_TYPE_PG',message:'사용자가 결제를 취소하였습니다'}),'cancelled'],
  [()=>({code:'FAILURE_TYPE_PG',message:'<b>x</b>'}),'failed'],
  [()=>{throw new Error('boom');},'failed'],
  [()=>undefined,'unknown'],
  [()=>({paymentId:'other'}),'unknown']
 ]){
  const ui=await open({respond});ui.agree();await ui.pay();
  assert.equal(ui.get('review-result').dataset.state,state);
  assert.match(ui.get('review-result-text').textContent,/지급된 동물 위젯은 없어요/);
  assert.doesNotMatch(ui.get('review-result-text').textContent,/<b>|마쳤어요/);
 }
});

test('missing, malformed or wrongly prefixed settings show an error and keep pay locked',async()=>{
 for(const config of [null,{},{storeId:'store-a',channelKey:'sb_secret_a'},{storeId:'x',channelKey:'channel-key-a'}]){
  const ui=await open({config});ui.agree();
  assert.equal(ui.get('review-error').hidden,false);assert.match(ui.get('review-error').textContent,/^지금은 심사용 결제창을 열 수 없어요/);assert.equal(ui.get('review-reload').hidden,false);assert.equal(ui.sdkLoads.length,0);
  assert.equal(ui.get('review-submit').disabled,true);await ui.pay();assert.equal(ui.calls.length,0);
 }
 assert.deepEqual(validConfig({...CONFIG,extra:1}),CONFIG);
});

test('the public site uses the function, local previews the untracked file, and a failure can be retried',async()=>{
 const API='https://ygovjotfqiawjidbvsya.supabase.co/functions/v1/review-channel';
 assert(read('pay/pay.js').includes(new URL(API).origin));
 for(const [host,url] of [['127.0.0.1','channel.local.json'],['twigly-official.github.io',API],['127.0.0.1.example',API],['192.0.2.1',API]]) assert.equal(configURL(host),url);
 const ui=await open({hostname:'twigly-official.github.io',config:null});ui.agree();
 assert.deepEqual(ui.configLoads,[API]);
 await ui.pay();assert.equal(ui.calls.length,0);
 await ui.reload(null);assert.equal(ui.get('review-submit').disabled,true);assert.equal(ui.get('review-reload').hidden,false);
 await ui.reload({store_id:CONFIG.storeId,channel_key:CONFIG.channelKey});
 assert.deepEqual(ui.configLoads,[API,API,API]);
 assert.equal(ui.get('review-error').hidden,true);assert.equal(ui.get('review-reload').hidden,true);assert.equal(ui.get('review-submit').disabled,false);
 await ui.pay();assert.equal(ui.calls[0].storeId,CONFIG.storeId);assert.equal(ui.calls[0].channelKey,CONFIG.channelKey);assert(!('store_id' in ui.calls[0]));
 assert.doesNotMatch(read('pay/review/review.js'),/console\./);
});

test('an SDK load failure is reported and retried on the next click',async()=>{
 const ui=await open({sdkFails:count=>count<=2});ui.agree();
 await ui.pay();assert.match(ui.get('review-error').textContent,/결제 모듈/);assert.equal(ui.calls.length,0);
 assert.equal(ui.get('review-submit').disabled,false);
 await ui.pay();assert.equal(ui.calls.length,1);assert.equal(ui.sdkLoads.length,3);
});

test('mobile redirect return is matched to this tab and the query is cleared',async()=>{
 const done=await open({search:'?paymentId=review-1',stored:'review-1'});
 assert.equal(done.get('review-result').dataset.state,'done');assert.equal(done.cleared(),true);
 assert.equal((await open({search:'?paymentId=review-1'})).get('review-result').dataset.state,'unknown');
 assert.equal((await open({search:'?paymentId=review-1&code=FAILURE_TYPE_PG&message=취소',stored:'review-1'})).get('review-result').dataset.state,'cancelled');
 assert.equal((await open()).get('review-result').hidden,true);
 assert.equal(outcome(null,null).state,'unknown');
});

test('page and pricing link: noindex, price, catalog, notices, business info and no channel value',()=>{
 assert.match(pricing,/href="\.\.\/pay\/review\/">결제 심사용 테스트 결제창 확인하기</);
 assert(pricing.indexOf('id="payment-review"')>pricing.lastIndexOf('pricing-character-card'));
 assert.match(page,/name="robots" content="noindex, nofollow"/);
 assert.match(page,/1,900원/);assert.match(page,/사업자등록번호/);assert.match(page,/동물 위젯은 지급되지 않아요/);
 assert.equal(CHARACTERS.length,26);
 CHARACTERS.forEach((name,index)=>{
  assert(pricing.includes(`data-character-id="${index}"><h4>${name}</h4>`));
  assert.match(page,new RegExp(`value="${index}"[^\\n]*native-photo-${String(index).padStart(2,'0')}\\.png[^\\n]*<span>${name}</span>`));
 });
 for(const source of [page,pricing,read('pay/review/review.js')]) assert.doesNotMatch(source,/(?:store|channel-key)-[0-9a-f]{8}-/);
 for(const [,target] of page.matchAll(/(?:href|src)="(\.\.?\/[^"#?]*|review[^"#?]*)/g)) assert(fs.existsSync(path.join(__dirname,'../dist/pay/review',target)),target);
 for(const [,hash] of page.matchAll(/policies\.html#([\w-]+)/g)) assert(read('policies.html').includes(`id="${hash}"`),hash);
});

test('the local server serves dist only',async()=>{
 const server=http.createServer(handler);
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const get=(url,method='GET')=>new Promise((resolve,reject)=>http.request({host:'127.0.0.1',port:server.address().port,path:url,method},response=>{response.resume();response.on('end',()=>resolve(response));}).on('error',reject).end());
 try{
  assert.equal((await get('/pay/review/')).statusCode,200);
  const redirect=await get('/pay/review?paymentId=a');
  assert.equal(redirect.statusCode,301);assert.equal(redirect.headers.location,'/pay/review/?paymentId=a');
  assert.equal((await get('/none.json')).statusCode,404);
  for(const url of ['/../AGENTS.md','/%2e%2e/AGENTS.md','/..%2fAGENTS.md','/..%5cAGENTS.md']) assert.notEqual((await get(url)).statusCode,200,url);
  assert.equal((await get('/','POST')).statusCode,405);
 }finally{server.close();}
});
