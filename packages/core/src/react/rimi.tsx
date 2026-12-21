import {
  X,
  ArrowUp, Square, Play,
  ArrowDown,
  Settings,
  Search,
  Sparkles,
  Copy, ThumbsUp, ThumbsDown,
  ChevronLeft,
  Plus,
  NotebookText,
  ChevronRight,
  Trash2,
  FileText,
  Check,
  ChevronDown,
} from 'lucide-react';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import { useState, useRef, useEffect, useLayoutEffect, type ReactNode } from 'react';

export type Citation = {
  documentId: number;
  revisionId: number;
  title: string;
  number: number;
  offset: number;
  quote?: string;
};
type Turn = {
  helpful?: boolean|null;
  feedbackComment?: string|null;
  hidden?:boolean;
  historical?: boolean;
  question: string;
  answer: string;
  createdAt?: string;
  citations?: Citation[];
  markdown?: string;
  excerpts?: (Citation & { markdown: string })[];
  changeId?: string;
  status?: string;
};

type Mood = import('./mascot.js').Mood;
function Mascot({
  image,
  working,
  typing,
  reading,
  failed,
}: {
  image: string;
  working: boolean;
  typing: boolean;
  reading: boolean;
  failed: boolean;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  const mood = useRef<Mood>('idle');
  const previous = useRef(false);
  useEffect(() => {
    let alive = true,
      dispose: (() => void) | undefined;
    if (!canvas.current) return;
    void import('./mascot.js')
      .then(({ animate }) => {
        if (alive && canvas.current)
          dispose = animate(
            canvas.current,
            () => mood.current,
            () => setReady(true),
          );
      })
      .catch(() => setReady(false));
    return () => {
      alive = false;
      dispose?.();
    };
  }, []);
  useEffect(() => {
    const was = previous.current;
    previous.current = working;
    let next: Mood = 'idle';
    if (failed) next = 'error';
    else if (working) next = 'work';
    else if (typing) next = 'listen';
    else if (reading) next = 'read';
    const transient =
      working && !was
        ? 'surprise'
        : was && !working && !failed
          ? 'answer'
          : null;
    mood.current = transient ?? next;
    canvas.current?.dispatchEvent(new Event('rimi-state'));
    if (transient) {
      const timer = setTimeout(
        () => {
          mood.current = next;
          canvas.current?.dispatchEvent(new Event('rimi-state'));
        },
        transient === 'answer' ? 820 : 510,
      );
      return () => clearTimeout(timer);
    }
  }, [working, typing, reading, failed]);
  return (
    <span className="wr-avatar" aria-hidden="true">
      {!ready && <img src={image} alt="" width="64" height="64" />}
      <canvas ref={canvas} width={160} height={160} />
    </span>
  );
}
async function encodePhoto(file: File) {
  if (!/^image\/(jpeg|png|webp)$/i.test(file.type) || file.size > 15*1024*1024)
    throw Error('15MB 이하의 JPG, PNG, WebP 사진을 선택해 주세요.');
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
    for (const quality of [.88,.72,.5]) {
      const src = canvas.toDataURL('image/jpeg',quality);
      if (src.startsWith('data:image/jpeg;base64,') && src.length <= 900000) return src;
    }
    throw Error('더 작은 사진을 선택해 주세요.');
  } finally { bitmap.close(); }
}

