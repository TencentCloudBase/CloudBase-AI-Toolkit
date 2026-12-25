# Changelog

CloudBase AI Toolkit release history, newest first. Each heading links to the full release notes on GitHub.

## [v2.40.0](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.40.0) (2026-12-24)

Adds auth_v4 user management, a Supabase migration skill, and per-instance isolation fixes for cloud mode.

- Adds `manageAuthUsers` for auth_v4 environments: list, detail, create, update, and delete (including ban/unban, metadata merge, batch delete, and soft delete); passwords are write-only and never appear in responses or logs.
- `queryAppAuth` gains email template lookup and `manageAppAuth` gains template reset; non-auth_v4 environments get `CAPABILITY_UNAVAILABLE` plus guidance to the legacy `tcb user *` commands or the console.
- Adds the `auth-users-cloudbase` skill, which uses MCP by default and falls back to `tcb auth users` when needed.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.40.0).

## [v2.39.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.2) (2026-12-20)

Adds separate query and configuration for gateway security rules, and unifies per-call environment resolution and Cloud Run storage mount fields.

- `queryGateway(action="getSecurity")` reads domain security rules: passing `domain` returns that domain's rules (with `ruleType=BASIC/PRECISE` filtering); omitting it returns an overview of custom domain rules.
- `manageGateway(action="setSecurity")` configures security rules: `ruleType` replaces one class while keeping the other, `rules: []` clears them; default and unlinked domains are rejected.
- CLI skill docs now follow the `tcb gateway ...` command family (domain / route / cache / cors / security / policy).

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.2).

## [v2.39.1](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.1) (2026-12-17)

Fills in failure reasons and next-step guidance in error receipts, and documents the already-shipped wildcard domain inheritance capability.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.1).

## [v2.39.0](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.0) (2026-12-16)

Consolidates cloud function image deployment into one configuration, adds domain, environment, and error diagnosis capabilities, and fixes command-line and hook startup on Windows.

- A new image deployment contract: `func.imageConfig` covers cloud builds, local builds, and deploying an existing image; `imageUri` deploys an existing image directly, `deployBuild` builds and pushes locally, and cloud builds support dry-run previews.
- Functions can set `func.installDependency` to install dependencies in the cloud; two-phase uploads now return `tempCosObjectName`.
- Custom domain binding can inherit an existing wildcard domain.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.39.0).

## [v2.38.4](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.4) (2026-12-10)

Fixes cloud session and credential boundaries, and adds a documentation lookup hint to error receipts.

- Error receipts now suggest using searchKnowledgeBase for the next step, so an error code does not require guessing.
- The Mini Program expert now routes growth-plan and traffic-policy questions correctly.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.4).

## [v2.38.3](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.3) (2026-12-04)

Fixes two-phase Cloud Run deployment failing on existing services and resetting the port to its default, and clarifies code source in deployment receipts.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.3).

## [v2.38.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.2) (2026-12-04)

Fixes the upload address in two-phase Cloud Run deployment, adds a pre-check for tools that require environment capabilities, and removes leftovers from retired skills.

- Tools run against the capabilities of the current environment: unavailable capabilities explain why and list usable tools; when the environment type cannot be determined, writes are blocked, reads are allowed, and results are flagged as possibly unusable.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.2).

## [v2.38.1](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.1) (2026-12-04)

Retires AI Agent capabilities, adds two-phase Cloud Run deployment, and improves error receipts, tool contracts, and startup speed.

- Adds two-phase deployment: uploading the code bundle and starting the deployment are separate steps, which makes large bundles more reliable.
- Failure receipts add error codes and credential results, with guidance for unavailable environments and unusable keys.
- Console links are generated per site, so addresses in error messages match the current site.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.1).

## [v2.38.0](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.0) (2026-12-02)

Adds support for the new cloud functions (V2), with improvements to login, environment binding, and error messages.

- Adds the new cloud functions runtime: Node.js 24, paired CPU/memory instance specs, and invocation through the gateway; function queries return availability, and low balances prompt an availability check.
- Cloud Run environment provisioning moves to a new initialization path with more stable post-provisioning state.
- API Key login supports same-machine web authorization, so the key no longer needs to be pasted into the conversation; the page preselects the environment, and failed key exchanges never echo any part of the key.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.38.0).

