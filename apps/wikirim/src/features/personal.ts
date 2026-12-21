import { inferOnDevice, installationId, renewPlan, revokePlan, planCatalog, signInPlan, type DevicePrompt, type PlanAccount, type SourceScope } from '@companion/core';
import type { SecretStore } from '@companion/core/electron';

// Each IPC call gets a fresh PersonalModels instance. Serialize rotating credentials across calls.
let pending=Promise.resolve();
function exclusive<T>(run:()=>Promise<T>) {
  const result=pending.then(run);
  pending=result.then(()=>{},()=>{});
  return result;
}
export class PersonalModels {
  constructor(private options:{secrets:SecretStore;open:(url:string)=>Promise<void>;planHost?:string;fetch?:typeof fetch},
    private current:()=>SourceScope) {}
  private keys() {
    const scope={...this.current(),rootId:'_',viewId:'_'};
    return {api:{scope,name:'rimi-api' as const},plan:{scope,name:'rimi-chatgpt' as const}};
  }
  configure(action:string, value:string) {
    return exclusive(()=>this.update(action,value));
  }
  private async account(plan:ReturnType<PersonalModels['keys']>['plan']) {
    const {secrets}=this.options;
    const raw=await secrets.get(plan);
    if(!raw) return;
    const prior:PlanAccount=JSON.parse(raw);
    if(!prior.access) return;
    const account=await renewPlan(prior,this.options.fetch);
    if(account!==prior && await secrets.get(plan)===raw) await secrets.set(plan,JSON.stringify(account));
    this.current();
    return account;
  }
  private async update(action:string, value:string) {
    let unconfirmed=false;
    const {secrets,planHost,open}=this.options;
    const {api,plan}=this.keys();
    if(action==='save'){
      if(!/^sk-[\w-]{12,500}$/.test(value)) throw new Error('API 키를 확인하세요.');
      await secrets.set(api,value);
    } else if(action==='forget') await secrets.delete(api);
    else if(action==='logout'){
      const raw=await secrets.get(plan);
      if(raw){
        const account:PlanAccount=JSON.parse(raw);
        if(account.access) unconfirmed=!await revokePlan(account,this.options.fetch);
        await secrets.set(plan,JSON.stringify({client:account.client,sub:account.sub}));
      }
    }
    else if(action==='login' && planHost) {
      const prior=await secrets.get(plan);
      const account=await signInPlan(await installationId(planHost),open,prior ? JSON.parse(prior) : undefined);
      this.current();
      await secrets.set(plan,JSON.stringify(account));
    } else if(action!=='status') throw new Error();
    return this.status(unconfirmed);
  }
  private async status(unconfirmed:boolean) {
    const {secrets,planHost}=this.options;
    const {api,plan}=this.keys();
    const raw=planHost && await secrets.get(plan);
    const token:PlanAccount|undefined=raw ? JSON.parse(raw) : undefined;
    const models=token?.access ? await this.account(plan).then(a=>a ? planCatalog(a,this.options.fetch) : []).catch(()=>[]) : [];
    this.current();
    return {api:!!await secrets.get(api),plan:!!planHost,linked:!!token?.access,email:token?.email,unconfirmed,models,memory:secrets.persistence==='memory'};
  }
  async generate(provider:string, id:string, prompt:DevicePrompt, cancel?:AbortSignal) {
    const {api,plan}=this.keys();
    let key='';
    if(provider==='device/openai') key=await this.options.secrets.get(api) ?? '';
    if(provider==='device/chatgpt'){
      if(!this.options.planHost) throw new Error();
      const account=await exclusive(()=>this.account(plan));
      if(!account || !(await planCatalog(account,this.options.fetch)).some(m=>m.id===id)) throw new Error();
      key=account.access;
    }
    this.current();
    return inferOnDevice(prompt,provider,id,key,this.options.fetch,cancel);
  }
}