function usePhotos() {
  const [photos,setPhotos] = useState<string[]>([]);
  const [error,setError] = useState('');
  const [processing,setProcessing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const reading = useRef(false);
  async function add(files:FileList) {
    if (reading.current || !files.length) return;
    if (files.length+photos.length>3) return setError('사진은 한 번에 3장까지 첨부할 수 있어요.');
    reading.current = true;
    setProcessing(true);
    setError('');
    try {
      const next:string[] = [];
      for (const file of Array.from(files)) next.push(await encodePhoto(file));
      setPhotos(old=>old.concat(next));
    } catch (e) {
      setError(e instanceof Error && !(e instanceof DOMException) ? e.message : '사진을 열 수 없어요.');
    } finally { reading.current=false; setProcessing(false); }
  }
  return {photos,setPhotos,error,setError,processing,add,input};
}

type Running<T> = { id: string; resolve:(result:T)=>void; stopping?: Promise<T> };
/** An interrupt travels independently of the blocked send. Whichever response
 * settles first wins, so a late provider result cannot replace a newer turn. */
export function useRimiRun<T extends { interrupted?: boolean }>(
  interrupt: (id:string)=>Promise<T>, refresh: (state:T)=>void, remote?: string,
) {
  const current = useRef<Running<T> | undefined>(undefined);
  const [stopping,setStopping] = useState(false);
  async function send(id:string, request:()=>Promise<T>) {
    let resolve!: (result:T)=>void;
    const stopped = new Promise<T>(done=>{resolve=done});
    const run:Running<T> = {id,resolve};
    current.current = run;
    try {
      return await Promise.race([request().catch(e=>{
        if(run.stopping) return run.stopping;
        throw e;
      }),stopped]);
    } finally {
      if(current.current===run) current.current=undefined;
    }
  }
  async function stop() {
    const run=current.current;
    const id=run?.id ?? remote;
    if(!id || stopping || run?.stopping) return;
    setStopping(true);
    try {
      const request=interrupt(id);
      if(run) run.stopping=request;
      const data=await request;
      if(run) run.resolve(data);
      else refresh(data);
    } finally {
      if(run) delete run.stopping;
      setStopping(false);
    }
  }
  return {send, stop, stopping};
}

type ComposerProps = Parameters<typeof RimiModelPicker>[0] & {
  log: { current: HTMLDivElement | null };
  follow: { current: boolean };
  typing: (active:boolean) => void;
  send: (question:string, images?:string[]) => Promise<boolean | undefined>;
  stop?: (() => Promise<void>) | undefined;
  stopping?: boolean;
  canResume?: boolean | undefined;
  working: boolean;
  sending: boolean;
  question: string;
  blocked: boolean;
  children?: ReactNode;
};
export function RimiComposer({
  log,
  follow,
  typing,
  send,
  stop, stopping, canResume,
  working,
  sending,
  question,
  blocked,
  children,
  ...picker
}: ComposerProps) {
  const [text,setText] = useState('');
  const {photos,setPhotos,error,setError,processing,add,input} = usePhotos();
  const [away, setAway] = useState(false);
  useEffect(() => {
    const el = log.current;
    const frame = el?.parentElement;
    if (!el || !frame) return;
    const measure = () => {
      const gap = Math.max(0, el.scrollHeight - el.clientHeight - el.scrollTop);
      frame.style.setProperty(
        '--wr-top',
        Math.min(40, Math.max(0, el.scrollTop)) + 'px',
      );
      frame.style.setProperty('--wr-bottom', Math.min(40, gap) + 'px');
      setAway(gap > 64);
    };
    const resize = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight;
      measure();
    });
    resize.observe(el);
    if (el.firstElementChild) resize.observe(el.firstElementChild);
    const updates = new MutationObserver(measure);
    updates.observe(el, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    el.addEventListener('scroll', measure, { passive: true });
    measure();
    return () => {
      resize.disconnect();
      updates.disconnect();
      el.removeEventListener('scroll', measure);
    };
  }, [log, follow]);
  const latest = () => {
    follow.current = true;
    const el = log.current;
    if (el)
      el.scrollTo({
        top: el.scrollHeight,
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth',
      });
  };
  const unsupported = photos.length > 0 && !/^(device\/|relay\/|openai\/)/.test(picker.value);
  const [stopError,setStopError] = useState(false);
  const [submitted,setSubmitted] = useState('');
  const resumeVisible = canResume && !working && photos.length===0 &&
    (!text.trim() || (submitted===text && /^(?:\/(?:goal|목표|resume)(?:\s|$)|작업 재개$)/i.test(text.trim())));
  useEffect(()=>{if(!working) setStopError(false)},[working]);
  const locked = blocked || working || processing || unsupported || (!text.trim() && !photos.length);
  async function submit() {
    if (locked) return;
    setSubmitted(text);
    if (await send(text.trim() || '사진을 설명해 줘',photos.length ? photos : undefined)) {
      setPhotos([]); setText(''); setError(''); typing(false);
    }
  }
  return (
    <div className="wr-dock">
      {(away || working) && (
        <button
          type="button"
          className="wr-latest"
          aria-label={
            working ? activityLabel(question, !picker.value) + ' 최신 대화로 이동' : '최신 대화로 이동'
          }
          onClick={latest}
        >
          {working ? (
            <RimiPending search={!picker.value} question={question} />
          ) : (
            <ArrowDown size={18} />
          )}
        </button>
      )}
      <form
        className="wr-composer"
        onDragOver={e=>{if(e.dataTransfer.types.includes('Files')) e.preventDefault()}}
        onDrop={e=>{e.preventDefault();if(!working) void add(e.dataTransfer.files)}}
        onPaste={e=>{if(e.clipboardData.files.length){ e.preventDefault(); if(!working) void add(e.clipboardData.files) }}}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <input type="file" hidden style={{display:'none'}} multiple accept="image/jpeg,image/png,image/webp" ref={input}
          onChange={e=>{if(e.target.files) void add(e.target.files);e.target.value=''}} />
        {!sending && photos.length>0 && <div className="wr-photos">{photos.map((src,i)=>
          <div key={i}><img src={src} alt={'첨부 사진 '+(i+1)}/>
          <button type="button" aria-label={'사진 '+(i+1)+' 삭제'} onClick={()=>{setPhotos(photos.filter((_,j)=>j!==i));setError('')}}><X size={14}/></button></div>)}</div>}
        {stopError && <small className="wr-photo-note" role="alert">중지하지 못했어요. 다시 시도해 주세요.</small>}
        {(error || unsupported || processing) && <small role="status" className="wr-photo-note">{error || (processing?'사진 준비 중…':'사진을 보려면 AI 모델을 선택해 주세요.')}</small>}
        <textarea
          rows={1}
          aria-label="리미 메시지"
          placeholder="리미에게 물어보세요"
          value={sending ? '' : text}
          maxLength={8192}
          disabled={sending}
          onChange={(e) => {setText(e.target.value);typing(!!e.target.value.trim())}}
          onKeyDown={(e) => {
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <button className="wr-add" type="button" title="사진 첨부" aria-label="사진 첨부" disabled={working||processing||photos.length===3} onClick={()=>input.current?.click()}><Plus size={21}/></button>
        <RimiModelPicker {...picker} />
        {children}
        {resumeVisible && (
          <button className="wr-resume" type="button" aria-label="작업 재개" title="작업 재개" disabled={blocked || processing}
            onClick={()=>void send('작업 재개').then(done=>{if(done){setText('');typing(false);}})}><Play size={14}/><span>작업 재개</span></button>
        )}
        {working && stop ? (
          <button type="button" className="wr-send" aria-label="응답 중지" title="응답 중지"
            disabled={stopping} onClick={()=>{setStopError(false);void stop().catch(()=>setStopError(true))}}>
            <Square size={15} fill="currentColor" />
          </button>
        ) : (
          <button type="submit" className="wr-send" aria-label="보내기" disabled={locked}>
            <ArrowUp size={21} />
          </button>
        )}
      </form>
    </div>
  );
}

export function RimiPending({ search, question = '' }: { search: boolean; question?: string }) {
  return (
    <span className="wr-pending" aria-hidden="true">
      <span>{activityLabel(question, search).replace(/…$/, '')}</span>
      <i />
      <i />
      <i />
    </span>
  );
}
export function RimiModelPicker({
  value,
  models,
  choose,
  disabled,
  devices = [],
  emptyLabel = '문서 검색',
  pickerLabel = '응답 모델',
}: {
  value: string;
  models: string[];
  choose: (v: string) => void;
  disabled: boolean;
  devices?: [string, string][];
  emptyLabel?: string;
  pickerLabel?: string;
}) {
  const [open, set] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const options: [string, string][] = [
    ['', emptyLabel],
    ...models.map((m): [string, string] => [m, m]),
    ...devices,
  ];
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) set(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        set(false);
        button.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key, true);
    root.current
      ?.querySelector<HTMLButtonElement>('[aria-checked=true]')
      ?.focus();
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);
  if (options.length < 2) return null;
  return (
    <div
      ref={root}
      className="wr-model"
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) set(false);
      }}
    >
      <button
        type="button"
        ref={button}
        disabled={disabled}
        aria-label={pickerLabel}
        aria-expanded={open}
        aria-haspopup="menu"
        onClick={() => set(!open)}
      >
        {value ? <Sparkles size={15} /> : <Search size={15} />}
        <span>{options.find(([id]) => value === id)?.[1]}</span>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="응답 모델 선택"
          onKeyDown={(e) => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key))
              return;
            e.preventDefault();
            const items = Array.from(
              e.currentTarget.querySelectorAll('button'),
            );
            const i = items.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            items[
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? items.length - 1
                  : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) %
                    items.length
            ]?.focus();
          }}
        >
          {options.map(([id, label]) => (
            <button
              type="button"
              role="menuitemradio"
              key={id}
              aria-checked={value === id}
              onMouseDown={e=>e.preventDefault()}
              onClick={() => {
                choose(id);
                set(false);
                button.current?.focus();
              }}
            >
              {id ? <Sparkles size={16} /> : <Search size={16} />}
              <span>{label}</span>
              {models.includes(id) && <small>패스</small>}
              {id === value && <Check size={16} />}
            </button>
          ))}
          {models.length > 0 && (
            <p>패스 모델은 질문과 대화, 기억, 참고 문서를 사용합니다.</p>
          )}
        </div>
      )}
    </div>
  );
}