## [v2.37.9](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.9) (2026-11-19)

Updates documentation URL handling and syncs the Cloud API reference page and distribution artifacts.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.9).

## [v2.37.8](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.8) (2026-11-18)

Fixes automatic renewal after temporary credentials expire, scheduled trigger writes, and the SMS login guidance.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.8).

## [v2.37.7](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.7) (2026-11-16)

Makes the local MCP launcher more reliable and the npm package smaller, with fallbacks for first install and later updates.

- Cold start no longer exits after three failures and keeps retrying until installation succeeds once the network recovers; repeatedly failing devices enter cooldown and leave it automatically after recovery.
- Install sources are tried in order: Tencent mirror, npmmirror, then the official registry; an explicitly configured internal source is the only one used.
- Direct installation does not depend on a local npm and works behind proxies; a version that crashes on startup falls back automatically to the last working one.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.7).

## [v2.37.5](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.5) (2026-11-07)

Adjusts the default usage query response, aligns the environment resource inventory, and fixes card layout on narrow screens.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.5).

## [v2.37.4](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.4) (2026-11-04)

Fixes cloud function configuration updates failing in production, and syncs IDE selector and setup page fixes on the docs site.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.4).

## [v2.37.3](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.3) (2026-11-04)

Adds multimodal image input to the Mini Program AI skill for receipt and form capture flows, and stops auth status queries from creating environments.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.3).

## [v2.37.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.2) (2026-11-04)

Corrects MCP resource point usage and module lists so panel figures match console billing, and stops plugins injecting skills in unrelated places.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.2).

## [v2.37.1](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.1) (2026-11-03)

Fixes environment binding in MCP Apps panels via ui/message and renders panel copy in the language of each call.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.1).

## [v2.37.0](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.0) (2026-11-03)

Improves diagnostic readability, fail-closed behavior for destructive operations, and reliability across cloud function, PostgreSQL, and Cloud Run paths, with broader Codex, Qwen, and China-site connector support.

- Three MCP Apps panels (environment, environment usage, deployment artifacts) are on by default; the brand bar shows the environment ID, and unknown usage no longer shows credit copy.
- Adds a Codex plugin variant (`mcp.json` in Agent Plugins format).
- Supports building a Qwen skill-marketplace package from CloudBase skills.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.37.0).

## [v2.36.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.2) (2026-10-28)

Fixes two issues affecting daily use — platform-edition environments missing from the environment list and inaccurate environment ID reporting — and adds skill documentation on virtual payment verification, PostgreSQL re…

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.2).

## [v2.36.1](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.1) (2026-10-21)

Fixes cloud function logs always failing and gateway cache clearing returning a fake task, makes hosted MCP the default plugin connection, and adds full route configuration to gateway management.

- `manageGateway` supports full HTTP route configuration: object storage upstreams, path rewrites, QPS policies, secure-domain switches, and extension config, plus protocol and domain extensions at the domain level.
- Adds a cache-clearing action and task query; updating a single route no longer resets untouched CORS, path rewrite, or rate-limit settings.
- Plugin and IDE presets connect to the hosted endpoint by default, with local stdio as a fallback: API Key accounts, coverage of both domestic and international sites, and tools not registered in hosted mode (local file upload/download, template download, Cloud Run, declarative deployment).

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.1).

## [v2.36.0](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.0) (2026-10-19)

Introduces three MCP Apps panels (experimental, off by default) and extends deletion confirmation to SQL and Cloud API delete actions.

- Three cards: getting started (connection state plus environment list, click a row to switch), environment usage (resource points, plan, per-module breakdown, metric curves), and deployment artifacts (access URL, one-click open, redeploy).
- Off by default, enabled with `CLOUDBASE_MCP_UI=on`; unset, `off`, or a typo all mean off, and tool results remain plain JSON text.
- The environment list shows the first five by default and states the total (37 environments); when the server only supplies 20, the card says how many were not listed.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.36.0).

## [v2.35.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.35.2) (2026-10-13)

Smooths the first-run path: initialize now carries usage instructions, remote access defaults to OAuth, plus fixes to a skill and tool description.

