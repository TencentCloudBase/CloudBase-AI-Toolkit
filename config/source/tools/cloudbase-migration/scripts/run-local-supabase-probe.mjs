#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_ROOT = join(TOOL_ROOT, 'e2e', 'local-supabase');
const SUPABASE_CLI = process.env.SUPABASE_CLI ?? 'supabase';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? TOOL_ROOT,
    env: options.env ?? process.env,
    encoding: 'utf8',
    stdio: options.capture ? 'pipe' : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed with exit code ${result.status}\n${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    );
  }
  return result.stdout ?? '';
}

function readLocalSupabaseEnvironment() {
  const output = run(
    SUPABASE_CLI,
    [
      'status',
      '-o',
      'env',
      '--override-name',
      'api.url=SUPABASE_URL',
      '--override-name',
      'db.url=SUPABASE_DB_URL',
      '--override-name',
      'auth.secret_key=SUPABASE_SERVICE_ROLE_KEY',
    ],
    { cwd: FIXTURE_ROOT, capture: true },
  );
  const values = {};
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^([A-Z][A-Z0-9_]*)=(.*)$/);
    if (!match) continue;
    const raw = match[2].trim();
    values[match[1]] = raw.startsWith('"') ? JSON.parse(raw) : raw;
  }
  for (const name of ['SUPABASE_URL', 'SUPABASE_DB_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
    assert.ok(values[name], `supabase status did not return ${name}`);
  }
  return values;
}

async function request(url, serviceRoleKey, path, init = {}, expectedStatuses = [200]) {
  const response = await fetch(`${url}${path}`, {
    ...init,
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      ...(init.headers ?? {}),
    },
  });
  if (!expectedStatuses.includes(response.status)) {
    throw new Error(`${init.method ?? 'GET'} ${path} returned HTTP ${response.status}: ${await response.text()}`);
  }
  return response;
}

async function seedAuthUsers(url, serviceRoleKey) {
  const response = await request(url, serviceRoleKey, '/auth/v1/admin/users?per_page=100');
  const current = await response.json();
  const users = [
    { email: 'probe-one@example.com' },
    { email: 'probe-two@example.com' },
  ];
  for (const user of users) {
    if (current.users.some((existing) => existing.email === user.email)) continue;
    await request(
      url,
      serviceRoleKey,
      '/auth/v1/admin/users',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...user,
          password: 'Local-probe-password-1!',
          email_confirm: true,
        }),
      },
      [200, 201],
    );
  }
  const verified = await request(url, serviceRoleKey, '/auth/v1/admin/users?per_page=100');
  const verifiedUsers = (await verified.json()).users;
  for (const user of users) {
    assert.ok(
      verifiedUsers.some((existing) => existing.email === user.email),
      `missing fixture auth user ${user.email}`,
    );
  }
}

function encodeObjectPath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

async function seedStorageObjects(url, serviceRoleKey) {
  const bucket = 'migration-probe';
  const bucketResponse = await request(
    url,
    serviceRoleKey,
    '/storage/v1/bucket',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: bucket, name: bucket, public: false }),
    },
    [200, 201, 409],
  );
  if (bucketResponse.status === 409) {
    await request(url, serviceRoleKey, `/storage/v1/bucket/${bucket}`);
  }

  const objects = new Map([
    ['nested/path/readme.txt', Buffer.from('CloudBase migration probe\n')],
    ['nested/path/empty.bin', Buffer.alloc(0)],
    ['nested/second-level/hello.txt', Buffer.from('hello from local Supabase\n')],
  ]);
  for (const [path, content] of objects) {
    await request(
      url,
      serviceRoleKey,
      `/storage/v1/object/${bucket}/${encodeObjectPath(path)}`,
      {
        method: 'POST',
        headers: {
          'content-type': path.endsWith('.txt') ? 'text/plain; charset=utf-8' : 'application/octet-stream',
          'x-upsert': 'true',
        },
        body: content,
      },
      [200, 201],
    );
  }
  for (const [path, content] of objects) {
    const response = await request(
      url,
      serviceRoleKey,
      `/storage/v1/object/${bucket}/${encodeObjectPath(path)}`,
    );
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), content, `storage fixture mismatch for ${path}`);
  }
}

function assertInventory(inventory) {
  assert.deepEqual(
    {
      authMethod: inventory.preflight.authMethod,
      sourceApi: inventory.preflight.sourceApi,
      capabilities: inventory.preflight.capabilities,
    },
    {
      authMethod: 'none',
      sourceApi: { checked: true, ok: true },
      capabilities: inventory.preflight.capabilities,
    },
  );
  assert.equal(typeof inventory.preflight.targetProbe, 'object');
  assert.ok(inventory.preflight.targetProbe, 'inventory preflight must include targetProbe');
  assert.equal(
    ['verified', 'unverifiable', 'skipped'].includes(inventory.preflight.targetProbe.status),
    true,
    `unexpected targetProbe.status: ${inventory.preflight.targetProbe.status}`,
  );
  assert.ok(
    inventory.inventory.tables.some(
      (table) => table.schema === 'public' && table.name === 'migration_probe_items',
    ),
    'inventory did not include the probe table',
  );
  const objectKinds = [...new Set(inventory.inventory.objects.map((object) => object.kind))];
  for (const kind of ['sequence', 'rls', 'policy']) {
    assert.ok(
      inventory.inventory.objects.some((object) => object.kind === kind),
      `inventory did not include a ${kind} object (found kinds: ${objectKinds.join(', ') || 'none'})`,
    );
  }
}

function assertPlan(plan) {
  assert.equal(plan.preflight.sourceApi.checked, true);
  assert.equal(plan.preflight.sourceApi.ok, true);
  assert.equal(plan.tables, 1);
  assert.ok(plan.sequences >= 1, 'plan did not include the fixture sequence');
  assert.ok(plan.objectsByKind.policy >= 1, 'plan did not include the fixture RLS policy');
  assert.ok(plan.objectsByKind.rls >= 1, 'plan did not include the fixture RLS state');
}

async function main() {
  const local = readLocalSupabaseEnvironment();
  await seedAuthUsers(local.SUPABASE_URL, local.SUPABASE_SERVICE_ROLE_KEY);
  await seedStorageObjects(local.SUPABASE_URL, local.SUPABASE_SERVICE_ROLE_KEY);

  const workDir = mkdtempSync(join(tmpdir(), 'cloudbase-migration-source-probe-'));
  try {
    const inventoryPath = join(workDir, 'inventory.json');
    const planPath = join(workDir, 'plan.json');
    const env = { ...process.env, ...local, CLOUDBASE_CLI_LOGGED_IN: '0' };
    const configPath = join(FIXTURE_ROOT, 'probe.yaml');

    run(process.execPath, ['src/cli.ts', 'inventory', '--config', configPath, '--out', inventoryPath], { env });
    run(process.execPath, ['src/cli.ts', 'plan', '--config', configPath, '--out', planPath], { env });

    assertInventory(JSON.parse(readFileSync(inventoryPath, 'utf8')));
    assertPlan(JSON.parse(readFileSync(planPath, 'utf8')));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  console.log('Local Supabase source probe passed: preflight, inventory, plan, auth, and storage fixtures verified.');
}

await main();