function activityLabel(question: string, search: boolean) {
  if (search || /조사|찾아|검색|확인해/.test(question)) return '조사 중…';
  if (/작성|초안|써줘|써 줘|고쳐|수정해|정리해/.test(question))
    return '작성 중…';
  return '생각 중…';
}
export function RimiHeader({
  question = '',
  search = false,
  working = false,
  typing = false,
  reading = false,
  failed = false,
  image,
  children,
}: {
  image: string;
  question?: string;
  search?: boolean;
  working?: boolean;
  typing?: boolean;
  reading?: boolean;
  failed?: boolean;
  children?: ReactNode;
}) {
  const [open, toggle] = useState(false);
  const area = useRef<HTMLElement>(null);
  const gear = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    function outside(e: PointerEvent) {
      if (!area.current?.contains(e.target as Node)) toggle(false);
    }
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
        e.preventDefault();
        e.stopPropagation();
        toggle(false);
        gear.current?.focus();
      }
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);
  return (
    <header ref={area} className="wr-head">
      <button
        type="button"
        aria-label="리미 설정"
        aria-expanded={open}
        ref={gear}
        onClick={() => toggle(!open)}
      >
        <Settings size={20} aria-hidden="true" />
      </button>
      <Mascot
        image={image}
        working={working}
        typing={typing}
        reading={reading}
        failed={failed}
      />
      <span className="wr-name">
        리미
        {working && (
          <small role="status">{activityLabel(question, search)}</small>
        )}
      </span>
      {open && (
        <div role="region" aria-label="리미 설정" className="wr-menu" onClick={(e) => { if ((e.target as Element).closest('[aria-haspopup="dialog"]')) toggle(false); }}>
          {children}
        </div>
      )}
    </header>
  );
}

async function copy(text: string, button: HTMLButtonElement) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const field = document.createElement('textarea');
    field.value = text;
    (button.closest('dialog') ?? document.body).append(field);
    try {
      field.select();
      return document.execCommand('copy');
    } finally {
      field.remove();
      button.focus();
    }
  }
}
function Bubble({
  mine,
  text,
  date,
  actions,
  children,
}: {
  mine?: boolean;
  text: string;
  date?: string | undefined;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const [result, set] = useState('');
  useEffect(() => {
    if (result) {
      const timer = setTimeout(() => set(''), 1800);
      return () => clearTimeout(timer);
    }
  }, [result]);
  return (
    <div className={mine ? 'wr-row wr-me' : 'wr-row'} tabIndex={0}>
      <div className="wr-text">{children}</div>
      <div className="wr-info">
        <button
          type="button"
          aria-label={mine ? '질문 복사' : '답변 복사'}
          onClick={async (e) =>
            set(
              (await copy(text, e.currentTarget).catch(() => false))
                ? '복사됨'
                : '복사 실패',
            )
          }
        >
          <Copy size={16} aria-hidden="true" />
        </button>
        {actions}<span role="status">{result}</span>
        {date && (
          <time dateTime={date} title={new Date(date).toLocaleString('ko-KR')}>
            {new Date(date).toLocaleTimeString('ko-KR', {
              hour: 'numeric',
              minute: '2-digit',
            })}
          </time>
        )}
      </div>
    </div>
  );
}
type Note = { id: string; kind: string; text: string };
const labels: Record<string, string> = {
  wiki: '이 위키',
  preference: '내 모든 위키',
  task: '이 대화의 작업',
  idea: '미결 설정',
};
export function RimiMemory({
  notes,
  busy,
  note,
  kind,
  setNote,
  setKind,
  remember,
  forget,
  remove,
}: {
  notes: Note[];
  busy: boolean;
  note: string;
  kind: string;
  setNote: (s: string) => void;
  setKind: (s: string) => void;
  remember: () => void;
  forget: (id: string) => void;
  remove: () => void;
}) {
  const [view, setView] = useState<'menu' | 'list' | 'add' | 'confirm'>('menu');
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy && !note && view === 'add') setView('list');
    wasBusy.current = busy;
  }, [busy, note, view]);
  if (view === 'confirm') return (
    <div className="wr-confirm">
      <p>이 대화와 대화에 속한 기억을 삭제할까요? 위키와 개인 기억은 유지돼요.</p>
      <div>
        <button type="button" onClick={() => setView('menu')}>취소</button>
        <button type="button" disabled={busy} onClick={() => { setView('menu'); remove(); }}>삭제</button>
      </div>
    </div>
  );
  if (view !== 'menu')
    return (
      <div className="wr-manager">
        <div className="wr-tools">
          <button
            type="button"
            aria-label="이전 메뉴"
            onClick={() => setView(view === 'list' ? 'menu' : 'list')}
          >
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
          {view === 'list' ? (
            <strong>기억 관리</strong>
          ) : (
            <label className="wr-scope-choice">
              {' '}
              <select
                aria-label="기억 범위"
                value={kind}
                onChange={(e) => setKind(e.target.value)}
              >
                {Object.entries(labels).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
              <ChevronDown size={15} aria-hidden="true" />
            </label>
          )}
          {view === 'list' ? (
            <button
              type="button"
              aria-label="기억 추가"
              onClick={() => setView('add')}
            >
              <Plus size={18} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              aria-label="기억하기"
              disabled={busy || !note.trim()}
              onClick={remember}
            >
              <Check size={18} aria-hidden="true" />
            </button>
          )}
        </div>
        {view === 'list' ? (
          <>
            {!notes.length && <p className="wr-empty">저장된 기억이 없어요.</p>}
            {notes.map((n) => (
              <div key={n.id} className="wr-note">
                <div>
                  <small>{labels[n.kind]}</small>
                  <p>{n.text}</p>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => forget(n.id)}
                >
                  잊기
                </button>
              </div>
            ))}
          </>
        ) : (
          <div className="wr-fields">
            <textarea
              placeholder="기억할 내용"
              aria-label="기억할 내용"
              maxLength={600}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
        )}
      </div>
    );
  return (
    <>
      <button
        className="wr-memory"
        type="button"
        onClick={() => setView('list')}
      >
        <NotebookText size={18} aria-hidden="true" />
        기억 관리
        <ChevronRight size={16} aria-hidden="true" />
      </button>
      <button className="wr-delete" type="button" onClick={() => setView('confirm')} disabled={busy}>
        <Trash2 size={18} aria-hidden="true" />
        대화 삭제
      </button>
    </>
  );
}
type InlineNode = {
  type: string; value?: string; children?: InlineNode[];
  position?: { start: {offset?:number}; end: {offset?:number} };
};

