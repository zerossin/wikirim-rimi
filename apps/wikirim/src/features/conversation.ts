import { randomBytes } from 'node:crypto';
import type { ConversationScope, Message } from '@companion/core';
import type { WikiConnection } from './connection.js';
import { record, string } from './contracts.js';

type Hooks = {
  history(): Promise<readonly Message[]>;
  busy(): boolean;
  review(): boolean;
  send(text: string): Promise<void>;
  ended(): void;
};

export class ConversationLink {
  readonly key = randomBytes(16).toString('hex');
  private readonly path: string;
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private watching = false;
  private failed = false;
  private ack?: string;
  private previous = '';
  private readonly until = Date.now() + 1800000;

  constructor(scope: ConversationScope, private connection: WikiConnection, private hooks: Hooks) {
    this.path = '/api/mcp/conversation/' + scope.source.viewId;
  }
  private request(payload: object) {
    return this.connection.request(this.path, 'POST', { key: this.key, ...payload }, ['wiki:read','wiki:sync']);
  }
  stop() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    void this.request({ stop: true }).catch(() => {});
  }
  async start() { await this.poll(true); }
  private async poll(start = false): Promise<void> {
    if (this.closed) return;
    try {
      if (Date.now() >= this.until) throw new Error();
      const messages = this.watching ? (await this.hooks.history()).map(({ role, text }) =>
        ({ role, text: text.length > 4000 ? text.slice(0, 4000) + '…' : text })) : [];
      if (this.closed) return;
      const state = { messages, busy: this.hooks.busy(), review: this.hooks.review(), failed: this.failed };
      const serialized = JSON.stringify(state);
      const reply = await this.request({ start, ack: this.ack,
        ...(this.watching && serialized !== this.previous ? { state } : {}) });
      if (this.closed) return;
      this.previous = this.watching && reply.watching && !reply.refresh ? serialized : '';
      this.watching = reply.watching === true;
      this.accept(reply.command);
      this.timer = setTimeout(() => void this.poll(), this.watching ? 2500 : 5000);
    } catch (error) {
      if (this.closed) return;
      this.stop(); this.hooks.ended();
      if (start) throw error;
    }
  }
  private accept(incoming: unknown) {
      if (incoming) {
        const command = record(incoming);
        const id = string(command.id, 64);
        if (id !== this.ack) {
          this.ack = id;
          this.failed = false;
          void this.hooks.send(string(command.text, 8192)).catch(() => { this.failed = true; });
        }
      }
  }
}
