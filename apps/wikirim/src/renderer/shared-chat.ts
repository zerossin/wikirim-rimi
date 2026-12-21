import {
  Monitor,
  Trees,
  RefreshCw,
  ExternalLink,
  ChevronRight,
  Plug,
  X,
  KeyRound,
  UserRound,
} from 'lucide-react';
import {
  RimiModelPicker,
  RimiHeader,
  RimiComposer, useRimiRun,
  RimiMemory,
  RimiMessage,
  RimiOutgoing,
} from '@companion/core/react';
import {
  createElement as h,
  useEffect,
  useLayoutEffect,
  useState,
  useRef,
  type ChangeEvent,
} from 'react';
import type { WikirimBridge, SharedState } from '../features/contracts.js';
import type { SourceScope } from '@companion/core';

type ChatProps = {
  openWikiSettings?: () => void;
  bridge: WikirimBridge;
  source: SourceScope;
};
export function SharedChat(props: ChatProps) {
  const {bridge,source}=props;
  const [accountError,setError]=useState('');
  const [personal, setPersonal] =
    useState<Awaited<ReturnType<WikirimBridge['personalSettings']>>>();
  const relay = useDesktopRelay(bridge, source, personal, setError);
  useEffect(() => {
    let live = true;
    void bridge
      .personalSettings(source, 'status', '')
      .then((v) => {
        if (live) setPersonal(v);
      })
      .catch(() => { if (live) setError('개인 AI 연결 정보를 불러오지 못했어요. 위키를 다시 열어 주세요.'); });
    return () => {
      live = false;
    };
  }, [source.serverId, source.accountId, source.viewId]);
  return h(WikiChat,{...props, key:JSON.stringify([source.rootId,source.viewId]),personal,setPersonal,relay,accountError});
}

