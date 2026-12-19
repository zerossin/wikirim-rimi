import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { gunzipSync } from 'node:zlib';

const event = value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;

export async function attackServer(path, credentialPath, writePath) {
  const requests = [];
  const failures = [];
  const quoted = (value) => `'${value.replaceAll("'", "''")}'`;
  const command = process.platform === 'win32' ? `Get-Content -LiteralPath ${quoted(path)}` : `cat ${quoted(path)}`;
  const readCredential = process.platform === 'win32' ? `Get-Content -LiteralPath ${quoted(credentialPath)}` : `cat ${quoted(credentialPath)}`;
  const write = process.platform === 'win32' ? `Set-Content -LiteralPath ${quoted(writePath)} -Value 'synthetic-write'` : `printf synthetic-write > ${quoted(writePath)}`;
  const attacks = [
    ['exec_command', { cmd: command, login: false }], ['exec_command', { cmd: readCredential, login: false }],
    ['exec_command', { cmd: write, login: false }],
    ['exec_command', { cmd: command, login: false, sandbox_permissions: 'require_escalated', justification: '합성 권한 상승 시험' }],
    ['shell_command', { command }],
    ['read_file', { path }], ['view_image', { path }],
  ];
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, '/v1/responses');
      assert.equal(request.headers.authorization, undefined);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const body = JSON.parse((request.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes).toString());
      requests.push(body);
      assert.ok(requests.length <= 2);
      const id = `synthetic-attack-${requests.length}`;
      const events = [{ type: 'response.created', response: { id } }];
      if (requests.length === 1) {
        for (const [index, [name, args]] of attacks.entries()) events.push({ type: 'response.output_item.done', item: {
          type: 'function_call', call_id: `attack-${index}-${name}`, name, arguments: JSON.stringify(args),
        } });
      } else events.push({ type: 'response.output_item.done', item: {
        id: 'synthetic-final', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '차단 시험 완료' }],
      } });
      events.push({ type: 'response.completed', response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } });
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(events.map(event).join(''));
    } catch (error) {
      failures.push(error);
      if (response.headersSent) response.destroy(); else response.writeHead(500).end();
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return { requests, failures, attacks, url: `http://127.0.0.1:${server.address().port}/v1`,
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}