// CommonMark treats a closing delimiter between punctuation and Hangul as literal.
// Repair only unparsed text, leaving escapes, code, URLs and valid emphasis intact.
function koreanStrong() {
  return (tree: InlineNode, file: {value: unknown}) => {
    const source = String(file.value);
    function expand(node: InlineNode): InlineNode[] {
      if (node.children) node.children = node.children.flatMap(expand);
      const value = node.value;
      if (node.type !== 'text' || !value || !value.includes('**') ||
          source.slice(node.position?.start.offset,node.position?.end.offset) !== value) return [node];
      const parts: InlineNode[] = [];
      let start = 0;
      for (const match of value.matchAll(/(?<!\*)\*\*(?!\s)([^*\n]+?[\p{P}\p{S}])\*\*(?=[가-힣])/gu)) {
        if (match.index > start) parts.push({type:'text',value:value.slice(start,match.index)});
        parts.push({type:'strong',children:[{type:'text',value:match[1]!}]});
        start = match.index + match[0].length;
      }
      if (!start) return [node];
      if (start < value.length) parts.push({type:'text',value:value.slice(start)});
      return parts;
    }
    expand(tree);
  };
}
type RevealStep={at:number;show:()=>void};
function prepareWords(block: HTMLElement, time:number, steps:RevealStep[], restore:(()=>void)[]) {
  const walk=document.createTreeWalker(block,NodeFilter.SHOW_TEXT);
  for (let next=walk.nextNode();next;next=walk.nextNode()) {
    const node=next as Text;
    const text=node.data;
    if(!text.trim()) continue;
    const holder=document.createElement('span');
    node.before(holder);
    node.data='';
    restore.push(()=>{node.data=text;holder.remove()});
    for(const word of text.match(/\s+|\S+\s*/gu) ?? []) {
      steps.push({at:time,show:()=>{
        const span=document.createElement('span');
        span.textContent=word;
        holder.append(span);
        span.animate([{opacity:0},{opacity:1}],{duration:145,easing:'ease-out'});
      }});
      if(word.trim()) time+=Math.min(90,25+word.length*8)+(/[.!?。！？]$/u.test(word.trim())?65:0);
    }
  }
  return time;
}
// Animate complete words after parsing. Keep links, tables and code intact.
function revealAnswer(root: HTMLElement) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const blocks = Array.from(root.children) as HTMLElement[];
  const steps: RevealStep[] = [];
  const restore: (()=>void)[] = [];
  let time=0;
  for (const block of blocks) {
    const atomic=block.matches('pre,.wr-table') || !!block.querySelector('table,pre');
    block.hidden=true;
    steps.push({at:time,show:()=>{
      block.hidden=false;
      if(atomic) block.animate([{opacity:0},{opacity:1}],{duration:145,easing:'ease-out'});
    }});
    if (!atomic) time=prepareWords(block,time,steps,restore);
    time+=atomic?165:55;
  }
  const pace=Math.max(1,time/3000);
  const start=performance.now();
  let frame=0,index=0,done=false;
  function finish(){
    if(done)return;
    done=true;
    cancelAnimationFrame(frame);
    root.removeEventListener('pointerdown',finish);
    for(const block of blocks) block.hidden=false;
    for(const reset of restore) reset();
  }
  function tick(now:number){
    const elapsed=now-start;
    while(index<steps.length && steps[index]!.at<=elapsed*pace) steps[index++]!.show();
    if(elapsed>=time/pace+145) return finish();
    frame=requestAnimationFrame(tick);
  }
  root.addEventListener('pointerdown',finish);
  tick(start);
  return finish;
}

