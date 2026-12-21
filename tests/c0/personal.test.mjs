import test from 'node:test';
import assert from 'node:assert/strict';
import { inferOnDevice, responseBody, signInPlan } from '../../packages/core/dist/index.js';
const prompt={messages:[{role:'system',content:'policy'},{role:'user',content:'question'}],tools:[{function:{name:'search',description:'search',parameters:{type:'object'}}}]};
test('plan usage never falls back to paid API settings',()=>{
 const body=responseBody(prompt,'chosen',true);
 assert.equal(body.stream,true); assert.equal(body.store,false);
 assert.equal(body.instructions,'policy');assert.equal(body.tools[0].type,'namespace');
 assert.equal('max_output_tokens' in body,false);
});
test('API key is only sent to OpenAI, completion converted to device response',async()=>{
 const result=await inferOnDevice(prompt,'device/openai','chosen','test-secret',async(url,init)=>{
 assert.equal(url,'https://api.openai.com/v1/responses');
 assert.equal(init.headers.Authorization,'Bearer test-secret');assert.equal(init.redirect,'error');
 assert(!init.body.includes('test-secret'));
 return new Response('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',output:[{type:'function_call',name:'search',arguments:'{}'}]}})+'\n\n');
 });
 assert.equal(result.message.tool_calls[0].function.name,'search');assert(!JSON.stringify(result).includes('test-secret'));
});
test('Ollama endpoint stays local and never receives a credential',async()=>{
 await inferOnDevice(prompt,'device/ollama','my-model','secret',async(url,init)=>{
 assert.equal(url,'http://127.0.0.1:11434/api/chat');assert(!JSON.stringify(init).includes('secret'));
 return Response.json({message:{content:'local'}});
 });
});
test('denial on a loopback sign-in closes the attempt without exchanging a code',async()=>{
 let checked=false;
 await assert.rejects(signInPlan('urn:uuid:'+crypto.randomUUID(),async url=>{
 const auth=new URL(url);const params=auth.searchParams;
 assert.equal(auth.origin,'https://auth.openai.com');assert.equal(params.get('code_challenge_method'),'S256');
 const cb=new URL(params.get('redirect_uri'));assert.equal(cb.hostname,'127.0.0.1');
 cb.searchParams.set('state','incorrect');assert.equal((await fetch(cb)).status,400);
 cb.searchParams.set('state',params.get('state'));cb.searchParams.set('error','access_denied');
 checked=true;await fetch(cb);
 }));
 assert.equal(checked,true);
});

const plan={client:'issued',sub:'user',access:'old-access',refresh:'old-refresh',expires:0,hint:'identity'};
test('plan refresh rotates credentials and preserves the grant',async()=>{
 const {renewPlan,planCatalog}=await import('../../packages/core/dist/index.js');
 const next=await renewPlan(plan,async(url,init)=>{
  assert.equal(url,'https://auth.openai.com/api/accounts/oauth/token');
  assert.equal(init.redirect,'error');
  assert.deepEqual(Object.fromEntries(init.body),{client_id:'issued',grant_type:'refresh_token',refresh_token:'old-refresh',resource:'https://api.openai.com/v1'});
  return Response.json({access_token:'new-access',refresh_token:'new-refresh',expires_in:3600});
 });
 assert.equal(next.refresh,'new-refresh');
 assert.equal(await renewPlan(next,()=>assert.fail()),next);
 const list=await planCatalog(next,async(url,init)=>{
  assert.equal(url,'https://api.openai.com/v1/models');
  assert.equal(init.headers.Authorization,'Bearer new-access');
  return Response.json({models:[{visibility:'hidden'},{visibility:'list',slug:'chosen',display_name:'Chosen'}]});
 });
 assert.deepEqual(list,[{id:'chosen',label:'Chosen'}]);
 const result=await inferOnDevice(prompt,'device/chatgpt',list[0].id,next.access,async(url,init)=>{
  assert.equal(url,'https://api.openai.com/v1/responses');
  assert.equal(init.headers.Authorization,'Bearer new-access');
  assert.equal(JSON.parse(init.body).model,'chosen');
  return new Response('data: '+JSON.stringify({type:'response.completed',response:{status:'completed',output:[{content:[{type:'output_text',text:'hi'}]}]}})+'\n\n');
 });
 assert.equal(result.message.content,'hi');
});
test('expired or reduced grants never use a paid API fallback',async()=>{
 const {renewPlan}=await import('../../packages/core/dist/index.js');
 await assert.rejects(renewPlan({...plan,refresh:undefined},()=>assert.fail()),/다시 연결/);
 await assert.rejects(renewPlan(plan,async()=>Response.json({access_token:'other',expires_in:100,scope:'openid'})),/구독 권한/);
});
test('plan signout only sends the refresh token to the issuer',async()=>{
 const {revokePlan}=await import('../../packages/core/dist/index.js');
 const issuer='https://auth.openai.com';
 const discovery=endpoint=>Response.json({issuer,revocation_endpoint:endpoint});
 assert.equal(await revokePlan(plan,async(url,init)=>{
  if(url.endsWith('openid-configuration'))return discovery(issuer+'/revoke');
  assert.equal(url,issuer+'/revoke');
  assert.deepEqual(Object.fromEntries(init.body),{client_id:'issued',token_type_hint:'refresh_token',token:'old-refresh'});
  return new Response('');
 }),true);
 let calls=0;
 assert.equal(await revokePlan(plan,async()=>{calls++;return discovery('https://example.org/revoke');}),false);
 assert.equal(calls,1);
});

test('photos are sent as inline image inputs for plan and API, never external links',()=>{
 const image='data:image/jpeg;base64,/9j/2Q==';
 const bodyFor=(src,plan)=>responseBody({...prompt,messages:[{role:'user',content:'사진',images:[src]}]},'chosen',plan);
 for (const plan of [true,false]) {
   assert.deepEqual(bodyFor(image,plan).input[0].content,[{type:'input_text',text:'사진'},{type:'input_image',image_url:image}]);
   assert.throws(()=>bodyFor('https://example.org/image',plan));
 }
});

test('stopping a wiki task aborts inference and prevents dispatch after a late model lookup', async () => {
  const prompt={ticket:'sample',messages:[],tools:[]};
  const cancel=new AbortController();
  let calls=0;
  const transport=async (_url, init)=>{
    calls++;
    return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}));
  };
  const active=inferOnDevice(prompt,'device/openai','chosen','test-key',transport,cancel.signal);
  cancel.abort();
  await assert.rejects(active,{name:'AbortError'});
  await assert.rejects(inferOnDevice(prompt,'device/chatgpt','chosen','test-key',transport,cancel.signal),{name:'AbortError'});
  assert.equal(calls,1);
});
