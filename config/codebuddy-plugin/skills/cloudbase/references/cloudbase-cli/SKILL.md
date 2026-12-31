---
name: cloudbase-cli
description: CloudBase CLI (tcb, 云开发CLI, Tencent CloudBase命令行) resource management skill. Use when deploying cloud functions (tcb function / fn), CloudRun, storage, NoSQL/MySQL, static hosting, permissions, CORS/domains via tcb; for CI/CD and batch ops; when the user prefers CLI; or as the first-session fallback when CloudBase MCP tools are not loaded yet (after install/config, before IDE restart). Also covers tcb login and site switching (国内站/国际站 via --intl or config isIntl), environment lifecycle (env create/modify/renew/delete/apikey/access/login/domain), tcb config and cloudbaserc.json sync (fn/integration/auth), auth_v4 identity providers/users/email templates (tcb auth), log search (logs search, CLS), metric monitoring (monitor), data model and PostgreSQL management (db model, tcb postgres migration/query/backup/instance/realtime/task/pgdoc), sandbox/agent/integration management — do not default to tcb deploy.
version: 2.40.0
license: MIT
alwaysApply: false
---

# CloudBase CLI

Manage CloudBase resources via `tcb` CLI — deterministic, scriptable, auditable.
Primary interface for CI/CD and batch ops; **also the first-session fallback** when MCP tools are not yet available in the conversation.

## Sibling skills (local only)

Sibling CloudBase skills ship beside this skill. Use local relative paths such as `../auth-tool-cloudbase/SKILL.md`.

If a referenced sibling skill file is missing from this environment, ask the user to install the full CloudBase plugin (or the missing skill). Do **not** HTTP-fetch remote skill or protocol markdown into the agent context.

**Cross-cutting protocols** (required before code changes or deployments):
- Change Safety Protocol: `../cloudbase-platform/references/protocols/change-safety-protocol.md`
- Deployment Gate: `../cloudbase-platform/references/protocols/deployment-gate.md`
- MCP vs CLI fallback: `../cloudbase/references/tooling-fallback.md` (packaged beside this skill as the `cloudbase` entry guideline)

**Route, do not improvise** — when a task belongs to another skill, hand over instead of guessing flags here:
- PostgreSQL schema / RLS / `pgstore` → `../postgresql-development-cloudbase/SKILL.md`
- Data-model design (ER / Mermaid) → `../postgresql-development-cloudbase/SKILL.md`
- In-app SDK code (web / miniprogram / node) → the matching SDK skill

## Core Principles

1. **`--help` first — but its failure does NOT mean the command is missing.**
   Check the full command path, e.g. `tcb env create --help` or `tcb help env create` on CLI 3.11.0. If the installed version rejects a help form, try `-h` or `tcb docs search "<keyword>"` before treating the command as missing.
   `tcb --help` lists only the registry's **primary** commands (generated from
   `command-visibility.ts` since 3.9.5), so absence from it says nothing about lifecycle:
   `init --without-template`, `new`, `open`, `rollback`, `self-update`, `monitor`, `integration`,
   `ai`, `lowcode` and `sandbox` are registered yet unlisted (still available via `tcb help --all`).
   `tcb gateway`, `tcb postgres` (`pg`), `tcb function` (`fn`), `tcb auth`, `tcb validate`,
   `tcb docs` and `tcb sync-model-dts` are primary commands and appear in help; the old gateway
   families (`routes`, `domains`, `cors`, `service`, `policy`) plus `permission`, `user`, `run`,
   `framework` and `pull` are `legacy` (deprecated, removed in 4.0.0 / 5.0.0) and are not listed.
   **Absence from help ≠ deprecated**, and **"no marker" ≠ endorsed** — check the authoritative
   lifecycle table in `references/core.md` before recommending a command.

2. **Confirm the site (国内站 / 国际站) as well as the envId.**
   A credential from one site does not work on the other, and the failure looks like an auth error.
   `tcb login --intl true` selects the international site for this login **and persists it for later commands**; `--intl false` selects the domestic site. Check `tcb config get isIntl` first and restore the previous setting after a temporary switch.

3. **Deployment Gate.**
   Before any deployment, publish, custom domain, or CloudRun operation, you must first complete the checks in `cloudbase-platform/references/protocols/deployment-gate.md`.

