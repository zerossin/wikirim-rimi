import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const direct = 'chatgpt.tokens.use.direct';
const random = () => randomBytes(32).toString('base64url');
export type PlanAccount = {client:string; hint:string; sub:string; refresh?:string; email?:string|undefined; access:string; expires:number};
export async function installationId(path:string) {
  try { await writeFile(path,'urn:uuid:'+randomUUID(),{flag:'wx',mode:0o600}); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  const id=await readFile(path,'utf8');
  if (!/^urn:uuid:[0-9a-f-]{36}$/.test(id)) throw new Error('기기 등록 정보를 확인하세요.');
  return id;
}
export async function signInPlan(host:string, open:(url:string)=>Promise<void>, previous?:Pick<PlanAccount,"sub"|"client"> & {hint?:string}): Promise<PlanAccount> {
  const state=random(), nonce=random(), verifier=random();
  const callback=createServer();
  const timeout=AbortSignal.timeout(180_000);
  try {
    await new Promise<void>((ok,fail)=>{callback.once('error',fail);callback.listen(0,'127.0.0.1',ok);});
    const addr=callback.address();
    if(!addr || typeof addr==='string') throw new Error();
    const redirect_uri='http://127.0.0.1:'+addr.port+'/auth/callback';
    const params=new URLSearchParams({client_id:previous?.client ?? 'dynamic_agent_client',ext_agent_host_id:host,
      ...(previous ? (previous.hint ? {id_token_hint:previous.hint} : {}) : {agent_name_hint:'리미 데스크톱'}),
      scope:'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke',redirect_uri,resource,
      response_type:'code',state,nonce,code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url')});
    const {code,client_id}=await new Promise<{code:string;client_id:string}>((ok,fail)=>{
      timeout.addEventListener('abort',()=>fail(new Error()),{once:true});
      callback.on('request',(req,res)=>{
        const url=new URL(req.url ?? '/',redirect_uri);
        res.setHeader('Cache-Control','no-store');
        if(req.method!=='GET'||req.headers.host!==url.host||url.origin+url.pathname!==redirect_uri||url.searchParams.get('state')!==state) {
          res.writeHead(400).end();return;
        }
        const code=url.searchParams.get('code'),client_id=url.searchParams.get('client_id') ?? previous?.client;
        res.setHeader('Content-Type','text/plain; charset=utf-8');
        res.end('리미 데스크톱에서 연결 결과를 확인하세요.');
        if(url.searchParams.has('error') || !code || !client_id || client_id==='dynamic_agent_client' || (previous && previous.client!==client_id)) fail(new Error());
        else ok({code,client_id});
      });
      void open(issuer+'/api/accounts/authorize?'+params).catch(fail);
    });
    const options={redirect:'error' as const,signal:AbortSignal.timeout(20_000)};
    const response=await fetch(issuer+'/api/accounts/oauth/token',{...options,method:'POST',
      body:new URLSearchParams({client_id,grant_type:'authorization_code',resource,code,code_verifier:verifier,redirect_uri})});
    if(!response.ok) throw new Error();
    const token=await response.json();
    if(!token.scope?.split(' ').includes(direct)||!token.access_token||!(token.expires_in>0)) throw new Error();
    const meta=await (await fetch(issuer+'/.well-known/openid-configuration',options)).json();
    if(meta.issuer!==issuer||new URL(meta.jwks_uri).origin!==issuer) throw new Error();
    const {payload}=await jwtVerify(token.id_token,createRemoteJWKSet(new URL(meta.jwks_uri)),{
      issuer,audience:client_id,requiredClaims:['exp','sub','nonce'],algorithms:['RS256']});
    if(payload.nonce!==nonce || !payload.sub || (previous && previous.sub!==payload.sub)) throw new Error();
    return {client:client_id,hint:token.id_token,sub:payload.sub,refresh:token.refresh_token,email:typeof payload.email==='string'?payload.email:undefined,access:token.access_token,expires:Date.now()+token.expires_in*1000};
  } finally {callback.close();callback.closeAllConnections();}
}
export async function planCatalog(account:PlanAccount, transport=fetch) {
  if(account.expires<=Date.now()) throw new Error();
  const response=await transport(resource+'/models',{headers:{Authorization:'Bearer '+account.access},redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!response.ok) throw new Error();
  const data=await response.json() as {models:{visibility:string;slug:string;display_name:string}[]};
  return data.models.filter(m=>m.visibility==='list').map(m=>({id:m.slug,label:m.display_name}));
}

export async function renewPlan(account:PlanAccount, transport=fetch):Promise<PlanAccount> {
  if(account.access && account.expires>Date.now()+60_000) return account;
  if(!account.refresh || !account.client || account.client==='dynamic_agent_client') throw new Error('ChatGPT에 다시 연결해 주세요.');
  const response=await transport(issuer+'/api/accounts/oauth/token',{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    body:new URLSearchParams({grant_type:'refresh_token',client_id:account.client,refresh_token:account.refresh,resource}),
  });
  if(!response.ok) throw new Error('ChatGPT에 다시 연결해 주세요.');
  const token=await response.json();
  if(typeof token.access_token!=='string'||!token.access_token||!Number.isFinite(token.expires_in)||token.expires_in<=0 ||
    (token.scope!==undefined && !token.scope.split(' ').includes(direct))) throw new Error('ChatGPT 구독 권한을 확인해 주세요.');
  return {...account,access:token.access_token,refresh:token.refresh_token ?? account.refresh,expires:Date.now()+token.expires_in*1000};
}

export async function revokePlan(account:PlanAccount, transport=fetch) {
  if(!account.refresh) return false;
  for(let attempt=0;attempt<2;attempt++){
    if(attempt) await new Promise(resolve=>setTimeout(resolve,500));
    try {
      const options={redirect:'error' as const,signal:AbortSignal.timeout(5000)};
      const discovery=await transport(issuer+'/.well-known/openid-configuration',options);
      if(!discovery.ok) continue;
      const meta=await discovery.json();
      if(meta.issuer!==issuer || new URL(meta.revocation_endpoint).origin!==issuer) return false;
      const result=await transport(meta.revocation_endpoint,{...options,method:'POST',
        body:new URLSearchParams({token:account.refresh!,token_type_hint:'refresh_token',client_id:account.client})});
      if(result.status<500) return result.status===200;
    } catch { /* Retry transient discovery or revocation failures once. */ }
  }
  return false;
}
