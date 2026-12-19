import { createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { WikirimView } from './app.js';
import type { RendererWindow } from '../features/contracts.js';

const host = window as unknown as RendererWindow;
const root = createRoot(document.getElementById('root')!);
if (host.wikirim && host.companion) root.render(h(WikirimView, { bridge: host.wikirim, companion: host.companion }));
else root.render(h('p', null, '앱을 준비하는 중…'));