- `initialize` responses now carry server `instructions`: one read-only `auth(status)` call first, the order of login and environment binding, prompts that can be copied verbatim, and a standing rule not to guess APIs from memory but to read the Skill or search the knowledge base.
- With no environments, domestic-site new users are told they can create a trial environment for free.
- The same lines also lead the `auth` tool description, so clients that do not inject `instructions` still see them.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.35.2).

## [v2.35.1](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.35.1) (2026-10-10)

Moves hosted MCP to a stateless instance per request, tightens naming rules for the tool surface and skill index, adds a license file to every skill package, and fixes login state, plan values, and deployment checks.

- Hosted MCP uses an independent transport per request and caches client metadata per credential, so one call is no longer split across two processes during multi-replica or rolling releases.
- The hosted server enables the same plugin set as local mode (it previously hid the feedback tool).
- Adds an MCP reference Skill covering the remote endpoint, `site` / `region`, plugin switches, tool schema, and mcporter usage in one place.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.35.1).

## [v2.34.7](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.7) (2026-09-30)

Focuses on cloud function deployment and observability, and introduces the first evaluation (Evals) capability and a built-in feedback plugin.

- Deployment supports two-phase ZIP upload: fetch a presigned URL, upload the bundle directly, then submit the deployment, so bundle size is no longer limited by a single request (#1084).
- Adds the `createLogService` tool and MySQL slow/error log queries (#1076).
- Adds the CloudBase Evals scaffold and its first evaluation scenarios (#1093).

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.7).

## [v2.34.8](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.8) (2026-09-30)

A small update: two-phase cloud function deployment validates the upload target, and public eval drills now report a score directly.

- Public drills now point to a scoring task and show the score on completion (#1113).

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.8).

## [v2.34.6](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.6) (2026-09-21)

Adds cloud function version publishing, alias queries, and alias traffic routing so canary releases and rollbacks need no caller-side changes.

- Supports publishing function versions, querying aliases, and updating alias routing: publish a version, shift traffic by alias, and do canary releases or rollbacks without changing caller code.
- `callCloudApi` adds the ICP filing service; the `cloud-api-operations` skill gains a pre-submission self-check and waiting-period lookup flow covering environment support, current eligibility, expected wait time, and domain/entity status.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.6).

## [v2.34.5](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.5) (2026-09-20)

Lets manageEnv(action="create") specify a shared COS bucket and correctly recognizes shared-bucket environments as valid storage configurations.

- `manageEnv(action="create")` accepts a shared COS bucket (`externalStorage`: bucket name / region / path prefix), so many environments under one account can share a bucket and isolate files by prefix.
- Shared-bucket environments are now recognized correctly: an empty `Bucket` previously made tools report no storage or static hosting, failing `manageHosting(action="upload")` and denying `managePermissions`; an empty bucket name with `ExternalStorage` enabled is now valid.
- `queryCloudRun` adds `action="getManageTask"` to show what a publish task is, when it started, and whether it is stuck; previously none of the seven actions could query task status, leaving a running publish task to blind waiting or blind retries.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.5).

## [v2.34.4](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.4) (2026-09-16)

Adds a PostgreSQL access best-practices skill covering batch reads and writes, indexes and EXPLAIN, RLS role gates, and capacity planning.

- Adds a PostgreSQL access best-practices skill: batch reads and writes, indexes and EXPLAIN, RLS role gates, and production capacity planning.
- The skill and OpenAPI lists inlined in `searchKnowledgeBase` are now returned on demand, reducing the resident schema of 43 tools from 139,627 to 126,880 characters (-9.1%); skill trigger descriptions now fetch in one call.
- Adds a WorkBuddy AI workbench video tutorial to the docs site (BV1jDtx6GE7E).

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.4).

## [v2.34.3](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.3) (2026-09-14)

Fixes deployApp and getBuildLog argument types, validates upstream resources before writing gateway routes, and makes storage deletion rechecks use exact key comparison.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.3).

## [v2.34.2](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.2) (2026-09-13)

Aligns the login_by_api_key missing-argument hint and suggested_args with the apiKeyEnvId field the schema actually reads, with a regression test replaying suggested arguments.

See [full release notes](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases/tag/v2.34.2).

---

For the full history, see [GitHub Releases](https://github.com/TencentCloudBase/CloudBase-AI-Toolkit/releases).

