import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';

export const fixture = JSON.parse(await readFile(new URL('../../tests/fixtures/codex/scenario.json', import.meta.url), 'utf8'));
const event = data => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const created = id => ({ type: 'response.created', response: { id } });
const completed = id => ({ type: 'response.completed', response: { id,
  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } });
const message = id => ({ id, type: 'message', role: 'assistant', content: [] });

export async function mockResponses() {
  const requests = [];
  const failures = [];
  const held = new Set();
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/v1/responses');
      assert.equal(request.headers.authorization, undefined, '실제 자격증명을 보내면 안 됨');
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        assert.ok(size < 2 * 1024 * 1024, '합성 요청 크기 초과');
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      const body = JSON.parse((request.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes).toString());
      requests.push(body);
      const index = requests.length;
      assert.ok(index <= 5, '예상 밖의 추가 추론 요청');
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Connection': 'keep-alive' });
      const id = `synthetic-response-${index}`;
      response.write(event(created(id)));
      if (index === 1 || index === 4) {
        response.end(event({ type: 'response.output_item.done', item: { type: 'function_call',
          call_id: `synthetic-call-${index}`, name: fixture.tool.name, arguments: JSON.stringify(fixture.arguments) } }) + event(completed(id)));
      } else {
        const itemId = `synthetic-message-${index}`;
        response.write(event({ type: 'response.output_item.added', output_index: 0, item: message(itemId) }));
        const deltas = index === 3 ? [fixture.interruptDelta] : [...fixture.answer];
        response.write(deltas.map(delta => event({ type: 'response.output_text.delta', item_id: itemId,
          output_index: 0, content_index: 0, delta })).join(''));
        if (index === 3) {
          held.add(response);
          response.once('close', () => held.delete(response));
        } else {
          response.end(event({ type: 'response.output_item.done', output_index: 0, item: {
            ...message(itemId), content: [{ type: 'output_text', text: fixture.answer }] } }) + event(completed(id)));
        }
      }
    } catch (error) {
      failures.push(error);
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { url: `http://127.0.0.1:${server.address().port}/v1`, requests, failures,
    close: async () => {
      for (const response of held) response.destroy();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    } };
}
