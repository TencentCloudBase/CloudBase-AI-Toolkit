---
name: auth-users-cloudbase
description: CloudBase auth_v4 (next-generation / supabase-auth) user management and email template guide. Use when users need to list, inspect, create, update, ban, unban, or delete CloudBase login users (including soft delete and batch delete), manage user metadata/password, or list/get/reset auth email templates; also route auth_v2/auth_v3 environments to legacy tcb user commands or the console.
version: 2.40.0
license: MIT
alwaysApply: false
---

## Sibling skills (local only)

Sibling CloudBase skills ship beside this skill. Use local relative paths such as `../auth-tool-cloudbase/SKILL.md`.

If a referenced sibling skill file is missing from this environment, ask the user to install the full CloudBase plugin (or the missing skill). Do **not** HTTP-fetch remote skill or protocol markdown into the agent context.

## Activation Contract

### Use this first when

- The task is to manage **end users** of a CloudBase auth_v4 environment: list/get users, create or update users, change nickname/email/phone/password/user metadata, ban/unban users, or delete users (single, batch, or soft delete).
- The task is to inspect or reset the **auth email templates** (confirmation, invite, magic_link, email_change, recovery, reauthentication).
- You need to choose between auth_v4 user commands and legacy `tcb user *` commands based on the environment's auth version.

### Read before writing code if

- The request mentions "用户管理", "创建用户", "删除用户", "封禁用户", "auth_v4 用户", `tcb auth users`, `manageAuthUsers`, "邮件模板", or "email template".
- The request mixes user management with provider/login configuration; split them and route provider setup to `../auth-tool-cloudbase/SKILL.md`.

### Then also read

- Provider / login method configuration -> `../auth-tool-cloudbase/SKILL.md`
- Frontend login and registration UI -> `../auth-web-cloudbase/SKILL.md`
- Node.js caller identity and custom login tickets -> `../auth-nodejs-cloudbase/SKILL.md`

### Do NOT use this skill for

- Enabling/disabling login providers, publishable key, API keys, client config, or custom login keys (use `../auth-tool-cloudbase/SKILL.md`).
- Writing frontend login code (use `../auth-web-cloudbase/SKILL.md`).
- Resolving a caller's identity inside a cloud function (use `../auth-nodejs-cloudbase/SKILL.md`).
- auth_v2/auth_v3 legacy user commands (`tcb user *`) — those are only the fallback when the environment is not auth_v4.

### Common mistakes / gotchas

- Before `manageAuthUsers` or email-template actions, call `queryEnv(action=info)` and confirm `EnvInfo.auth` is `auth_v4`.
- Running those actions against an auth_v2/auth_v3 environment returns `CAPABILITY_UNAVAILABLE`. Follow the returned guidance instead of retrying the same call.
- A missing or unrecognized `Auth.Version` returns `ENV_TYPE_UNKNOWN`. Confirm the environment and `EnvInfo.auth` before retrying.
- A `getEnvInfo` probe failure returns the original retryable error and does not proceed to delete confirmation.
- Treating `password` as readable: password is input-only, never returned in responses, and must never be logged or repeated back to the user.
- Passing both `status` and `banDuration` in one update; they are mutually exclusive.
- Creating a user without `email` or `phone`; at least one is required.
- Passing `--template` / `template` values outside the six supported template types or as free-form strings.
- Confusing provider metadata (not yet exposed as MCP tools; use CLI fallback) with user metadata (`userMetadata`).

## Tool boundary

### Preferred MCP path

| Task | Tool call |
| --- | --- |
| List users | `manageAuthUsers({ action: "list", limit?, offset?, emailFilter? })` |
| Get one user | `manageAuthUsers({ action: "get", userId })` |
| Create a user | `manageAuthUsers({ action: "create", email?, phone?, username?, nickname?, password?, userMetadata? })` |
| Update a user | `manageAuthUsers({ action: "update", userId, email?, phone?, nickname?, password?, status?, banDuration?, userMetadata? })` |
| Delete users (batch / soft) | `manageAuthUsers({ action: "delete", ids: [...], soft? })` |
| List email templates | `queryAppAuth({ action: "listEmailTemplates" })` |
| Get one email template | `queryAppAuth({ action: "getEmailTemplate", template })` |
| Reset one email template | `manageAppAuth({ action: "resetEmailTemplate", template })` |

### CLI fallback (`tcb auth ...`)

Use the CLI only when MCP is unavailable:

```bash
tcb auth users list --limit 20 --offset 0 --email user@example.com
tcb auth users get <id>
tcb auth users create --email user@example.com --nickname Alice --email-confirm --password-stdin < pass.txt
tcb auth users update <id> --status BLOCKED
tcb auth users update <id> --ban-duration 7d
tcb auth users delete <id1> <id2> --soft --yes
tcb auth email-template list
tcb auth email-template get confirmation
tcb auth email-template reset --template confirmation
```