4. **Verify your work.**
   After deploying or modifying any resource, run the corresponding list/detail
   command to confirm the change took effect.

5. **Preview the exact operation before a destructive write.**
   Use `--dry-run` only where the subcommand implements it. In CLI 3.11.0, `config update fn` and `config update integration` accept the flag but can still write. Use the read-only alternatives in `references/config.md`. If no preview exists, inspect the target, explain what will change and wait for explicit confirmation.

6. **Pin the target environment.**
   Pass the confirmed `-e <envId>` to environment-scoped writes and their verification commands. `tcb env use` sets a fallback; project config and a credential-bound environment take precedence. In CLI 3.11.0, do not use `function copy --target` for cross-environment copies: it can use the source environment instead (see `references/functions.md`).

7. **Recover from errors, don't loop.**
   If a command fails after 2-3 attempts, check the exit code (`$?`), read the
   error message, consult `tcb docs search`, and try a different approach.

8. **First-session fallback, not MCP replacement.**
   If CloudBase MCP tools are missing in this session, use this skill to unblock
   login/manage. Still configure MCP (plugin / mcp.json) so the **next** session
   can prefer MCP. When MCP tools are already available, prefer MCP unless the
   user asked for CLI/CI. Use the domain command for a single resource; reserve top-level `tcb deploy` for an explicitly requested declarative deployment.

9. **No npm/npx.**
   If Node/npm/npx are missing, tell the user to install Node.js LTS (or use the
   IDE marketplace MCP path) before retrying CLI/plugin install. See guideline
   `tooling-fallback.md`.

## When to use this skill

Use when the user wants to manage CloudBase resources via command line, **or** when MCP is not usable yet:
- **First session / post-install:** MCP not in the tool list, or just configured and needs restart → `tcb login` + the matching domain command now; leave MCP ready for next session
- Deploy/debug cloud functions, static hosting, CloudRun services (via domain refs — not `tcb deploy`)
- Manage storage, hosting, databases (NoSQL / MySQL / PostgreSQL), data models and PostgreSQL instance operations
- Manage environments (create / package / renew / destroy, API Keys, access control, login policy, safe domains, usage)
- Configure resource authorization (`tcb gateway policy`), roles, users; HTTP gateway domains, routing, cache, CORS and security protection (`tcb gateway …`)
- Manage identity providers, auth users and email templates on auth_v4 environments (`tcb auth`), or sync auth config (`tcb config * auth`)
- Search logs and read monitoring metrics
- Manage sandbox, agent and integration instances
- CI/CD scripting, batch operations, terminal-based resource management
- User explicitly prefers CLI over MCP

## Do NOT use for

- SDK-based in-app integration (web/miniprogram/node) → use `cloud-functions`,
  `cloudbase-document-database-web-sdk`, `auth-web-cloudbase`, etc.
- PostgreSQL schema design, RLS and migration workflow → `postgresql-development-cloudbase`
- When CloudBase MCP tools are already available in this session and the user did not ask for CLI → prefer MCP
- Console UI operations

## How to use this skill (for a coding agent)

1. **Always load `references/core.md` first** — it covers authentication, site selection,
   environment switching, `tcb docs` queries, and error diagnosis.
2. **Route to the correct reference** using the Routing table below.
3. **Load only the reference files** that match the user's task. Do not preload all of them.
4. **Stop loading more context** once you have the workflow and command syntax for the current task.
5. **If the task shifts to SDK/in-app code or PostgreSQL design**, switch to the appropriate
   sibling skill instead.

## Routing

