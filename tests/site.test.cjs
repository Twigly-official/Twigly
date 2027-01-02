const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const {handler}=require('../serve-local.cjs');
const read=file=>fs.readFileSync(path.join(__dirname,'..','dist',file),'utf8').replaceAll('\r\n','\n');

test('the privacy policy names the same payment agency as the checkout page',()=>{
 const policies=read('policies.html');
 assert.doesNotMatch(policies,/KCP|케이씨피/);
 const privacy=policies.slice(policies.indexOf('id="privacy"'),policies.indexOf('id="refund"'));
 assert.match(privacy.slice(privacy.indexOf('id="portone-processing"')),/<td>한국정보통신 주식회사\(KICC\)<\/td><td>카드 결제 처리 및 결제 대행<\/td>/);
 assert.match(read('pay/index.html'),/처리위탁\(포트원·KICC\) 동의/);
});

test('the payment review page and its pricing link are gone while the checkout page stays',()=>{
 assert(!fs.existsSync(path.join(__dirname,'../dist/pay/review')));
 assert.doesNotMatch(read('pricing/index.html'),/payment-review|pay\/review|심사용/);
 for(const file of ['index.html','pay.css','pay.js']) assert(fs.existsSync(path.join(__dirname,'../dist/pay',file)),file);
});

test('the local server serves dist only',async()=>{
 const server=http.createServer(handler);
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const get=(url,method='GET')=>new Promise((resolve,reject)=>http.request({host:'127.0.0.1',port:server.address().port,path:url,method},response=>{response.resume();response.on('end',()=>resolve(response));}).on('error',reject).end());
 try{
  assert.equal((await get('/pay/')).statusCode,200);
  const redirect=await get('/pay?payment_id=a');
  assert.equal(redirect.statusCode,301);assert.equal(redirect.headers.location,'/pay/?payment_id=a');
  assert.equal((await get('/pay/review/')).statusCode,404);
  assert.equal((await get('/none.json')).statusCode,404);
  for(const url of ['/../AGENTS.md','/%2e%2e/AGENTS.md','/..%2fAGENTS.md','/..%5cAGENTS.md']) assert.notEqual((await get(url)).statusCode,200,url);
  assert.equal((await get('/','POST')).statusCode,405);
 }finally{server.close();}
});