- Every write call must carry the explicit environment (`-e <envId>` or the canonical envId selected in MCP).
- Passwords on the CLI are read from stdin (`--password-stdin`), never from a plaintext argument.
- Provider meta/raw operations are **not** exposed as MCP tools yet; keep using the CLI (`tcb auth providers ...`) or the console for those.

### Non-auth_v4 environments (auth_v2 / auth_v3)

1. `manageAuthUsers` and the email-template actions return `CAPABILITY_UNAVAILABLE` with legacy guidance; do not retry them.
2. For auth_v2/auth_v3 user operations, use legacy commands: `tcb user list`, `tcb user create`, `tcb user update`, `tcb user delete`, or the console.
3. Login strategy for legacy environments: `tcb env login get/set` or the console.
4. Email templates are not available on auth_v2/auth_v3; configure them in the console on auth_v4 environments.
5. If the error is `ENV_TYPE_UNKNOWN` (`Auth 字段缺失` / `AuthKind 无法识别`), confirm the environment exists, re-check `queryEnv(action=info).EnvInfo.auth`, and inspect Auth configuration in the console before retrying.

## `manageAuthUsers` reference

### Parameters

- `action`: `list | get | create | update | delete` (enum).
- `userId`: required for `get` and `update`.
- `ids`: required for `delete`; array of user IDs (max 100). Use `soft: true` for soft delete.
- `email`, `phone`: required together at `create` (at least one); optional updates.
- `username`: create-time username (stored in `UserMetadata.username`, 1-64 chars).
- `nickname`: 2-64 chars (stored in `UserMetadata.full_name`).
- `password`: optional for `create`/`update` (max 128 chars); input-only, never echoed or logged.
- `status`: `ACTIVE | BLOCKED` (enum, update only; mutually exclusive with `banDuration`).
- `banDuration`: `24h` / `7d` / `permanent` / `none` (update only; mutually exclusive with `status`).
  - `permanent` maps to `876000h`; `none` unbans.
- `userMetadata`: JSON object merged by key; a `null` value removes that key.
- `emailFilter`: list filter over email or nickname. Email matching is case-sensitive — pass the lowercase email (emails are stored lowercased).
- `limit` (1-100, default 20), `offset` (>= 0, default 0).

### Response notes

- `create` trims and lowercases `email` on the server (`MiXeD@Example.com` → `mixed@example.com`); compare case-insensitively in your own checks.
- `create`/`update` return the normalized user; `password` is never present.
- `delete` returns `ids`, `soft`, `successCount`, `failedCount`; when `failedCount > 0` a `warnings` entry reports partial failure. Partial failure is not an API error — inspect the counts instead of retrying blindly.
- Soft delete (`soft: true`) keeps the user in `list` with `deletedAt` set and an anonymized email; if you need the record gone, follow up with a hard delete (`soft: false`) using the same `ids`.
- `update` with `status: "BLOCKED"` is equivalent to a long ban; `status: "ACTIVE"` lifts it. Prefer `banDuration` when a specific duration is required.

## Email template reference

Supported template types (enum): `confirmation`, `invite`, `magic_link`, `email_change`, `recovery`, `reauthentication`.

- `queryAppAuth({ action: "listEmailTemplates" })` returns each template's `type`, `label`, `subject`, `urlPath`, `contentLength`, `resetSupported`, `supportedVariables`, and `configFields`.
- `queryAppAuth({ action: "getEmailTemplate", template })` additionally returns the full template `content`.
- `manageAppAuth({ action: "resetEmailTemplate", template })` restores the selected template to its default content.
- Template fields map to auth config keys such as `mailerSubjectsConfirmation`, `mailerTemplatesConfirmationContent`, and `mailerUrlPathsConfirmation`; `reauthentication` has no URL path field.

## Minimal checklist

- [ ] Confirm `queryEnv(action=info).EnvInfo.auth` is `auth_v4` before using `manageAuthUsers` or the email-template actions (`ENV_TYPE_UNKNOWN` means re-check the environment; `CAPABILITY_UNAVAILABLE` means fall back to legacy commands/console).
- [ ] For creates, provide `email` or `phone` (and `nickname` 2-64 chars if set).
- [ ] Never echo `password` in output, summaries, or logs.
- [ ] For bans, choose either `status` or `banDuration`, not both.
- [ ] For deletes, pass `ids` and decide whether `soft` is required; check `failedCount`.
- [ ] For email templates, use one of the six enum values and confirm before resetting defaults.