function RichText({
  animate,
  text,
  link,
  cite,
}: {
  text: string;
  link: (slug: string) => void;
  animate?: boolean | undefined;
  cite?: (index: number) => ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [initial] = useState(animate);
  useLayoutEffect(()=>{ if(initial && root.current) return revealAnswer(root.current); },[initial,text]);
  return (
    <div ref={root} className="wr-md">
      <Markdown
        remarkPlugins={[gfm, koreanStrong]}
        skipHtml
        components={{
          table: ({ children }) => (
            <div className="wr-table" tabIndex={0}>
              <table>{children}</table>
            </div>
          ),
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ href, children }) => {
            if (href?.startsWith('#wr-ref-'))
              return <>{cite?.(Number(href.slice(8)))}</>;
            if (href?.startsWith('#wr-doc-'))
              return (
                <button
                  className="wr-wiki"
                  type="button"
                  onClick={() => link(href.slice(8))}
                >
                  {children}
                </button>
              );
            return href && /^https?:\/\//i.test(href) ? (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            ) : (
              <>{children}</>
            );
          },
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}
function Question({
  text,
  link,
}: {
  text: string;
  link: (slug: string) => void;
}) {
  return (
    <Bubble mine text={text}>
      <RichText text={text} link={link} />
    </Bubble>
  );
}
export function RimiOutgoing({
  text,
  link,
}: {
  text: string;
  link: (slug: string) => void;
}) {
  return (
    <article className="wr-turn">
      <Question text={text} link={link} />
    </article>
  );
}
type Feedback = (helpful:boolean|null,comment?:string)=>Promise<unknown>;
function useRating(turn:Turn, send?:Feedback) {
  const [value,set]=useState(turn.helpful);
  const [editing,edit]=useState(false);
  const [comment,write]=useState(turn.feedbackComment ?? '');
  const [busy,wait]=useState(false);
  const [failed,fail]=useState(false);
  useEffect(()=>set(turn.helpful),[turn.helpful]);
  async function submit(next:boolean|null, note?:string) {
    if(!send || busy) return;
    wait(true);
    fail(false);
    try {
      if(!await send(next,note)) { fail(true); return; }
      set(next);
      write(note ?? '');
      edit(next===false && note===undefined);
    } catch { fail(true); } finally { wait(false); }
  }
  if(!send || turn.hidden) return {};
  return {
    actions: [true,false].map(up=>{
      const Icon=up?ThumbsUp:ThumbsDown;
      const label=up?'좋아요':'싫어요';
      return <button type="button" key={label} title={label} aria-label={label} aria-pressed={value===up} disabled={busy}
        onClick={()=>void submit(value===up?null:up)}><Icon size={16} /></button>;
    }),
    form: <>
      {editing && <form className="wr-opinion" onSubmit={e=>{e.preventDefault();void submit(false,comment.trim());}}>
        <textarea rows={2} maxLength={600} placeholder="어떤 점이 아쉬웠나요? (선택)" aria-label="의견" value={comment} onChange={e=>write(e.target.value)} />
        <div><button type="button" onClick={()=>edit(false)}>닫기</button>
        <button type="submit" disabled={busy || !comment.trim()}>의견 보내기</button></div>
      </form>}
      {failed && <small role="alert">평가를 저장하지 못했어요. 다시 시도해 주세요.</small>}
    </>,
  };
}

export function RimiMessage({
  feedback,
  animate,
  turn,
  open,
  selectedRevision,
  review,
  link,
}: {
  feedback?: Feedback;
  turn: Turn;
  animate?: boolean;
  open: (source: Citation) => void;
  selectedRevision?: number | undefined;
  review: (id: string) => void;
  link: (slug: string) => void;
}) {
  const rating=useRating(turn,feedback);
  const refs = turn.citations ?? [];
  function cite(i: number) {
    const ref = refs[i];
    return ref ? (
      <sup>
        <button
          type="button"
          title={ref.title + ' · ' + ref.number + '판'}
          onClick={() => open(ref)}
        >
          [{i + 1}]
        </button>
      </sup>
    ) : null;
  }
  return (
    <article className="wr-turn">
      {turn.question && <Question text={turn.question} link={link} />}
      <Bubble
        text={[
          turn.markdown ?? turn.answer,
          ...(turn.excerpts ?? []).map((c) => c.title + '\n' + c.markdown),
        ]
          .filter(Boolean)
          .join('\n\n')}
        actions={rating.actions}
        date={turn.createdAt}
      >
        <RichText animate={animate} text={turn.markdown ?? turn.answer} link={link} cite={cite} />
        {turn.excerpts?.map((c) => (
          <section
            key={c.revisionId}
            className="wr-excerpt"
            data-selected={selectedRevision === c.revisionId}
            onClick={(e) => {
              if (
                (e.target as Element).closest(
                  'button,a,input,select,textarea,summary',
                ) ||
                !window.getSelection()?.isCollapsed
              )
                return;
              e.currentTarget.querySelector('button')?.click();
            }}
          >
            <button
              type="button"
              aria-pressed={selectedRevision === c.revisionId}
              onClick={() => open(c)}
            >
              <FileText size={15} aria-hidden="true" />
              <span>{c.title}</span>
              <small>{c.number}판</small>
            </button>
            <RichText text={c.markdown} link={link} />
          </section>
        ))}
        {turn.changeId && (
          <button
            type="button"
            className="wr-link"
            onClick={() => review(turn.changeId!)}
          >
            {turn.status === 'APPLIED' ? '적용한 판 보기' : '문서 초안 검토'} ↗
          </button>
        )}
        {turn.historical && (
          <small className="wr-historical">이 답변은 문서가 수정되기 전의 판을 참고했어요.</small>
        )}
      </Bubble>
      {rating.form}
    </article>
  );
}
export const rimiStyles = `.wr-log-frame{position:relative;display:flex;flex-direction:column;min-height:0;flex:1;isolation:isolate}
.wr-log-frame::before,.wr-log-frame::after{content:"";position:absolute;left:0;right:0;z-index:1;pointer-events:none}
.wr-log-frame::before{top:0;height:var(--wr-top,0px);background:linear-gradient(to bottom,var(--surface,#fff),transparent)}
.wr-log-frame::after{bottom:0;height:var(--wr-bottom,0px);background:linear-gradient(to top,var(--surface,#fff),transparent)}
.wr-chat-log{overscroll-behavior:contain;overflow-anchor:none}
.wr-log-frame:has(+.wr-dock .wr-pending) .wr-chat-log{padding-bottom:56px}
.wr-dock{position:relative;flex:none;margin:12px 16px max(16px,env(safe-area-inset-bottom));color:var(--ink,#162820)}
.wr-dock .wr-composer{display:flex;flex-wrap:wrap;align-items:center;gap:5px;border:1px solid var(--line,#d7dfda);border-radius:24px;box-shadow:0 5px 18px #0f372912;background:var(--surface,#fff);padding:12px 10px 8px;margin:0}
.wr-dock .wr-composer:focus-within{border-color:var(--brand,#176b56)}
.wr-dock .wr-composer textarea[aria-label]{flex:0 0 100%;width:100%;padding:2px 8px;min-height:28px;margin:0;line-height:24px;font-size:16px;box-sizing:border-box;field-sizing:content;max-height:96px;border:0;outline:none;background:transparent;color:inherit;resize:none;border-radius:0}
.wr-dock .wr-composer button.wr-send{display:grid;place-items:center;width:40px;height:40px;margin:0 0 0 auto;padding:0;border:0;border-radius:50%;background:var(--brand,#176b56);color:var(--on-brand,#fff)}
.wr-dock .wr-composer .wr-resume+button.wr-send{margin-left:0}
.wr-dock .wr-composer:has(.wr-resume) .wr-model{max-width:calc(100% - 188px)}
@media(max-width:480px){
  .wr-dock .wr-composer:has(.wr-resume) .wr-model{max-width:calc(100% - 135px)}
  .wr-dock .wr-composer button.wr-resume span{display:none}
  .wr-dock .wr-composer button.wr-resume svg{width:18px;height:18px}
}
.wr-dock .wr-composer button.wr-resume{display:inline-flex;align-items:center;gap:4px;border:0;border-radius:18px;font:inherit;font-size:13px;font-weight:600;background:transparent;color:var(--brand,#176b56);padding:7px 9px;white-space:nowrap}
.wr-dock .wr-composer button.wr-resume:hover{background:color-mix(in srgb,currentColor 8%,transparent)}
.wr-dock .wr-composer .wr-send:enabled:hover{filter:brightness(.92)}
.wr-dock .wr-composer .wr-send:disabled{opacity:.45;cursor:default}
.wr-dock button.wr-latest{display:grid;place-items:center;position:absolute;z-index:2;left:50%;bottom:calc(100% + 12px);transform:translateX(-50%);background:var(--surface,#fff);color:var(--ink,#1c3029);box-shadow:0 2px 7px #11231c14;border:1px solid var(--line,#d7dfda);border-radius:99px;min-width:36px;min-height:36px;height:36px;padding:0 9px;margin:0}
.wr-dock button.wr-latest:hover{background:var(--brand-soft,#eff6f3)}
.wr-dock .wr-latest .wr-pending{padding:0 2px;color:var(--muted,#627069);min-height:0}
.wr-dock .wr-composer button{margin:0}
.wr-dock .wr-composer :is(input,select){margin:0;flex:1;max-width:190px;padding:6px 8px;font-size:13px;border:1px solid var(--line,#d7dfda);border-radius:10px}

.wr-head .wr-avatar{display:grid;place-items:center;width:60px;height:60px}
.wr-avatar canvas,.wr-head .wr-avatar img{grid-area:1/1;width:60px;height:60px;pointer-events:none}
.wr-dock .wr-composer .wr-add,.wr-dock .wr-photos button{display:grid;place-items:center;min-width:0;min-height:0;border:0;padding:0;border-radius:50%;height:36px;width:36px;background:transparent;color:inherit;cursor:pointer}
.wr-dock .wr-composer .wr-add:hover{background:var(--brand-soft,#eff6f3)}
.wr-dock .wr-photos,.wr-photo-note{display:flex;flex:0 0 100%;box-sizing:border-box;gap:12px;padding:4px 8px 6px}
.wr-photo-note{color:var(--muted,#627069);font-size:13px}
.wr-photos>div{position:relative;min-width:0}
.wr-photos img{display:block;width:76px;max-width:100%;aspect-ratio:1;object-fit:cover;border-radius:13px;border:1px solid var(--line,#d7dfda)}
.wr-dock .wr-photos button{position:absolute;right:-5px;top:-5px;background:#202523;color:white;width:22px;height:22px;border:2px solid var(--surface,#fff)}
.wr-model{position:relative;min-width:0;max-width:calc(100% - 88px);margin-right:auto}
.wr-model.wr-model button{display:flex;align-items:center;justify-content:flex-start;margin:0;padding:6px 9px;gap:7px;border:0;border-radius:10px;min-height:34px;min-width:0;color:inherit;background:transparent;cursor:pointer;font-size:13px;font-weight:550}
.wr-model.wr-model>button{color:var(--muted,#637369);max-width:100%}
.wr-model button span{text-overflow:ellipsis;overflow:hidden;white-space:nowrap}
.wr-model [role=menu]{position:absolute;left:0;bottom:calc(100% + 9px);border-radius:16px;background:var(--surface,Canvas);border:1px solid var(--line,#d7dfda);padding:6px;box-shadow:0 6px 26px #102d2320;width:min(264px,72vw);z-index:3;max-height:45dvh;overflow:auto}
.wr-model [role=menu] button{width:100%;min-height:42px;font-size:14px}
.wr-model [role=menu] span{margin-right:auto}
.wr-model small{color:var(--muted,#637369)}
.wr-model [role=menu] p{font-size:12px;line-height:1.5;margin:5px;padding:8px 4px 2px;border-top:1px solid var(--line,#ddd);color:var(--muted,#637369)}
.wr-model.wr-model button:is(:hover,:focus-visible,[aria-expanded=true]){background:var(--brand-soft,#ecf5f0)}
.wr-pending{display:flex;align-items:center;gap:4px;color:var(--brand,#146650);min-height:36px;padding:0 4px}
.wr-pending span{white-space:nowrap;margin-right:3px;color:var(--muted,#637369);font-size:13px}
.wr-pending i{display:block;width:4px;height:4px;border-radius:50%;background:currentColor;opacity:.6}
@media(prefers-reduced-motion:no-preference){
.wr-pending i{animation:wrPulse 1.2s ease-in-out infinite both}
.wr-pending i:nth-of-type(2){animation-delay:.14s}.wr-pending i:nth-of-type(3){animation-delay:.28s}
}
@keyframes wrPulse{0%,65%,100%{opacity:.32;transform:translateY(0)}32%{opacity:1;transform:translateY(-3px)}}

.wr-head .wr-menu{width:min(288px,calc(100% - 24px));padding:7px;text-align:left;box-shadow:0 6px 28px #102d231a}
.wr-menu .wr-scope{padding:9px 12px 12px;font-size:13px;color:var(--muted,#637369);border-bottom:1px solid var(--line,#ddd);overflow-wrap:anywhere}
.wr-head .wr-menu .wr-memory{margin:0}
.wr-head .wr-menu .wr-delete,.wr-head .wr-menu .wr-memory{box-sizing:border-box;display:flex;align-items:center;justify-content:flex-start;gap:12px;width:100%;border:0;background:transparent;border-radius:10px;padding:11px 12px;color:inherit;cursor:pointer;font-size:14px;font-weight:550;min-height:44px}

.wr-head .wr-menu .wr-memory svg:last-child{margin-left:auto}

.wr-head .wr-confirm{display:flex;flex-direction:column;justify-content:space-between;height:100%;box-sizing:border-box;padding:5px 8px}
.wr-head .wr-confirm p{font-size:13px;line-height:1.45;margin:0;text-align:left}
.wr-head .wr-confirm div{display:flex;justify-content:flex-end;gap:6px}
.wr-head .wr-confirm button{border:0;border-radius:9px;padding:6px 13px;background:var(--surface-muted,#eef2ef);font:inherit;font-size:13px;cursor:pointer;color:inherit}
.wr-head .wr-confirm button:last-child{background:var(--status-danger,#b53a36);color:white}
.wr-head .wr-menu .wr-delete{color:var(--status-danger,#b53a36)}
.wr-head .wr-menu .wr-delete:hover,.wr-head .wr-menu .wr-memory:hover{background:color-mix(in srgb,currentColor 7%,transparent)}
.wr-head.wr-head{box-sizing:border-box;height:116px}
.wr-name small{font-size:11px;line-height:15px;color:var(--muted,#737d78);font-weight:400;white-space:nowrap}
.wr-name{flex-direction:column;display:inline-flex;align-items:center;justify-content:center;background:var(--surface,Canvas);border:1px solid var(--line,#d7dfda);padding:2px 12px;line-height:20px;border-radius:999px;box-shadow:0 1px 3px #172d2110}
.wr-head .wr-menu{width:min(256px,calc(100% - 24px));height:116px;overscroll-behavior:contain}
.wr-head .wr-menu .wr-memory,.wr-head .wr-menu .wr-delete{height:50px}
.wr-tools{position:sticky;top:-7px;background:var(--surface,Canvas)}
.wr-scope-choice{display:flex;align-items:center;position:relative}
.wr-scope-choice select{appearance:none;border:0;background:transparent;color:inherit;font:inherit;padding:4px 22px 4px 4px;cursor:pointer}
.wr-scope-choice svg{position:absolute;right:3px;pointer-events:none}
.wr-head .wr-menu .wr-empty{padding:0;line-height:56px;margin:0}
.wr-head .wr-menu .wr-fields{padding:4px 0 0;display:block}
.wr-head .wr-menu .wr-fields textarea{display:block;min-height:0;height:54px;padding:6px 9px;margin:0}
.wr-head .wr-menu:has(.wr-personal){height:166px}
.wr-head .wr-personal{margin:0}
.wr-personal summary{list-style:none;cursor:pointer;display:flex;align-items:center;justify-content:space-between;height:44px;padding:0 12px}
.wr-personal summary::-webkit-details-marker{display:none}
.wr-personal[open] summary svg{transform:rotate(90deg)}
.wr-tools,.wr-note{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px;border-bottom:1px solid var(--line,#eee)}
.wr-head .wr-tools button,.wr-tools span,.wr-head .wr-note button{display:grid;place-items:center;color:inherit;background:transparent;border:0;min-width:32px;min-height:32px;padding:0;margin:0}
.wr-note{padding:10px;overflow-wrap:anywhere}
.wr-note small,.wr-empty{color:var(--muted,#637369)}
.wr-empty{padding:26px 4px;text-align:center;font-size:14px}
.wr-fields textarea{resize:none}
.wr-fields{display:grid;gap:9px;padding:8px;overflow-wrap:anywhere}
.wr-fields select,.wr-fields textarea{width:100%;box-sizing:border-box;border:1px solid var(--line,#ddd);border-radius:9px;padding:9px;background:transparent;font:inherit;color:inherit}
.wr-head .wr-fields button{padding:7px 12px;border-radius:9px;background:var(--brand,#146650);color:white;justify-self:end}
.wr-head .wr-fields button:disabled{opacity:.45}
.wr-turn .wr-row:not(.wr-me){max-width:100%}
.wr-row:not(.wr-me) .wr-text{background:transparent;padding:4px 0;white-space:normal}
.wr-md{white-space:normal;line-height:1.7;overflow-wrap:anywhere;min-width:0}
.wr-md > [hidden]{display:none!important}
.wr-md :is(p,h1,h2,h3,h4,h5,h6,ul,ol,blockquote,pre,.wr-table){margin:0 0 .8em}
.wr-md :is(h1,h2,h3,h4,h5,h6){font-size:1.1em;line-height:1.45;font-weight:700;margin:1.15em 0 .4em}
.wr-md h1{font-size:1.28em}.wr-md h2{font-size:1.18em}
.wr-md>:first-child{margin-top:0}.wr-md>:last-child{margin-bottom:0}
.wr-md ul{list-style:disc}.wr-md ol{list-style:decimal}.wr-md :is(ul,ol){padding-left:1.5em}
.wr-md li+li{margin-top:.25em}.wr-md li>ul,.wr-md li>ol{margin-bottom:0}
.wr-md hr{border:0;border-top:1px solid var(--line,#ddd);margin:1.35em 0}.wr-md hr+ :is(h1,h2,h3,h4,p){margin-top:0}
.wr-md blockquote{border-left:3px solid var(--brand,#146650);padding-left:12px}
.wr-md code,.wr-md pre{background:color-mix(in srgb,currentColor 6%,transparent);border-radius:6px;font-size:.92em;padding:.12em .35em}
.wr-md pre{padding:12px;overflow:auto;white-space:pre}.wr-md pre code{padding:0;background:none;font-size:inherit}
.wr-table{overflow-x:auto;max-width:100%}.wr-table table{border-collapse:collapse;width:100%;font-size:.93em}
.wr-table :is(th,td){padding:9px 12px;border-bottom:1px solid var(--line,#ddd);text-align:left;white-space:nowrap}.wr-table th{font-weight:700}
.wr-turn .wr-row .wr-wiki,.wr-md a{display:inline;padding:0;text-decoration:underline;text-underline-offset:3px;cursor:pointer;color:var(--brand,#146650)}
.wr-turn .wr-me .wr-md a{color:inherit}
.wr-turn .wr-historical{display:block;margin-top:10px;font-size:12px;line-height:1.55;color:var(--muted,#637369);font-weight:400}
.wr-turn .wr-row:has(.wr-excerpt){width:100%}
.wr-turn .wr-row .wr-excerpt{box-sizing:border-box;width:100%;margin:8px 0;border:1px solid var(--line,#d7dfda);border-radius:14px;padding:15px 17px;cursor:pointer;transition:border-color .14s,background-color .14s}
.wr-turn .wr-row .wr-excerpt>button,.wr-turn .wr-row .wr-excerpt>button:is(:hover,[aria-pressed=true]){display:flex;gap:7px;width:100%;border:none;min-height:0;line-height:20px;padding:0;margin:0 0 10px;align-items:center;justify-content:flex-start;background:transparent;text-align:left;border-radius:0;font-size:14px}
.wr-excerpt>button small{margin-left:auto;color:var(--muted,#637369);font-size:12px;font-weight:400;white-space:nowrap}
.wr-turn .wr-row .wr-excerpt:has(>button:focus-visible){outline:2px solid var(--brand,#156950);outline-offset:2px}
.wr-turn .wr-row .wr-excerpt>button:focus-visible{outline:none}
@media(hover:hover){.wr-turn .wr-row .wr-excerpt:hover{border-color:color-mix(in srgb,var(--brand,#156950) 50%,transparent);background:color-mix(in srgb,var(--brand,#156950) 4%,transparent)}}
.wr-turn .wr-row .wr-excerpt[data-selected=true]{border-color:var(--brand,#156950);background:color-mix(in srgb,var(--brand,#156950) 7%,transparent)}
.wr-excerpt .wr-md :is(h1,h2,h3){font-size:1.04em;margin-bottom:.35em}
.wr-head{position:relative;display:flex;flex:none;align-items:center;flex-direction:column;font-size:14px;font-weight:650;padding:6px 0 10px}
.wr-head img{width:56px;height:56px;object-fit:contain}
.wr-head>button,.wr-turn button{font:inherit;background:transparent;border:0;color:inherit;cursor:pointer}
.wr-head>button{position:absolute;top:12px;left:12px;width:38px;height:40px;display:grid;place-items:center;padding:0}
.wr-menu{position:absolute;top:56px;left:12px;z-index:4;width:min(360px,calc(100% - 24px));padding:18px;box-sizing:border-box;max-height:55vh;overflow:auto;border:1px solid var(--line,#ddd);background:var(--surface,Canvas);color:inherit;box-shadow:0 8px 28px #14272119;border-radius:16px;font-weight:400}
.wr-row{width:fit-content;max-width:90%;position:relative;padding-bottom:28px;overflow-wrap:anywhere}
.wr-me{margin-left:auto}
.wr-text{border-radius:19px;background:color-mix(in srgb,currentColor 6%,transparent);padding:10px 15px;white-space:pre-wrap;line-height:1.6;font-size:15px}
.wr-me .wr-text{background:var(--brand,#12654f);color:white}
.wr-turn .wr-row button{display:inline-flex;align-items:center;min-height:0;min-width:0;padding:0 3px;color:var(--brand,#16745e);font-weight:600}
.wr-turn .wr-row sup button{line-height:1.45;min-height:22px;min-width:25px;justify-content:center}
.wr-turn .wr-row .wr-link{display:flex;white-space:normal;text-align:left;margin-top:9px;padding:8px;background:var(--surface,Canvas);border-radius:10px;font-size:14px}
.wr-info{display:flex;align-items:center;position:absolute;bottom:0;height:28px;gap:5px;font-size:12px;color:var(--muted,#737e7b);white-space:nowrap;opacity:0;transition:opacity .14s}
.wr-turn .wr-info button[aria-pressed=true],.wr-turn .wr-info button:hover{background:var(--hover,#eaf3ef);color:var(--brand,#146c55);border-radius:50%}
.wr-turn .wr-opinion{margin:8px 0 0;padding:12px;border:1px solid var(--line,#d6dfda);border-radius:16px}
.wr-opinion textarea{display:block;font:inherit;font-size:14px;width:100%;resize:vertical;color:inherit;background:none;border:none}
.wr-opinion>div{display:flex;justify-content:flex-end;gap:8px;margin-top:6px}
.wr-turn .wr-opinion button{font-size:13px;border-radius:18px;padding:6px 12px}
.wr-turn .wr-opinion button[type=submit]{background:var(--brand,#146c55);color:white}
.wr-opinion button:disabled{opacity:.5}
.wr-me .wr-info{right:0}
.wr-row:hover .wr-info,.wr-row:focus-within .wr-info{opacity:1}
.wr-turn .wr-info button{height:28px;width:28px;justify-content:center;color:inherit}
@media(hover:none){.wr-info{opacity:1}}
`;
