import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, test } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-doc-en-parity.mjs');

function run(args = []) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

// 存量差异会被逐步修掉，所以从当前输出里挑一个真实存在的差异文件，
// 不把测试绑死在某个具体页面上。
const baseline = run();
const mismatch = [...baseline.output.matchAll(/(?:标题数|代码块数)不一致 (\S+?)：/g)].map((m) => m[1])[0];

describe('check-doc-en-parity ratchet', () => {
  test('默认只报存量差异，不阻塞', () => {
    expect(baseline.status).toBe(0);
    expect(baseline.output).toContain('对位检查通过');
  });

  test('改动页面存在结构差异时硬失败', () => {
    if (!mismatch) return;
    const r = run(['--changed', `doc/${mismatch}`]);
    expect(r.status).toBe(1);
    expect(r.output).toContain('[棘轮]');
    expect(r.output).toContain(mismatch);
  });

  test('doc/en 前缀归一化生效，无差异页面放行', () => {
    const r = run(['--changed', 'doc/en/plugins/cloudrun.mdx']);
    expect(r.status).toBe(0);
    expect(r.output).toContain('棘轮范围：1');
  });

  test('--changed-list 从文件读路径', () => {
    if (!mismatch) return;
    const list = path.join(os.tmpdir(), `changed-docs-${process.pid}.txt`);
    fs.writeFileSync(list, `doc/${mismatch}\n`);
    try {
      const r = run(['--changed-list', list]);
      expect(r.status).toBe(1);
      expect(r.output).toContain('[棘轮]');
    } finally {
      fs.rmSync(list, { force: true });
    }
  });
});