| User Task | Read |
|-----------|------|
| Login, site (国际站/国内站), env switching, `tcb docs`, error diagnosis | `references/core.md` |
| Create / modify / renew / destroy an environment, API Keys, access control, login policy, safe domains, usage | `references/env.md` |
| `tcb config` (CLI settings, `cloudbaserc.json` sync: fn / integration / auth), `tcb init --without-template` / `new` / `open` / `validate` / `self-update` / `rollback` | `references/config.md` |
| Configure an AI tool + MCP + Skills (`tcb ai`) | `references/config.md` |
| Deploy/debug cloud functions, versions, traffic, provisioned concurrency, layers, triggers (`tcb function`, `fn` alias) | `references/functions.md` |
| Deploy static site / SPA (preferred CLI web path) | `references/hosting.md` |
| Deploy CloudRun service, traffic/canary, versions, build & runtime logs | `references/cloudrun.md` |
| Deploy one frontend (`tcb app deploy`), or explicitly build / deploy resources declared in `cloudbaserc` (`tcb app build` / `tcb deploy`) | `references/app.md` |
| Upload/download files, ACL rules, COS vs PG object storage | `references/storage.md` |
| NoSQL (MongoDB) database operations, collection dump | `references/nosql.md` |
| MySQL instance, SQL execution, backups, slow queries | `references/mysql.md` |
| Data model definitions, `sync-model-dts`, PostgreSQL management (`tcb postgres`: migration, query, realtime, backup, instance, task, pgdoc) | `references/schema.md` |
| Search logs (CLS: functions / CloudRun / database / auth / LLM / gateway; `--module`) | `references/logs.md` |
| Metric monitoring (functions, CloudRun, DB incl. PostgreSQL, hosting, auth, gateway…) | `references/monitor.md` |
| Resource authorization (`tcb gateway policy`), roles, users | `references/permission.md` |
| auth_v4 identity providers / users / email templates (`tcb auth`), auth config sync (`tcb config init/pull/diff/update auth`) | `references/auth.md` |
| Legacy auth_v2/v3 user management (`tcb user`) and login policy (`tcb env login`) — deprecated, auth_v4 uses `tcb auth` / `tcb config * auth` | `references/auth.md` / `references/permission.md` |
| HTTP gateway: CORS / safe domains, custom domains, routing rules, cache rules & purge, security protection (`tcb gateway …`) | `references/access.md` |
| Legacy `tcb service` / `tcb routes` / `tcb domains` / `tcb cors` / `tcb policy` — deprecated since 3.10.x → use `tcb gateway *` | `references/access.md` / `references/permission.md` |
| WeDa / 微搭 low-code apps and components (`tcb lowcode`) | `references/lowcode.md` |
| Sandbox tools / instances / API keys | `references/sandbox.md` |
| Agent create / update / delete | `references/agent.md` |
| Integration instances (types, create, bind, delete) | `references/integration.md` |
| PostgreSQL schema / RLS / migration workflow (not just the CLI flags) | `../postgresql-development-cloudbase/SKILL.md` |

## Quick workflow

1. Check the site, log in, and confirm the target envId with the user.
2. Check the command in its domain reference and read its help. For example, preview a function deletion with `tcb function delete my-function -e <envId> --dry-run`.
3. Show the affected resources and wait for confirmation before a destructive write. Keep the target and scope unchanged between preview and execution.
4. Verify using `list` / `detail` with the same `-e <envId>` and report the result.

## Minimum self-check

- [ ] Loaded `references/core.md` before any domain module?
- [ ] Confirmed the site (`isIntl`) and the target envId with the user?
- [ ] Checked that `--help` failure was not misread as "command missing"?
- [ ] Confirmed the destructive operation's target and scope using a supported preview or read-only inspection, and obtained approval?
- [ ] For PG environments: switched to the PostgreSQL skill instead of reusing NoSQL/MySQL paths?
- [ ] Checked environment mode (traditional vs PostgreSQL) and auth version (auth_v4 vs auth_v2/v3) before picking a guarded command?
- [ ] Verified the result after each operation?
- [ ] Stayed within CLI scope — did not drift into SDK code?

## Reference index

All packaged reference files (required for skill lint reachability):

- [access.md](references/access.md)
- [agent.md](references/agent.md)
- [app.md](references/app.md)
- [auth.md](references/auth.md)
- [cloudrun.md](references/cloudrun.md)
- [config.md](references/config.md)
- [core.md](references/core.md)
- [env.md](references/env.md)
- [functions.md](references/functions.md)
- [hosting.md](references/hosting.md)
- [integration.md](references/integration.md)
- [logs.md](references/logs.md)
- [lowcode.md](references/lowcode.md)
- [monitor.md](references/monitor.md)
- [mysql.md](references/mysql.md)
- [nosql.md](references/nosql.md)
- [permission.md](references/permission.md)
- [sandbox.md](references/sandbox.md)
- [schema.md](references/schema.md)
- [storage.md](references/storage.md)