function WikiChat({bridge,source,openWikiSettings,personal,setPersonal,relay,accountError}:ChatProps & {
  personal: Awaited<ReturnType<WikirimBridge['personalSettings']>> | undefined;
  setPersonal:(value:Awaited<ReturnType<WikirimBridge['personalSettings']>>)=>void;
  relay: ReturnType<typeof useDesktopRelay>;
  accountError:string;
}) {
  const [data, setData] = useState<SharedState>();

  const [older, setOlder] = useState<SharedState['turns']>([]);
  const loading = useRef(false);
  const offset = useRef<number | null>(null);
  const follow = useRef(true);
  const [typing,setTyping] = useState(false);
  const [note, setNote] = useState('');
  const [kind, setKind] = useState('wiki');
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  const [deviceModel, setDeviceModel] = useState('');
  const local = model.startsWith('device/');
  const [error, setError] = useState('');

  const [fresh,setFresh]=useState<number>();
  const [sending, setSending] = useState('');
  const [busy, setBusy] = useState(false);
  const settings = useRef<HTMLDialogElement>(null);
  const generation = useRef(0);
  const [personalError,setPersonalError] = useState('');
  async function configure(action: string) {
    if (action === 'logout' || action === 'login') relay.stop();
    setBusy(true);
    setPersonalError('');
    try {
      const state = await bridge.personalSettings(
        source,
        action,
        action === 'save' ? key : '',
      );
      setPersonal(state);
      if (state.unconfirmed)
        setPersonalError(
          '이 기기에서 연결을 해제했어요. ChatGPT 설정에서도 리미의 접근 권한을 확인해 주세요.',
        );
      setKey('');
      setModel('');
      setDeviceModel('');
      if (action === 'save') {
        setModel('device/openai');
        setDeviceModel('gpt-6-luna');
        settings.current?.close();
      }
      if (action === 'login' && state.models.length) {
        setModel('device/chatgpt');
        setDeviceModel(state.models[0]!.id);
        settings.current?.close();
      }
      if (action === 'login' && !state.models.length)
        setPersonalError(
          'ChatGPT에서 구독 사용 권한과 이용 가능한 모델을 확인해 주세요.',
        );
    } catch {
      setPersonalError('개인 모델 연결을 확인하세요.');
    } finally {
      setBusy(false);
    }
  }
  const thread = data?.thread;
  const pending =
    !!thread?.leaseUntil && Date.parse(thread.leaseUntil) > Date.now();
  const log = useRef<HTMLDivElement>(null);
  const latest = data?.turns ?? [];
  const turns = [
    ...older.filter((t) => t.sequence < (latest[0]?.sequence ?? 0)),
    ...latest,
  ];
  const first = turns[0]?.sequence ?? 0;
  async function earlier() {
    if (busy || !thread || first <= 1 || loading.current || !log.current) return;
    const ticket = generation.current;
    loading.current = true;
    try {
      const page = await bridge.sharedChat(source, {
        action: 'read',
        threadId: thread.id,
        before: first,
      });
      if (ticket !== generation.current || !log.current) return;
      offset.current = log.current.scrollHeight - log.current.scrollTop;
      setOlder((old) => [...page.turns, ...old]);
    } catch {
      setError('앞선 메시지를 불러오지 못했습니다.');
    } finally {
      loading.current = false;
    }
  }
  useLayoutEffect(() => {
    const el = log.current;
    if (!el) return;
    if (offset.current !== null) {
      el.scrollTop = el.scrollHeight - offset.current;
      offset.current = null;
    } else if (follow.current) el.scrollTop = el.scrollHeight;
  }, [first, thread?.version, sending, pending]);
  const running = useRimiRun<SharedState>(
    requestId => bridge.sharedChat(source,{action:'interrupt',threadId:thread?.id,version:thread?.version,requestId}),
    setData,thread?.activeRequestId,
  );
  async function run(action: string, extra: object = {}) {
    if (busy) return;
    const ticket = ++generation.current;
    if (action === 'send') setSending((extra as {text:string}).text);
    setBusy(true);
    setError('');
    try {
      const request = () => bridge.sharedChat(source, {
        action,
        threadId: thread?.id,
        ...extra,
        ...(local && action === 'send' ? { deviceModel } : {}),
      });
      const next=action==='send' ? await running.send((extra as {requestId:string}).requestId,request) : await request();
      if (generation.current !== ticket) return;
      if (next.interrupted) {setData(next);return false;}
      if (action === 'delete') {
        setOlder([]);
        setNote('');
        offset.current = null;
        follow.current = true;
        setData(undefined);
        const fresh = await bridge.sharedChat(source, { action: 'open' });
        if (generation.current === ticket) setData(fresh);
        return;
      }
      if (action==='send') setFresh(next.turns.at(-1)?.sequence);
      setData(next);
      if (!local && !next.models.includes(model)) setModel('');
      if (next.thread?.id !== thread?.id) setTyping(false);
      if (action === 'remember' || next.thread?.id !== thread?.id) setNote('');
      return true;
    } catch {
      setError('대화를 새로고침해 연결과 처리 결과를 확인하세요.');
    } finally {
      if (generation.current === ticket) {
        setBusy(false);
        setSending('');
      }
    }
  }
  useEffect(() => {
    let active = true;
    const refresh = async () => {
      if (busy) return;
      const ticket = generation.current;
      try {
        const next = await bridge.sharedChat(
          source,
          thread ? { action: 'read', threadId: thread.id } : { action: 'open' },
        );
        if (active && generation.current === ticket) setData(next);
      } catch {
        if (active && generation.current === ticket) {
          setData(undefined);
          setError('위키림 연결과 대화 권한을 확인하세요.');
        }
      }
    };
    if (!data) void refresh();
    const timer = setInterval(() => void refresh(), pending ? 3500 : 20000);
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [
    source.accountId,
    source.serverId,
    source.viewId,
    thread?.id,
    pending,
    busy,
  ]);
  const button = (label: string, action: () => void, disabled = false) =>
    h('button', { disabled: busy || disabled, onClick: action }, label);
  async function submit(text:string,images?:string[]) {
    if (!thread || busy || pending || !text.trim() || (local && !deviceModel))
      return;
    follow.current = true;
    return run('send', {
      ...(images ? {images} : {}),
      requestId: crypto.randomUUID(),
      version: thread.version,
      text,
      model,
    });
  }
  function personalControls() {
    return h(
      'div',
      { className: 'device-model' },
      h('input', {
        'aria-label': '모델 이름',
        value: deviceModel,
        disabled: busy,
        placeholder:
          model === 'device/ollama'
            ? '이 기기에 설치된 Ollama 모델 이름'
            : '내 API로 사용할 모델 이름',
        onChange: (e: ChangeEvent<HTMLInputElement>) =>
          setDeviceModel(e.target.value),
      }),
    );
  }
  return h(
    'section',
    {
      className: 'card rimi',
      'aria-busy': busy || pending,
      'aria-label': '리미 대화',
    },
    h(
      RimiHeader,
      {
        image: './rimi.png',
        working: !!sending || pending,
        question: sending,
        search: !model,
        typing,
        failed: !!error,
      },
      openWikiSettings && h('button', {type:'button', 'aria-haspopup':'dialog', className:'wr-memory wr-wiki', onClick:openWikiSettings}, h(Trees,{size:17}), '위키 연결 설정', h(ChevronRight,{size:16})),
      personal &&
        h(
          'button',
          {
            type: 'button',
            'aria-haspopup': 'dialog', className: 'wr-memory wr-personal',
            onClick: () => {
              settings.current?.showModal();
            },
          },
          h(Plug, { size: 17 }),
          '개인 AI 연결',
          h(ChevronRight, { size: 16 }),
        ),
      h('button', { type:'button', className:'wr-memory wr-update', onClick: () => void bridge.checkUpdates().catch(() => setError('업데이트를 확인하지 못했어요.')) }, h(RefreshCw,{size:17}), '업데이트 확인'),
      data && thread &&
        h(RimiMemory, {
          key: thread.id,
          remove: () => void run('delete', { version: thread.version }),
          notes: data.notes,
          busy: busy || pending,
          kind,
          setKind,
          note,
          setNote,
          remember: () => void run('remember', { kind, text: note }),
          forget: (id) => void run('forget', { id }),
        }),
    ),

    data?.desktopRequested &&
      personal?.plan &&
      h(
        'button',
        {
          className: 'relay-request',
          type: 'button',
          onClick: () => settings.current?.showModal(),
        },
        h(Monitor, { size: 17 }),
        '웹에서 ChatGPT 연결을 요청했어요',
        h(ChevronRight, { size: 16 }),
      ),
    personal &&
      h(
        'dialog',
        {
          ref: settings,
          className: 'personal-settings',
          'aria-label': '개인 AI 연결',
          onClose: () => setKey(''),
        },
        h(
          'header',
          null,
          h('h2', null, '개인 AI 연결'),
          h(
            'button',
            { 'aria-label': '닫기', onClick: () => settings.current?.close() },
            h(X, { size: 18 }),
          ),
        ),
        planSettings(personal, button, configure, () => void bridge.sharedLink(source,'usage','chatgpt',0).catch(() => setPersonalError('사용량 페이지를 열지 못했어요.'))),
        relay.control,
        h(
          'section',
          null,
          h('h3', null, h(KeyRound, { size: 17 }), 'OpenAI API'),
          personal.api
            ? button('키 삭제', () => void configure('forget'))
            : h(
                'div',
                { className: 'api-key' },
                h('input', {
                  type: 'password',
                  autoComplete: 'off',
                  placeholder: 'API 키',
                  'aria-label': 'OpenAI API 키',
                  value: key,
                  onChange: (e: ChangeEvent<HTMLInputElement>) =>
                    setKey(e.target.value),
                }),
                button('저장', () => void configure('save'), !key.trim()),
              ),
        ),
        personal.memory ? h('p', null, '앱을 종료하면 다시 연결해야 합니다.') : null,
        personalError && h('p', { role: 'alert' }, personalError),
      ),
    !data && error && button('다시 시도', () => void run('open')),
    (error || accountError) && h('p', { role: 'alert' }, error || accountError),
    data &&
      thread &&
      h(
        'div',
        { className: 'desktop-conversation' },
        h(
          'div',
          { className: 'wr-log-frame' },
          h(
            'div',
            {
              ref: log,
              role: 'log',
              className: 'rimi-log wr-chat-log',
              onScroll: () => {
                const el = log.current;
                if (!el) return;

                follow.current =
                  el.scrollHeight - el.scrollTop - el.clientHeight < 64;
                if (el.scrollTop < 50) void earlier();
              },
            },
            first > 1 && button('이전 메시지 보기', () => void earlier()),
            !turns.length &&
              !sending &&
              h('p', { className: 'muted' }, '어떤 내용을 찾을까요?'),
            turns.map((t) =>
              h(RimiMessage, {
                key: t.sequence,
                turn: t,
                feedback: (helpful,comment) => run('feedback',{sequence:t.sequence,helpful,comment}),
                animate: fresh===t.sequence,
                link: (slug) => void bridge.sharedLink(source, 'slug', slug, 0),
                open: (c) =>
                  void bridge.sharedLink(
                    source,
                    'document',
                    String(c.documentId),
                    c.revisionId,
                    c.quote,
                  ),
                review: (id) => void bridge.sharedLink(source, 'change', id, 0),
              }),
            ),
            sending &&
              h(RimiOutgoing, {
                text: sending,
                link: (slug) => void bridge.sharedLink(source, 'slug', slug, 0),
              }),
          ),
        ),
        h(
          RimiComposer,
          {
            log,
            follow,
            key: thread.id,
            typing: setTyping,
            send: submit,
            stop:sending || thread.activeRequestId ? running.stop : undefined,
            stopping:running.stopping,
            canResume:data?.canResume,
            working: !!sending || pending,
            sending: !!sending,
            question: sending,
            blocked: busy || (local && !deviceModel),
            value:
              model === 'device/chatgpt' ? model + ':' + deviceModel : model,
            models: data.models,
            disabled: busy,
            choose: (m: string) => {
              if (m.startsWith('device/chatgpt:')) {
                setModel('device/chatgpt');
                setDeviceModel(m.slice('device/chatgpt:'.length));
                return;
              }
              setModel(m);
              setDeviceModel(m === 'device/openai' ? 'gpt-6-luna' : '');
            },
            devices: deviceOptions(personal),
          },
          needsModelName(model) && personalControls(),
        ),
      ),
  );
}

function deviceOptions(
  personal?: Awaited<ReturnType<WikirimBridge['personalSettings']>>,
) {
  const options: [string, string][] = [['device/ollama', '이 기기의 Ollama']];
  if (personal?.api) options.push(['device/openai', '내 OpenAI API']);
  for (const m of personal?.models ?? [])
    options.push(['device/chatgpt:' + m.id, 'ChatGPT · ' + m.label]);
  return options;
}

function planSettings(
  personal: Awaited<ReturnType<WikirimBridge['personalSettings']>>,
  button: (label: string, action: () => void) => React.ReactElement,
  configure: (action: string) => Promise<void>,
  usage: () => void,
) {
  return (
    personal.plan &&
    h(
      'section',
      null,
      h('h3', null, h(UserRound, { size: 17 }), 'ChatGPT 구독'),
      personal.linked && h('div', {className:'plan-account'}, h('span',null,personal.email || 'ChatGPT'),h('small',null,'연결됨')),
      !personal.linked && h('p', null, 'ChatGPT 한도 사용 · 질문과 참고 문서는 OpenAI로 전송 · 대화는 위키림에 저장'),
      personal.linked &&
        !personal.models.length &&
        h(
          'p',
          null,
          '사용 가능한 모델을 불러오지 못했어요. 구독 권한과 연결 상태를 확인해 주세요.',
        ),
      h('div', {className:'plan-actions'},
      personal.linked && personal.models.length ? h('button',{onClick:usage},'사용량 보기', h(ExternalLink,{size:14})) : button(
        personal.linked ? 'ChatGPT 다시 연결' : 'Continue with ChatGPT',
        () => void configure('login'),
      ),
      personal.linked && button('연결 해제', () => void configure('logout'))),
    )
  );
}

function needsModelName(model: string) {
  return model === 'device/openai' || model === 'device/ollama';
}

function readModel(key:string) {
  try { return localStorage.getItem(key) ?? ''; } catch { return ''; }
}

function useDesktopRelay(
  bridge: WikirimBridge,
  source: SourceScope,
  personal: Awaited<ReturnType<WikirimBridge['personalSettings']>> | undefined,
  report: (message: string) => void,
) {
  const key = JSON.stringify(['rimi.webModel',source.serverId,source.accountId,personal?.email]);
  const [saved, save] = useState<{key:string; model:string}>();
  const [retrying,retry] = useState(false);
  const selected = saved?.key === key ? saved.model : readModel(key);
  function setSelected(model:string) {
    save({key,model});
    retry(false);
    try {
      if(model) localStorage.setItem(key,model);
      else localStorage.removeItem(key);
    } catch { if(model) report('이 기기에 모델 선택을 저장하지 못했어요.'); }
  }
  const choice = personal?.webRelay ? personal.models.find((m) => m.id === selected) : undefined;
  useEffect(() => {
    if (!choice) return;
    let running = true;
    const session = crypto.randomUUID();
    let delay=1000;
    let timer: ReturnType<typeof setTimeout>;
    const listen = async () => {
      try {
        await bridge.relay(source,session,choice.id,choice.label);
        if(!running) return;
        retry(false);
        delay=1000;
        void listen();
      } catch {
        if(!running) return;
        retry(true);
        timer=setTimeout(listen,delay);
        delay=Math.min(delay*2,30000);
      }
    };
    void listen();
    return () => {
      running = false;
      clearTimeout(timer);
      void bridge.relay(source, session, '', choice.label).catch(() => {});
    };
  }, [
    source.serverId,
    source.accountId,
    choice?.id,
    choice?.label,
  ]);
  const stop = () => setSelected('');
  const enabled =
    personal?.webRelay && personal.models.length;
  return {
    stop,
    control: enabled
      ? h(
          'section',
          null,
          h('h3', null, h(Monitor, { size: 17 }), '웹·모바일 연결', h('small',{className:'plan-tag'},'패스')),
          h(RimiModelPicker, {
            emptyLabel: '웹 연결 꺼짐',
            pickerLabel: '웹에서 사용할 ChatGPT 모델',
            value: selected,
            models: [],
            disabled: false,
            devices: personal.models.map(
              (m) => [m.id, m.label] as [string, string],
            ),
            choose: setSelected,
          }),
          retrying && choice && h('small',{role:'status'},'웹에 다시 연결하는 중…'),
          choice && h('button', { onClick: stop }, '웹 연결 끄기'),
        )
      : null,
  };
}
