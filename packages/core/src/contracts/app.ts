import type { ConversationScope } from './common.js';
import type { SourceAdapter } from './source.js';
import type { ToolDefinition } from './tools.js';

export interface AppMode {
  readonly id: string;
  readonly name: string;
  readonly instructions: string;
  readonly canonOnly: boolean;
  readonly allowDocumentChanges: boolean;
}

export interface ScreenContext {
  readonly scope: ConversationScope | null;
}

/** Screen은 앱의 UI 타입이다. 코어 계약은 React와 Electron에 의존하지 않는다. */
export interface ScreenExtension<Screen = unknown> {
  readonly id: string;
  readonly title: string;
  readonly screen: Screen;
}

export interface AppDefinition<Screen = unknown> {
  readonly id: string;
  readonly name: string;
  readonly instructions: string;
  readonly sources: readonly SourceAdapter[];
  readonly tools: readonly ToolDefinition[];
  readonly modes: readonly AppMode[];
  readonly screens: readonly ScreenExtension<Screen>[];
}
