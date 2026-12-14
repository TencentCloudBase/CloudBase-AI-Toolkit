#!/usr/bin/env python3
"""API Key credential chain regression on a published package.

The key stays in process memory and is only passed to the MCP child process
through an inherited environment variable; it is never written to a file.
A stale project credential slot can shadow the injected CLOUDBASE_API_KEY
(requireProjectRoot() resolves to the main workspace, not the /tmp cwd), so the
slot is backed up, hidden for the run, and restored byte-for-byte in finally.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

T = Path(os.environ.get('SMOKE_WORKDIR', '/tmp/post-release-smoke-latest'))
MC = os.environ.get('MCPORTER_BIN') or shutil.which('mcporter') or 'mcporter'
NODE = os.environ.get('NODE_BIN') or shutil.which('node') or 'node'
CLI = str(T / 'package/dist/cli.cjs')
ACC = str(T / 'mcporter-e2e.json')
ENV_ID = os.environ.get('CLOUDBASE_ENV_ID', '')
CWD = '/tmp/apikey-e2e'
SLOT = Path(os.environ['CLOUDBASE_PROJECT_CREDENTIAL_SLOT']) if os.environ.get('CLOUDBASE_PROJECT_CREDENTIAL_SLOT') else None
API_KEY = None


def call(cfg, tool, args, timeout=120, with_key=True):
    child_env = dict(os.environ)
    if with_key and API_KEY:
        child_env['CLOUDBASE_API_KEY'] = API_KEY
    r = subprocess.run(
        [MC, '--config', cfg, 'call', f'cb.{tool}', '--args', json.dumps(args), '--output', 'json'],
        capture_output=True, text=True, cwd=CWD, timeout=timeout, env=child_env,
    )
    out = r.stdout or r.stderr
    try:
        return json.loads(out)
    except json.JSONDecodeError:
        return {'raw': out[:250]}


def capi(action, params):
    return call(ACC, 'callCloudApi',
                {'service': 'tcb', 'version': '2018-06-08', 'action': action, 'params': params},
                with_key=False)


ap = argparse.ArgumentParser()
ap.add_argument('--slot', default=str(SLOT) if SLOT else '',
                help='stale project credential slot auth.json to hide/restore (or CLOUDBASE_PROJECT_CREDENTIAL_SLOT)')
ap.add_argument('--workdir', default=str(T))
ap.add_argument('--env-id', default=ENV_ID)
opt = ap.parse_args()
SLOT = Path(opt.slot) if opt.slot else None
T = Path(opt.workdir)
ENV_ID = opt.env_id
CLI = str(T / 'package/dist/cli.cjs')
ACC = str(T / 'mcporter-e2e.json')
if not Path(ACC).exists():
    Path(ACC).write_text(json.dumps({'mcpServers': {
        'cb': {'command': NODE, 'args': [CLI], 'env': {}}}, 'imports': []}))
    print('created account-level mcporter config')

hidden = SLOT.with_name('auth.json.e2e-hidden') if SLOT else None
bak = T / 'apikey-chain-slot-backup.json'


def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


slot_hash = sha(SLOT) if SLOT and SLOT.exists() else None
if SLOT and SLOT.exists():
    shutil.copy2(SLOT, bak)
    SLOT.rename(hidden)
    print('hidden stale slot:', SLOT.parent.name)

keyid = None
cfg = T / 'mcporter-apikey.json'
cloudcfg = T / 'mcporter-apikey-cloud.json'
try:
    res = capi('CreateApiKey', {'EnvId': ENV_ID, 'KeyType': 'api_key',
                                'KeyName': 'e2e-chain', 'ExpireIn': 7200})
    if 'ApiKey' not in res:
        print('create failed:', {k: v for k, v in res.items() if k != 'ApiKey'})
        sys.exit(1)
    API_KEY = res['ApiKey']
    keyid = res.get('KeyId')
    print('created short-lived api key:', 'KeyId=', keyid, 'expire=', res.get('ExpireAt'),
          'len=', len(API_KEY))

    cfg.write_text(json.dumps({'mcpServers': {'cb': {
        'command': NODE, 'args': [CLI], 'env': {'CLOUDBASE_ENV_ID': ENV_ID}}}, 'imports': []}))
    cloudcfg.write_text(json.dumps({'mcpServers': {'cb': {
        'command': NODE, 'args': [CLI],
        'env': {'CLOUDBASE_ENV_ID': ENV_ID, 'CLOUDBASE_MCP_CLOUD_MODE': 'true'}}}, 'imports': []}))

    checks = []
    r = call(str(cfg), 'auth', {'action': 'status'})
    checks.append(('auth scope single_env', r.get('credential_scope') == 'single_env',
                   str(r.get('credential_scope'))))
    r = call(str(cfg), 'queryEnv', {'action': 'info'})
    checks.append(('bound env readable', isinstance(r.get('EnvInfo'), dict),
                   'EnvInfo' if isinstance(r.get('EnvInfo'), dict)
                   else str(r.get('code') or r.get('errorCode') or '')[:60]))
    r = call(str(cfg), 'managePgDatabase', {'action': 'execute', 'sql': 'SELECT 1 AS ok'})
    checks.append(('execute on api key', r.get('success') is True,
                   str(r.get('errorCode') or r.get('message') or 'ok')[:70]))
    r = call(str(cfg), 'callCloudApi', {'service': 'tcb', 'version': '2018-06-08',
                                        'action': 'ExecutePGSql',
                                        'params': {'EnvId': ENV_ID, 'Sql': 'SELECT 1 AS ok'}})
    checks.append(('tcb ExecutePGSql', isinstance(r.get('Rows'), list),
                   'Rows' if isinstance(r.get('Rows'), list) else str(r.get('code') or '')[:60]))
    r = call(str(cloudcfg), 'managePgDatabase', {'action': 'applyMigration',
                                                 'migrationName': 'chainprobe',
                                                 'migrationVersion': '20261210195500',
                                                 'sql': 'SELECT 1 AS ok', 'confirm': True})
    checks.append(('cloud applyMigration ungated',
                   r.get('errorCode') != 'CLOUD_MODE_UNSUPPORTED_ACTION',
                   str(r.get('code') or r.get('errorCode') or 'ok')))
    for action in ('fetchMigration', 'repairMigration'):
        rr = call(str(cloudcfg), 'managePgDatabase', {'action': action})
        checks.append((f'cloud {action} gated',
                       rr.get('errorCode') == 'CLOUD_MODE_UNSUPPORTED_ACTION',
                       str(rr.get('errorCode'))))
    for label, ok, detail in checks:
        print(f"{'PASS' if ok else 'FAIL'}  {label}: {detail}")
    print('SUMMARY', sum(1 for _, ok, _ in checks if ok), '/', len(checks))
finally:
    API_KEY = None
    if keyid:
        d = capi('DeleteApiKey', {'EnvId': ENV_ID, 'KeyId': keyid})
        print('revoked:', bool(d.get('RequestId')))
    for p in (cfg, cloudcfg):
        if p.exists():
            p.unlink()
    print('temp configs removed')
    if SLOT and hidden.exists():
        hidden.rename(SLOT)
        print('slot restored:', sha(SLOT) == slot_hash)
        if bak.exists():
            bak.unlink()
