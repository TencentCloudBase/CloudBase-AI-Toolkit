#!/usr/bin/env python3
"""Post-release smoke: verify the *published* npm tarball from a clean /tmp dir.

Usage:
  python3 post-release-smoke.py [--version X.Y.Z]

Why: CI runs unit tests and mocks against the source tree. This check runs the
artifact that users actually install, with no project markers (cloudbaserc.json,
.git) so credential/project slots cannot leak in. It never calls a cloud API:
in cloud mode applyMigration stops at ENV_REQUIRED before the handler body.

Requires: npm, curl, tar, mcporter and node on PATH (or MCPORTER_BIN / NODE_BIN), Node 22.
"""
import argparse
import json
import os
import shutil
import shutil
import subprocess
import sys
from pathlib import Path

MC = os.environ.get('MCPORTER_BIN') or shutil.which('mcporter') or 'mcporter'
NODE = os.environ.get('NODE_BIN') or shutil.which('node') or 'node'
REGISTRY = 'https://registry.npmjs.org'


def sh(args, cwd=None, timeout=180):
    r = subprocess.run(args, capture_output=True, text=True, cwd=cwd, timeout=timeout)
    return r.returncode, r.stdout, r.stderr


def tool_names(cfg, name, workdir):
    code, out, _ = sh([MC, '--config', cfg, 'list', name, '--json'], cwd=workdir)
    lines = out.splitlines()
    start = next((i for i, line in enumerate(lines) if line.startswith('{')), None)
    if start is None:
        return set()
    try:
        data = json.loads('\n'.join(lines[start:]))
    except json.JSONDecodeError:
        return set()
    names = set()

    def walk(x):
        if isinstance(x, dict):
            if isinstance(x.get('name'), str):
                names.add(x['name'])
            for v in x.values():
                walk(v)
        elif isinstance(x, list):
            for v in x:
                walk(v)
    walk(data)
    return names


def call(cfg, name, args, workdir):
    code, out, err = sh(
        [MC, '--config', cfg, 'call', f'{name}.managePgDatabase',
         '--args', json.dumps(args), '--output', 'json'],
        cwd=workdir, timeout=120,
    )
    try:
        return json.loads(out)
    except json.JSONDecodeError:
        return {'raw': (out + err)[:300]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--version', default=None, help='published npm version (default: dist-tags.latest)')
    version = ap.parse_args().version
    if not version:
        rc, out, _ = sh(['npm', 'view', '@cloudbase/cloudbase-mcp', 'dist-tags.latest', '--registry', REGISTRY])
        version = out.strip().splitlines()[-1]
    workdir = Path('/tmp') / f'post-release-smoke-{version}'
    if workdir.exists():
        shutil.rmtree(workdir)
    workdir.mkdir(parents=True)

    rc, out, err = sh(['npm', 'view', f'@cloudbase/cloudbase-mcp@{version}',
                       'dist.tarball', '--registry', REGISTRY])
    url = out.strip().splitlines()[-1]
    sh(['curl', '-sL', url, '-o', str(workdir / 'p.tgz')])
    sh(['tar', '-xzf', str(workdir / 'p.tgz'), '-C', str(workdir)])
    pkg = workdir / 'package'
    published = json.loads((pkg / 'package.json').read_text())['version']
    cli = pkg / 'dist/cli.cjs'

    checks = []
    checks.append(('published version', published == version, published))
    rc, _, _ = sh([NODE, '--check', str(cli)], cwd=str(workdir))
    checks.append(('cli syntax', rc == 0, f'node --check rc={rc}'))

    def config(name, cloud):
        env = {'CLOUDBASE_MCP_CLOUD_MODE': 'true'} if cloud else {}
        p = workdir / f'mcporter-{name}.json'
        p.write_text(json.dumps({'mcpServers': {name: {
            'command': NODE, 'args': [str(cli)], 'env': env,
        }}, 'imports': []}, indent=2))
        return str(p)

    local_cfg, cloud_cfg = config('cbLocal', False), config('cbCloud', True)
    local = tool_names(local_cfg, 'cbLocal', workdir)
    cloud = tool_names(cloud_cfg, 'cbCloud', workdir)
    checks.append(('local tool surface', all(t in local for t in
                  ('manageStorage', 'auth', 'managePgDatabase')), f'{len(local)} tools'))
    checks.append(('cloud tool surface', 'managePgDatabase' in cloud and
                  'manageStorage' not in cloud and 'auth' not in cloud, f'{len(cloud)} tools'))

    base = {'migrationName': 'smokeprobe', 'migrationVersion': '20261210193000',
            'sql': 'SELECT 1 AS ok'}
    apply_r = call(cloud_cfg, 'cbCloud', {'action': 'applyMigration', 'confirm': True, **base}, workdir)
    fetch_r = call(cloud_cfg, 'cbCloud', {'action': 'fetchMigration', **base}, workdir)
    repair_r = call(cloud_cfg, 'cbCloud', {'action': 'repairMigration', 'confirm': True, **base}, workdir)
    checks.append(('applyMigration not gated',
                   apply_r.get('errorCode') != 'CLOUD_MODE_UNSUPPORTED_ACTION',
                   str(apply_r.get('code') or apply_r.get('errorCode') or 'ok')))
    checks.append(('fetchMigration gated',
                   fetch_r.get('errorCode') == 'CLOUD_MODE_UNSUPPORTED_ACTION',
                   str(fetch_r.get('errorCode'))))
    checks.append(('repairMigration gated',
                   repair_r.get('errorCode') == 'CLOUD_MODE_UNSUPPORTED_ACTION',
                   str(repair_r.get('errorCode'))))

    for label, ok, detail in checks:
        print(f"{'PASS' if ok else 'FAIL'}  {label}: {detail}")
    print(f'workdir: {workdir}')
    return 0 if all(ok for _, ok, _ in checks) else 1


if __name__ == '__main__':
    sys.exit(main())
