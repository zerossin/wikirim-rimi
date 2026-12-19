import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, SlidersHorizontal, Trees, X } from 'lucide-react';
import { Settings, syncPanel, type ScreenProps } from './settings.js';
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
      <details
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
            <button
              onClick={() => {
                if (menu.current) menu.current.open = false;
                modal.current?.showModal();
              }}
            >
              <SlidersHorizontal size={16} />
              위키 연결 설정
            </button>
          </div>
        )}
      </details>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {active && state.source ? (
        <SharedChat
          key={sourceKey(state.source)}
          bridge={bridge}
          source={state.source}
        />
      ) : (
        <div className="rimi-start">
          <img src="./rimi.png" alt="" width={76} height={76} />
          <h1>위키 선택</h1>
          <WikiChoices {...props} />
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
        aria-label="위키 연결 설정"
      >
        <header>
          <h2>위키 연결 설정</h2>
          <button aria-label="닫기" onClick={() => modal.current?.close()}>
            <X size={19} />
          </button>
        </header>
        <Settings {...props} />
        {active && syncPanel(props)}
      </dialog>
    </main>
  );
}
