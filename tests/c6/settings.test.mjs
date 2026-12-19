import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import electronPath from 'electron';
import { _electron as electron } from 'playwright';
import { buildElectronEntry } from '../w2/electron-build.mjs';

test('설정에서 두 등록 명령을 복사하고 1280·375 화면을 확인한다', { timeout: 45_000 }, async (t) => {
  await promisify(execFile)(process.execPath, ['apps/wikirim/build.mjs'], { windowsHide: true });
  await mkdir('out', { recursive: true }); const output = await mkdtemp(resolve('out/mcp-settings-'));
  await buildElectronEntry(output, new URL('../w2/mcp-settings-entry.mjs', import.meta.url));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  const application = await electron.launch({ executablePath: electronPath, args: [join(output, 'main.mjs')], env, timeout: 15_000 });
  t.after(async () => { await application.close(); await rm(output, { recursive: true, force: true }); });
  const page = await application.firstWindow({ timeout: 10_000 }); page.setDefaultTimeout(8_000);
  t.diagnostic('설정 창 로드');
  await page.getByRole('button', { name: '설정', exact: true }).click();
  const section = page.getByRole('region', { name: '외부 AI 연결', exact: true });
  await section.getByRole('heading', { name: '외부 AI 연결', exact: true }).waitFor();
  assert.match(await section.innerText(), /외부 앱의 모델로 전달/);
  for (const [client, label] of [['codex', 'Codex'], ['claude', 'Claude Code']]) {
    const before = await application.evaluate(() => globalThis.mcpSettings.copied.length);
    await section.getByRole('button', { name: `${label} 명령 복사`, exact: true }).click();
    // 클릭은 IPC 응답을 기다리지 않으므로 앱이 복사를 요청할 때까지 기다린다.
    let copied = [];
    for (const deadline = Date.now() + 5_000; Date.now() < deadline && copied.length === 0;) {
      copied = await application.evaluate((_electron, count) => globalThis.mcpSettings.copied.slice(count), before);
      if (copied.length === 0) await new Promise((done) => setTimeout(done, 50));
    }
    assert.equal(copied.length, 1);
    const [text] = copied;
    assert.equal(text, await section.getByLabel(`${client} 등록 명령`, { exact: true }).inputValue());
    assert.match(text, /ELECTRON_RUN_AS_NODE=1/); assert.match(text, /--mcp/);
  }
  const evidence = resolve(process.env.COMPANION_EVIDENCE_DIR ?? 'out/mcp-evidence'); await mkdir(evidence, { recursive: true });
  for (const [width, height] of [[1280, 800], [375, 812]]) {
    await application.evaluate((_electron, size) => globalThis.mcpSettings.window.setContentSize(...size), [width, height]);
    await page.setViewportSize({ width, height }); await section.scrollIntoViewIfNeeded();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: join(evidence, `mcp-settings-${width}.png`), fullPage: true });
  }
});
