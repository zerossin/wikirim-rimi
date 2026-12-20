import React, { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, ChevronDown, ChevronRight, Copy, Download, Plug, RefreshCw, SlidersHorizontal, Trees, Unplug, X } from 'lucide-react';
import { type ScreenProps } from './settings.js';
import { SharedChat } from './shared-chat.js';
import { sourceKey } from '../features/contracts.js';

function WikiChoices({ state, bridge, run, busy }: ScreenProps) {
  return (
    <div className="wiki-choices">
      {state.wikis.map((wiki) => (
        <button
          key={wiki.id}
          type="button"
          disabled={busy}
          aria-pressed={state.source?.viewId === wiki.id}
          onClick={(e) => {
            const menu = e.currentTarget.closest('details');
            if (menu) menu.open = false;
            if (state.source?.viewId === wiki.id) return;
            let root = wiki;
            const seen = new Set<string>();
            while (root.parentId && !seen.has(root.id)) {
              seen.add(root.id);
              const parent = state.wikis.find(
                (item) => item.id === root.parentId,
              );
              if (!parent) break;
              root = parent;
            }
            void run(() => bridge.selectWorld(root.id, wiki.id));
          }}
        >
          <Trees size={17} />
          <span>{wiki.title}</span>
          {state.source?.viewId === wiki.id && <Check size={16} />}
        </button>
      ))}
    </div>
  );
}

export function AccountWorkspace(props: ScreenProps & { error: string }) {
  const { state, busy, run, bridge, error } = props;
  const [external, setExternal] = useState(false);
  const [copied, setCopied] = useState('');
  const modal = useRef<HTMLDialogElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const [choosing, setChoosing] = useState(false);
  const active = state.wikis.find((w) => w.id === state.source?.viewId);
  useEffect(() => {
    const close = (e: Event) => {
      if (menu.current && !menu.current.contains(e.target as Node))
        menu.current.open = false;
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && menu.current) menu.current.open = false;
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', escape);
    };
  }, []);
  return (
    <main
      className="wikirim-app rimi-account"
      aria-busy={busy || state.syncing}
    >
      {active && <details
        className="rimi-switch"
        ref={menu}
        onToggle={(e) => setChoosing(e.currentTarget.open)}
      >
        <summary aria-label="위키 전환">
          <Trees size={17} />
          <span>{active?.title ?? '위키'}</span>
          <ChevronDown size={15} />
        </summary>
        {choosing && (
          <div className="switch-menu">
            {active && <WikiChoices {...props} />}
          </div>
        )}
      </details>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {active && state.source ? (
        <SharedChat
          key={sourceKey(state.source)}
          openWikiSettings={() => modal.current?.showModal()}
          bridge={bridge}
          source={state.source}
        />
      ) : (
        <div className="rimi-start">
          <img src="./rimi.png" alt="" width={76} height={76} />
          <h1>위키 선택</h1>
          <WikiChoices {...props} />
          <button onClick={() => modal.current?.showModal()}><SlidersHorizontal size={16} /> 위키 연결 설정</button>
          {!state.wikis.length && (
            <button
              disabled={busy}
              onClick={() => void run(() => bridge.refreshWikis())}
            >
              위키 다시 불러오기
            </button>
          )}
        </div>
      )}
      <dialog
        ref={modal}
        className="account-settings"
        aria-labelledby="wiki-settings-title"
        onClose={() => { setExternal(false); setCopied(''); }}
      >
        <header>
          {external && <button aria-label="뒤로" onClick={() => setExternal(false)}><ArrowLeft size={18}/></button>}
          <h2 id="wiki-settings-title">{external ? '외부 앱 연결' : '위키 연결 설정'}</h2>
          <button aria-label="닫기" onClick={() => modal.current?.close()}><X size={18}/></button>
        </header>
        {external ? <>
          <p className="connection-summary">외부 앱은 이 PC에 동기화한 문서를 읽습니다.</p>
          <div className="connection-actions">
            <button disabled={busy || !active} onClick={() => void run(() => state.syncing ? bridge.pauseSync() : bridge.synchronize())}>
              <Download size={17}/>{state.syncing ? '동기화 일시 정지' : '문서 동기화'}
              <small>{state.syncing ? (state.sync?.processed ?? 0) + ' / ' + (state.sync?.total ?? 0) : state.sync?.available && !state.sync.pending ? '완료' : ''}</small>
            </button>
            {(['codex','claude'] as const).map(client => (
              <button key={client} disabled={busy || !state.mcpCommands?.[client]} onClick={() => void run(async () => {
                await bridge.copyMcpCommand(client);
                setCopied(client);
              })}>
                {copied === client ? <Check size={17}/> : <Copy size={17}/>}
                {client === 'codex' ? 'Codex' : 'Claude Code'}
                <small aria-live="polite">{copied === client ? '복사됨' : '등록 명령 복사'}</small>
              </button>
            ))}
          </div>
        </> : <>
          <div className="connection-summary">
            <Trees size={18}/><strong>{active?.title ?? state.serverUrl}</strong>
            <span>{state.wikiStatus === 'connected' ? '연결됨' : '연결 끊김'}</span>
          </div>
          <div className="connection-actions">
            <button disabled={busy} onClick={() => void run(() => bridge.refreshWikis())}><RefreshCw size={17}/>위키 목록 새로고침</button>
            <button onClick={() => { setCopied(''); setExternal(true); }}><Plug size={17}/>외부 앱 연결<ChevronRight size={16}/></button>
            <button className="disconnect" disabled={busy} onClick={() => void run(() => bridge.disconnectWiki())}><Unplug size={17}/>위키림 연결 해제</button>
          </div>
        </>}
        {error && <p role="alert">{error}</p>}
      </dialog>
    </main>
  );
}
