import { join, isAbsolute } from 'node:path';
import { openLocalToolStore, runLocalMcpServer } from '@companion/core';
import type { ConversationScope } from '@companion/core';
import { Preferences } from '../features/preferences.js';
import { positiveId, sourceKey } from '../features/contracts.js';
import { localWorldSession } from './session.js';

export async function launchLocalMcp(dataDirectory: () => string, args: readonly string[], onClose: () => void = () => {}): Promise<void> {
  const flags = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]!; const value = args[index + 1];
    if (!['--data-dir', '--world', '--view', '--mode'].includes(key) || !value || value.startsWith('--') || flags.has(key)) throw new Error('사용법: --mcp [--world <숲 ID> --view <조회 위키 ID>] [--mode normal|play]');
    flags.set(key, value);
  }
  const data = flags.get('--data-dir') ?? dataDirectory();
  if (!isAbsolute(data)) throw new Error('자료 폴더의 절대 경로가 필요합니다.');
  const store = openLocalToolStore(join(data, 'companion.sqlite'), ['normal', 'play']);
  try {
    const preferences = new Preferences(join(data, 'wikirim-v1.json')); await preferences.load();
    const selected = preferences.data.source;
    if (!selected) throw new Error('앱에서 기본 세계관을 선택한 뒤 다시 연결하세요.');
    const rootId = flags.has('--world') ? positiveId(flags.get('--world')) : selected.rootId;
    const viewId = flags.has('--view') ? positiveId(flags.get('--view')) : flags.has('--world') ? rootId : selected.viewId;
    const modeId = flags.get('--mode') ?? 'normal';
    if (!['normal', 'play'].includes(modeId)) throw new Error('모드는 normal 또는 play를 선택하세요.');
    const source = { ...selected, rootId, viewId };
    const saved = preferences.data.conversations.find((item) => sourceKey(item.scope.source) === sourceKey(source) && item.scope.modeId === modeId);
    const scope: ConversationScope = saved?.scope ?? { source, modeId, conversationId: 'external-mcp', branchId: 'main' };
    await runLocalMcpServer(localWorldSession(store, scope), async () => { await store.close(); onClose(); });
  } catch (error) { await store.close(); throw error; }
}
