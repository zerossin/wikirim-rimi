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
  RimiComposer,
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

export function SharedChat({
  bridge,
  source,
  openWikiSettings,
}: {
  openWikiSettings?: () => void;
  bridge: WikirimBridge;
  source: SourceScope;
}) {
  const [data, setData] = useState<SharedState>();

  const [older, setOlder] = useState<SharedState['turns']>([]);
  const loading = useRef(false);
  const offset = useRef<number | null>(null);
  const follow = useRef(true);
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [kind, setKind] = useState('wiki');
  const [model, setModel] = useState('');
  const [personal, setPersonal] =
    useState<Awaited<ReturnType<WikirimBridge['personalSettings']>>>();
  const [key, setKey] = useState('');
  const [deviceModel, setDeviceModel] = useState('');
  const local = model.startsWith('device/');
  const [error, setError] = useState('');
  const relay = useDesktopRelay(bridge, source, personal, setError);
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
  async function run(action: string, extra: object = {}) {
    if (busy) return;
    const ticket = ++generation.current;
    if (action === 'send') setSending(text);
    setBusy(true);
    setError('');
    try {
      const next = await bridge.sharedChat(source, {
        action,
        threadId: thread?.id,
        ...extra,
        ...(local && action === 'send' ? { deviceModel } : {}),
      });
      if (generation.current !== ticket) return;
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
      setData(next);
      if (!local && !next.models.includes(model)) setModel('');
      if (action === 'send' || next.thread?.id !== thread?.id) setText('');
      if (action === 'remember' || next.thread?.id !== thread?.id) setNote('');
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
      if (busy || document.hidden) return;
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
  function submit() {
    if (!thread || busy || pending || !text.trim() || (local && !deviceModel))
      return;
    follow.current = true;
    void run('send', {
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
        typing: !!text.trim(),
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
        h(
          'p',
          null,
          personal.memory
            ? '앱을 종료하면 이 기기의 인증 정보가 사라져요.'
            : '인증 정보는 이 기기에 암호화해 저장해요.',
        ),
        personalError && h('p', { role: 'alert' }, personalError),
      ),
    !data && error && button('다시 시도', () => void run('open')),
    error && h('p', { role: 'alert' }, error),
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
                link: (slug) => void bridge.sharedLink(source, 'slug', slug, 0),
                open: (c) =>
                  void bridge.sharedLink(
                    source,
                    'document',
                    String(c.documentId),
                    c.revisionId,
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
            text,
            change: setText,
            send: submit,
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
      h('p', null, '위키림 패스와 별개로 내 ChatGPT 구독 한도나 크레딧을 사용해요. 질문과 참고 문서는 이 PC에서 OpenAI로 전송하고, 대화는 위키림에 저장해요.'),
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

function useDesktopRelay(
  bridge: WikirimBridge,
  source: SourceScope,
  personal: Awaited<ReturnType<WikirimBridge['personalSettings']>> | undefined,
  report: (message: string) => void,
) {
  const [selected, setSelected] = useState('');
  const choice = personal?.models.find((m) => m.id === selected);
  useEffect(() => {
    if (!choice) return;
    let running = true;
    const session = crypto.randomUUID();
    const listen = async () => {
      try {
        while (running)
          await bridge.relay(source, session, choice.id, choice.label);
      } catch {
        if (running) {
          setSelected('');
          report(
            '웹 연결이 끊겼어요. 이 위키의 패스와 PC 연결을 확인해 주세요.',
          );
        }
      }
    };
    void listen();
    return () => {
      running = false;
      void bridge.relay(source, session, '', choice.label).catch(() => {});
    };
  }, [
    source.serverId,
    source.accountId,
    source.viewId,
    choice?.id,
    choice?.label,
  ]);
  const stop = () => setSelected('');
  const enabled =
    source.serverId === 'http://localhost:18135' && personal?.models.length;
  return {
    stop,
    control: enabled
      ? h(
          'section',
          null,
          h('h3', null, h(Monitor, { size: 17 }), '이 위키에서 웹 연결'),
          h(
            'p',
            null,
            '앱에서 이 위키를 열어 둔 동안 내 웹·모바일 요청에 ChatGPT 구독 한도를 사용해요.',
          ),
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
          choice && h('button', { onClick: stop }, '웹 연결 끄기'),
        )
      : null,
  };
}
