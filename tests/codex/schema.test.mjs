import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from '../../scripts/codex/mock-responses.mjs';
import { inside, lock } from '../../scripts/codex/common.mjs';
import { contracts, projectSchemas, references, schemaPath } from '../../scripts/codex/schema.mjs';

const text = await readFile(schemaPath, 'utf8');
const schema = JSON.parse(text);

test('제공자 스키마는 실험 API와 모든 참조 정의를 포함한다', () => {
  assert.equal(schema['x-companion'].version, lock.version);
  assert.equal(schema['x-companion'].sourceCommit, lock.sourceCommit);
  assert.equal(schema['x-companion'].experimental, true);
  assert.ok(Buffer.byteLength(text) < 512 * 1024);
  for (const ref of references(schema)) {
    assert.ok(ref.startsWith('#/definitions/'));
    assert.ok(Object.hasOwn(schema.definitions, ref.slice('#/definitions/'.length)), ref);
  }
  assert.equal(schema.definitions.InitializeCapabilities.properties.experimentalApi.type, 'boolean');
  assert.equal(schema.definitions.ThreadStartParams.properties.dynamicTools.type[0], 'array');
  assert.ok(schema.definitions.DynamicToolCallParams.required.includes('arguments'));
  assert.ok(schema.definitions.DynamicToolCallResponse.required.includes('contentItems'));
});

test('브라우저·기기 코드·취소·모델·중단·재개 계약이 존재한다', () => {
  const variants = schema.definitions.LoginAccountParams.oneOf.flatMap(x => x.properties.type.enum);
  assert.ok(variants.includes('chatgpt'));
  assert.ok(variants.includes('chatgptDeviceCode'));
  const methods = schema['x-companion'].methods.clientRequests;
  for (const method of ['account/read', 'account/login/start', 'account/login/cancel', 'account/logout',
    'account/rateLimits/read', 'model/list', 'thread/start', 'thread/resume', 'turn/start', 'turn/interrupt']) {
    assert.ok(Object.hasOwn(methods, method), method);
  }
  assert.ok(schema.definitions.ThreadResumeParams.required.includes('threadId'));
  assert.deepEqual(schema.definitions.TurnInterruptParams.required, ['threadId', 'turnId']);
});

test('합성 도구 fixture는 생성된 정규 도구·결과 형식과 맞는다', () => {
  const dynamic = schema.definitions.DynamicToolSpec.oneOf.find(x => x.properties.type.enum.includes(fixture.tool.type));
  assert.ok(dynamic);
  for (const required of dynamic.required) assert.ok(Object.hasOwn(fixture.tool, required));
  const output = schema.definitions.DynamicToolCallOutputContentItem.oneOf.find(x =>
    x.properties.type.enum.includes(fixture.toolResult.contentItems[0].type));
  assert.ok(output);
  for (const required of output.required) assert.ok(Object.hasOwn(fixture.toolResult.contentItems[0], required));
  assert.equal(fixture.tool.inputSchema.additionalProperties, false);
});

test('추출기는 누락된 참조를 조용히 생략하지 않는다', async t => {
  const root = await mkdtemp(join(tmpdir(), 'companion-schema-test-'));
  t.after(async () => { inside(tmpdir(), root); await rm(root, { recursive: true, force: true }); });
  for (const entries of Object.values(contracts)) {
    for (const [folder, ...names] of Object.values(entries)) {
      await mkdir(join(root, folder), { recursive: true });
      for (const name of names.filter(Boolean)) {
        await writeFile(join(root, folder, `${name}.json`), JSON.stringify({ type: 'object' }));
      }
    }
  }
  await writeFile(join(root, 'v2/ThreadStartParams.json'), JSON.stringify({ $ref: '#/definitions/Missing' }));
  await assert.rejects(projectSchemas(root), /없는 스키마 참조/);
});
