import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

// 셸·npm·설치 스크립트까지 한 번에 끝낸다. 직접 자식만 끝내면 손자 프로세스가 남는다.
function killTree(child) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 이미 끝난 그룹 */ }
  }
}

/** 잠금 파일이 다른 병합 검증 트리는 공유 node_modules 없이 시작할 수 있다. */
export async function ensureDependencies(root, deadline) {
  const modules = join(root, 'node_modules');
  if (existsSync(join(modules, '.package-lock.json'))) return;
  // 설치가 불완전한 공유 연결의 원본을 npm ci가 바꾸지 않게 연결만 해제한다.
  if (existsSync(modules) && lstatSync(modules).isSymbolicLink()) unlinkSync(modules);
  console.log('검증 의존성 준비: npm ci --no-audit --no-fund');
  const child = spawn('npm ci --no-audit --no-fund', {
    cwd: root, shell: true, stdio: 'inherit', windowsHide: true, detached: process.platform !== 'win32',
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; killTree(child); }, Math.max(1, deadline - Date.now()));
  // 시간 초과여도 트리가 실제로 끝난 exit를 받은 뒤에 실패를 돌려준다.
  const status = await new Promise(resolve => {
    child.once('error', error => resolve(error.code));
    child.once('exit', code => resolve(code));
  }).finally(() => clearTimeout(timer));
  if (timedOut) {
    // POSIX can deliver the shell exit before the rest of its process group is reaped.
    if (process.platform !== 'win32' && child.pid) {
      const until = Date.now() + 1500;
      while (Date.now() < until) {
        try { process.kill(-child.pid, 0); } catch { break; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    throw new Error('검증 의존성 설치 실패: 시간 초과');
  }
  if (status !== 0) throw new Error(`검증 의존성 설치 실패: ${status}`);
}
