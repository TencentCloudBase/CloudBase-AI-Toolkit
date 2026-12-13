#!/usr/bin/env python3
"""Agentic post-release regression driver (read-only surface).

Reusable: --workdir <clean /tmp dir with the published tarball unpacked> --env-id <test env>

Builds the read-only call list from scripts/tools.json, then drives the
*published* package through mcporter in a clean /tmp directory.
Each result is classified as OK / GUIDED_ERROR / BROKEN so the agent can
decide which group needs a second pass with better arguments.
"""
import argparse, json, os, shutil, subprocess, sys, time
from pathlib import Path

T = Path(os.environ.get('SMOKE_WORKDIR', '/tmp/post-release-smoke-latest'))
TOOLS_JSON = Path(os.environ.get('TOOLS_JSON', str(Path(__file__).resolve().parents[3] / 'scripts/tools.json')))
MC = os.environ.get('MCPORTER_BIN') or shutil.which('mcporter') or 'mcporter'
CFG = ''
ENV_ID = os.environ.get('CLOUDBASE_ENV_ID', '')

# Tools/actions that really write (excluded from this driver).
SKIP_TOOLS = {'writeNoSqlDatabaseStructure', 'writeNoSqlDatabaseContent',
              'modifyDataModel', 'downloadTemplate', 'deployBuild', 'deployPlan', 'deployApply'}
SKIP_ACTIONS = {
    'queryPgStorage': {'createBucket'},
    'managePgDatabase': {'execute', 'applyMigration', 'fetchMigration', 'repairMigration',
                         'enableRealtime', 'modifyRealtime'},
}
READ_ONLY_MANAGE = {
    'auth': {'status'},
    'manageDataModel': {'get', 'list', 'docs'},
    'managePgDatabase': {'dryRun', 'planMigration', 'listMigrations', 'migrationDetail',
                         'describeMigrationTask', 'describeRealtime'},
}
NO_ACTION_CALLS = [
    ('readNoSqlDatabaseContent', {'collectionName': '__e2e_probe__'}),
    ('callCloudApi', {'service': 'tcb', 'action': 'DescribeEnvInfo',
                      'params': {'EnvId': ENV_ID}}),
    ('prepareFeedback', {}),
]
DEFAULT_ARGS = {
    'sql': 'SELECT 1 AS ok',
    'migrationVersion': '20261210193000',
    'migrationName': 'e2eprobe',
    'taskId': 'task-e2e-probe',
    'limit': 5,
    'offset': 0,
    'envId': ENV_ID,
    'module': 'docs',
    'query': 'CreateFunction',
    'serviceName': 'e2e-probe',
    'functionName': 'e2eFn2383',
    'collectionName': '__e2e_probe__',
    'cloudPath': '/',
    'version': '1',
}


def build_list():
    data = json.loads(TOOLS_JSON.read_text())
    out = []
    for t in data['tools']:
        name = t['name']
        if name in SKIP_TOOLS:
            continue
        props = t.get('inputSchema', {}).get('properties', {})
        a = props.get('action')
        acts = a.get('enum', []) if isinstance(a, dict) else []
        if acts:
            if name.startswith('query') or name in {'readNoSqlDatabaseStructure', 'searchKnowledgeBase'}:
                acts = [x for x in acts if x not in SKIP_ACTIONS.get(name, set())]
            elif name in READ_ONLY_MANAGE:
                acts = [x for x in acts if x in READ_ONLY_MANAGE[name]]
            else:
                continue
            for act in acts:
                out.append((name, {'action': act, **DEFAULT_ARGS}))
    out.extend(NO_ACTION_CALLS)
    return out


def classify(raw):
    if not isinstance(raw, dict):
        return 'BROKEN', f'non-json: {str(raw)[:100]}'
    code = raw.get('errorCode') or raw.get('code') or ''
    msg = str(raw.get('message') or '')
    # mcporter surfaces MCP input validation errors as -32602 text
    if 'Input validation error' in str(raw.get('text', '')) or 'MCP error' in str(raw.get('text', '')):
        return 'GUIDED_ERROR', 'input validation'
    if code and ('REQUIRED' in code or 'NOT_FOUND' in code or 'UNSUPPORTED' in code
                 or 'INVALID' in code or 'UNAVAILABLE' in code or 'DENIED' in code
                 or 'MISSING' in code or 'DRIFT' in code):
        return 'GUIDED_ERROR', code
    if raw.get('success') is False and code:
        return 'GUIDED_ERROR', code
    if raw.get('success') is True or raw.get('ok') is True or raw.get('EnvList') is not None \
            or 'data' in raw or raw.get('RequestId'):
        return 'OK', code or 'ok'
    if msg and any(k in msg for k in ('必须', '请先', '不支持', '未找到', '不存在', 'required',
                                      'not found', 'invalid', '请使用')):
        return 'GUIDED_ERROR', msg[:80]
    if not raw:
        return 'BROKEN', 'empty response'
    return 'OK', code or 'structured'


def call(tool, args):
    try:
        r = subprocess.run(
            [MC, '--config', CFG, 'call', f'cb.{tool}', '--args', json.dumps(args), '--output', 'json'],
            capture_output=True, text=True, cwd=str(T), timeout=90,
        )
        out = r.stdout or r.stderr
        try:
            return json.loads(out)
        except json.JSONDecodeError:
            return {'text': out[:300]}
    except subprocess.TimeoutExpired:
        return {'text': 'TIMEOUT'}


def main():
    global T, TOOLS_JSON, CFG, ENV_ID
    ap = argparse.ArgumentParser()
    ap.add_argument('--tools', default=None, help='comma-separated tool names to run')
    ap.add_argument('--workdir', default=str(T))
    ap.add_argument('--env-id', default=ENV_ID)
    ap.add_argument('--tools-json', default=str(TOOLS_JSON))
    ap.add_argument('--out', default=str(T / 'e2e-report.json'))
    ap.add_argument('--start', type=int, default=0)
    ap.add_argument('--limit', type=int, default=999)
    opt = ap.parse_args()
    T = Path(opt.workdir)
    TOOLS_JSON = Path(opt.tools_json)
    ENV_ID = opt.env_id
    CFG = str(T / 'mcporter-e2e.json')
    items = build_list()
    if opt.tools:
        wanted = set(opt.tools.split(','))
        items = [x for x in items if x[0] in wanted]
    items = items[opt.start:opt.start + opt.limit]
    print(f'read-only calls: {len(items)}')
    report = []
    for i, (tool, args) in enumerate(items, opt.start + 1):
        t0 = time.time()
        raw = call(tool, args)
        status, detail = classify(raw)
        ms = int((time.time() - t0) * 1000)
        report.append({'tool': tool, 'action': args.get('action'), 'status': status,
                       'detail': detail, 'ms': ms})
        print(f'{i:3d} {status:12s} {tool}.{args.get("action", "-")}: {detail[:70]} ({ms}ms)', flush=True)
    Path(opt.out).write_text(json.dumps(report, indent=2))
    from collections import Counter
    c = Counter(x['status'] for x in report)
    print('SUMMARY', dict(c), 'total', len(report))
    return 0


if __name__ == '__main__':
    sys.exit(main())
