type Tool = { name: string; description: string; parameters: object };
type Message = { images?: string[]; role: string; content: string; tool_calls?: {function: {name: string; arguments: object}}[] };
type ResponseOutput = { type: string; name?: string; arguments?: string; content?: {type:string; text:string}[] };
type Completed = { status: string; output: ResponseOutput[]; usage?: {input_tokens: number; output_tokens: number} };
export type DevicePrompt = { interruptible?:boolean; ticket: string; messages: Message[]; tools: {function: Tool}[] };

function messageContent(msg:Message) {
  if (!msg.images) return msg.content;
  if (msg.role!=='user' || !Array.isArray(msg.images) || msg.images.length>3) throw new Error('사진을 확인하세요.');
  return [{type:'input_text',text:msg.content}, ...msg.images.map(src=>{
    if(typeof src!=='string'||src.length>900000||!/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+=*$/.test(src)) throw new Error('사진을 확인하세요.');
    return {type:'input_image',image_url:src};
  })];
}
function callNamespace(plan:boolean) { return plan ? {namespace:'wiki'} : {}; }
function callList(msg:Message) { return msg.tool_calls?.slice(0,3) ?? []; }
export function responseBody(prompt: DevicePrompt, model: string, plan: boolean) {
  const input: object[] = [];
  let instructions = '';
  const ids: string[] = [];
  for (const msg of prompt.messages) {
    if (msg.role === 'system') { instructions += msg.content + '\n'; continue; }
    if (msg.role === 'tool') {
      const call_id = ids.shift();
      if (!call_id) throw new Error('도구 응답이 일치하지 않습니다.');
      input.push({type:'function_call_output',call_id,output:msg.content});
      continue;
    }
    if (msg.content) input.push({role:msg.role,content:messageContent(msg)});
    for (const call of callList(msg)) {
      const call_id = 'call_' + input.length;
      ids.push(call_id);
      input.push({type:'function_call',call_id,name:call.function.name,arguments:JSON.stringify(call.function.arguments),
        ...callNamespace(plan)});
    }
  }
  const functions = prompt.tools.map(({function:f}) => ({type:'function',name:f.name,description:f.description,parameters:f.parameters,strict:false}));
  const tools = plan && functions.length ? [{type:'namespace',name:'wiki',description:'위키 문서 검색과 변경 제안',tools:functions}] : functions;
  return {model, instructions:instructions.trim(), input, tools, store:false, stream:true, ...(plan ? {} : {max_output_tokens:2048})};
}

function isComplete(event:{type:string;response?:Completed}) {
  return event.type === 'response.completed' && event.response?.status === 'completed';
}
async function completed(response: Response): Promise<Completed> {
  if (!response.ok || !response.body) throw new Error('모델 연결을 확인하세요.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', size = 0;
  try {
    while (true) {
      const {value,done} = await reader.read();
      if (done || (size += value.length) > 8_388_608) throw new Error('응답을 완료하지 못했습니다.');
      buffer += decoder.decode(value,{stream:true});
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const event = JSON.parse(line.slice(5));
        if (isComplete(event)) return event.response;
        if (['response.failed','response.incomplete','error'].includes(event.type)) throw new Error('모델 응답에 실패했습니다.');
      }
    }
  } finally { await reader.cancel().catch(()=>{}); }
}

export async function inferOnDevice(prompt:DevicePrompt, provider:string, model:string, key:string, transport = fetch, cancel?:AbortSignal) {
  if (!/^[\w.:/-]{1,96}$/.test(model) || !Array.isArray(prompt.messages) || !Array.isArray(prompt.tools)) throw new Error('모델을 확인하세요.');
  const timeout=AbortSignal.timeout(95_000);
  const init = {method:'POST',redirect:'error' as const,signal:cancel ? AbortSignal.any([cancel,timeout]) : timeout};
  init.signal.throwIfAborted();
  if (provider === 'device/ollama') {
    const result = await transport('http://127.0.0.1:11434/api/chat',{...init,headers:{'Content-Type':'application/json'},
      body:JSON.stringify({model,messages:prompt.messages.map(m=>m.images?{...m,images:m.images.map(src=>src.slice(23))}:m),tools:prompt.tools,stream:false,options:{num_predict:2048}})});
    if (!result.ok) throw new Error('Ollama를 확인하세요.');
    const {message,prompt_eval_count,eval_count} = await result.json();
    return {message,prompt_eval_count,eval_count};
  }
  if (!key || !['device/openai','device/chatgpt'].includes(provider)) throw new Error('개인 연결을 확인하세요.');
  const result = await completed(await transport('https://api.openai.com/v1/responses',{...init,
    headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},
    body:JSON.stringify(responseBody(prompt,model,provider==='device/chatgpt'))}));
  const content = result.output.flatMap(item=>item.content ?? []).filter(c=>c.type==='output_text').map(c=>c.text).join('\n');
  const tool_calls = result.output.filter(item=>item.type==='function_call').map(item=>({
    function:{name:item.name,arguments:JSON.parse(item.arguments ?? '{}')},
  }));
  return {message:{content,tool_calls},prompt_eval_count:result.usage?.input_tokens,eval_count:result.usage?.output_tokens};
}
