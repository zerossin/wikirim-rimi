import { createInterface } from 'node:readline';

// 제품 어댑터가 아니라 실제 공개 실행 파일을 검증하기 위한 JSONL 시험 클라이언트다.
export class TestRpc {
  constructor(child, timeout = 15_000) {
    this.child = child;
    this.timeout = timeout;
    this.nextId = 1;
    this.pending = new Map();
    this.messages = [];
    this.waiters = new Set();
    this.failure = null;
    this.closed = false;
    this.exited = new Promise(resolve => {
      const finish = () => { this.closed = true; resolve(); };
      child.once('close', finish);
      child.once('error', finish);
    });
    this.reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.reader.on('line', line => {
      try {
        if (line.length > 1024 * 1024) throw new Error('프로토콜 메시지 크기 초과');
        const message = JSON.parse(line);
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('잘못된 JSONL 메시지');
        this.receive(message);
      } catch (error) { this.fail(error); }
    });
    child.once('error', error => this.fail(error));
    child.once('exit', () => this.fail(new Error('app-server 종료')));
    child.stdin.on('error', error => this.fail(error));
  }

  receive(message) {
    if (Object.hasOwn(message, 'id') && !Object.hasOwn(message, 'method')) {
      this.response(message);
      return;
    }
    if (Object.hasOwn(message, 'id') && message.method !== 'item/tool/call') {
      // 승인·파일·프로세스 실행을 포함한 예상 밖 서버 요청은 모두 거절한다.
      this.send({ id: message.id, error: { code: -32601, message: '허용되지 않은 시험 요청' } });
      return;
    }
    this.messages.push(message);
    if (this.messages.length > 2000) throw new Error('시험 알림 한도 초과');
    for (const waiter of this.waiters) waiter();
  }

  response(message) {
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) waiter.reject(new Error(`RPC ${message.error.code}: ${message.error.message}`));
    else if (!Object.hasOwn(message, 'result')) waiter.reject(new Error('RPC 결과 누락'));
    else waiter.resolve(message.result);
  }

  fail(error) {
    this.failure ??= error;
    for (const waiter of this.pending.values()) waiter.reject(this.failure);
    this.pending.clear();
    for (const waiter of this.waiters) waiter();
  }

  send(message) {
    if (this.failure) throw this.failure;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async request(method, params) {
    if (this.failure) throw this.failure;
    const id = this.nextId++;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`RPC 시간 초과: ${method}`)); }, this.timeout);
        this.pending.set(id, { resolve, reject });
        this.send({ id, method, ...(params === undefined ? {} : { params }) });
      });
    } finally { clearTimeout(timer); this.pending.delete(id); }
  }

  next(method, predicate = () => true) {
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        settle(value);
      };
      const check = () => {
        try {
          const index = this.messages.findIndex(message => message.method === method && predicate(message.params));
          if (index >= 0) finish(resolve, this.messages.splice(index, 1)[0]);
          else if (this.failure) finish(reject, this.failure);
        } catch (error) { finish(reject, error); }
      };
      const timer = setTimeout(() => finish(reject, new Error(`알림 시간 초과: ${method}`)), this.timeout);
      this.waiters.add(check);
      check();
    });
  }

  async close() {
    if (this.closed) { this.reader.close(); return; }
    let timer;
    let deadline;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => this.child.kill(), 3000);
        deadline = setTimeout(() => reject(new Error('app-server 종료 시간 초과')), 6000);
        this.exited.then(resolve);
        this.child.stdin.end();
      });
    } finally { clearTimeout(timer); clearTimeout(deadline); this.reader.close(); }
  }
}
