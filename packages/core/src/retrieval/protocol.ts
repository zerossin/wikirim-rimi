import type { Evidence, SourceReference, SourceScope } from '../contracts/common.js';
import type { RetrievalQuery } from '../contracts/services.js';
import type { IndexedDocument } from './database.js';

export type Command =
  | { method: 'upsert'; value: IndexedDocument }
  | { method: 'remove'; source: SourceReference }
  | { method: 'removeScope'; scope: SourceScope }
  | { method: 'search' | 'findAliases'; query: RetrievalQuery }
  | { method: 'followLinks'; source: SourceReference; query: RetrievalQuery }
  | { method: 'close' };
export interface Response { id: number; value?: readonly Evidence[]; error?: string }
