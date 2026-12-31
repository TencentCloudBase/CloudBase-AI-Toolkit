# App — CloudBase CLI

> ⚠️ **Agent default: prefer MCP `manageApps` / `manageHosting`, or CLI `hosting.md` (local build + `tcb hosting deploy`).**
> For one web app with cloud build, use `tcb app deploy`. Top-level `tcb deploy` orchestrates resources declared in `cloudbaserc.json`; it rejects positional app names and app-only flags and does not build web artifacts.

Deploy web applications with automatic framework detection, cloud build, and CDN hosting.
App = framework build + deploy; for pre-built static files only, use `hosting` instead.

## When to Use

- User asks for a single web app with cloud build (`tcb app deploy`)
- Managing that app's versions, build status, or redeployment
- Deploying a web app from a monorepo sub-project

## Do NOT use for

- Default agent fallback when MCP is missing — use `hosting` (or MCP when available)
- Pre-built static files without build step — use `hosting`
- Cloud functions — use `functions`
- Containerized long-running services — use `cloudrun`
- Database operations — use `mysql` or `nosql`

---

## Workflow 1: First Deploy (Zero Config)

```bash
# 1. Confirm target environment
tcb env list

# 2. Deploy from project root (auto-detects framework)
tcb app deploy -e <envId>

# Or specify a service name; verify in that same environment
tcb app deploy my-app -e <envId>
tcb app info my-app -e <envId>
```

CLI auto-completes: detect framework -> infer build command + output dir -> upload to COS -> cloud build (~3-5 min) -> output access URL -> save config to `cloudbaserc.json`.

### Supported Frameworks

| Framework | Detection signal | Default build cmd | Default output dir |
|-----------|-----------------|-------------------|-------------------|
| React | `react-scripts` in package.json | `npm run build` | `build` |
| Vue CLI | `@vue/cli-service` | `npm run build` | `dist` |
| Vite | `vite` in devDependencies | `npm run build` | `dist` |
| Next.js | `next` in dependencies | `npm run build` | `.next` |
| Nuxt | `nuxt` in dependencies | `npm run build` | `.nuxt` |
| Angular | `@angular/cli` or `angular.json` | `npm run build` | `dist` |
| Static | `index.html` and no framework detected | _(none)_ | `.` |

> ⚠️ If framework is not detected (`Cannot auto-detect project framework`), specify explicitly with `--framework react --build-command "npm run build" --output-dir dist`.

---

## Workflow 1b: Local build before declarative deploy (`tcb app build`)

Use the declarative path only when the intended deployment scope is the project configuration. `tcb deploy` does not run the web build. Install dependencies first; `tcb app build` runs local builds for `app` and `hosting[]` (a shared root is built once). Web builds alone do not need cloud login; configured local function-image builds also need an envId and may need registry credentials. The build command does not deploy.

```bash
tcb app build
tcb deploy --dry-run -e "$ENV_ID"   # Review all planned resources
# After approval, deploy with the same configuration and environment.
tcb deploy -e "$ENV_ID"
```

Missing or empty required web output fails with `BUILD_OUTPUT_NOT_FOUND`; stale output may still deploy. Rebuild before publishing. For a single web app with public cloud build, use `tcb app deploy` instead.

---

## Workflow 2: Redeployment

```bash
# Redeploy (reads saved config from cloudbaserc.json)
tcb app deploy -e <envId>

# Force overwrite — skip confirmation prompt
tcb app deploy my-app -e <envId> --force
```

> ⚠️ Overwrite creates a new version (e.g. `my-app-002 -> my-app-003`). Previous versions are preserved, never deleted.

### Monorepo Sub-project

```bash
# Option A: select the sub-project directory
tcb app deploy my-app -e <envId> --cwd ./packages/frontend

# Option B: cloudbaserc.json
# { "app": { "root": "packages/frontend" } }
```

> ⚠️ `--cwd` accepts an absolute path or a path relative to the shell directory. `app.root` is resolved under that project directory; do not specify the same subdirectory twice.

---

## Workflow 3: Version Management

```bash
# List all versions
tcb app versions list my-app --env-id <envId>

# View latest version details
tcb app versions detail my-app --env-id <envId>

# View a specific version
tcb app versions detail my-app --version-name my-app-001 --env-id <envId>

# Extract fail reason (JSON mode)
tcb app versions detail my-app --env-id <envId> --json | jq '.data.FailReason'
```

Build status values: `PENDING` (waiting) | `BUILDING` (in progress) | `SUCCESS` | `FAILED` (check `FailReason`).

---

## Workflow 4: Deletion

```bash
# Preview deletion (always do this first)
tcb app delete my-app --env-id <envId> --dry-run

# Interactive confirmation
tcb app delete my-app --env-id <envId>

# Skip confirmation (CI/CD)
tcb app delete my-app --env-id <envId> --yes
```

> ⚠️ Deletion is irreversible — removes the app and all its versions.

---

## cloudbaserc.json App Config

Auto-saved after first deployment:

```json
{
  "envId": "env-xxx",
  "app": {
    "serviceName": "my-app",
    "framework": "react",
    "installCommand": "npm install",
    "buildCommand": "npm run build",
    "outputDir": "./dist",
    "deployPath": "/my-app",
    "root": "packages/frontend",
    "envVariables": { "REACT_APP_API": "https://api.example.com" },
    "ignore": ["tests/**", "docs/**"]
  }
}
```

| Field | Notes |
|-------|-------|
| `serviceName` | Auto-inferred from directory name if not specified |
| `installCommand` | ⚠️ Omitted = skipped in `--yes`/`--json` mode (unless `package.json` exists) |
| `buildCommand` | May be inferred when omitted; an explicit empty string skips the build command |
| `outputDir` | Directory to publish, relative to the application directory; use `./dist` for a dist build |
| `deployPath` | Defaults to `/<serviceName>`. Only non-default values are saved to config |
| `envVariables` | ⚠️ Build-time only — injected during `npm run build`, NOT at runtime. Never put secrets here |
| `ignore` | Patterns relative to the packaging root; add large directories explicitly |

---

## Command Quick Reference

```bash
tcb app deploy [name] -e <id>                # Single app deployment
tcb app build                                # Local web / configured function-image builds (no deploy)
tcb app list -e <id>                         # List apps in the target environment
tcb app info <name> --env-id <id>            # App details
tcb app versions list <name> --env-id <id>   # List versions
tcb app versions detail <name> --env-id <id> # Version details
tcb app delete <name> --env-id <id>          # Delete app
```

### Deprecated predecessors (do not use, will be removed)

| Old command | Use instead |
|-------------|-------------|
| `tcb framework deploy` | `tcb app deploy` (prints `[已废弃]`) |
| `tcb framework compile` | `tcb app deploy` |
| `tcb framework run` | `tcb app deploy` |
| `tcb run service:list` | `tcb cloudrun list` |
| `tcb run service:deploy` | `tcb cloudrun deploy` |
| `tcb run deploy` | `tcb cloudrun deploy` |
| `tcb run service:config` | no direct replacement — see the CloudRun docs |
| `tcb run:deprecated version *` / `tcb run:deprecated image *` | `tcb cloudrun version *` |

> ⚠️ These still run but print a `[已废弃] 此命令将被移除` warning. Never introduce them in new scripts;
> migrate existing ones when you touch them.

Key flags:

| Flag | Purpose |
|------|---------|
| `--framework <name>` | Override auto-detection |
| `--build-command <cmd>` | Override build command (empty string to skip) |
| `--output-dir <dir>` | Override output directory |
| `--deploy-path <path>` | CDN mount path (default: `/<serviceName>`) |
| `--cwd <path>` | Project directory for monorepo |
| `--force` | Skip overwrite confirmation |
| `--yes` | Skip all interactive prompts |
| `--json` | JSON output for CI/CD |
| `--verbose` | Verbose output for debugging |

### `--yes` / `--json` Auto-detection Logic

| Parameter | Auto-detection |
|-----------|----------------|
| `installCommand` | Has `package.json`? -> `npm install`; otherwise skip |
| `buildCommand` | Detect `build`/`pack`/`prebuild` script; otherwise skip |
| `outputDir` | Has build command? -> `./dist`; otherwise `./` |
| `deployPath` | Default `/<serviceName>` |

> ⚠️ For CI, pass the confirmed `-e <envId>` and `--yes` explicitly; do not rely on a saved environment or an interactive selector.

For a prebuilt site, deploy only the finished directory: `tcb hosting deploy ./dist -e <envId>`. If an app version is required, use `tcb app deploy my-app --framework static --output-dir ./dist -e <envId> --yes`. Do not point `--output-dir` at the repository root.

---

## Common Errors

| Error | Cause | Fix |
|-------|-------|-----|
| Build failed (`FAILED`) | Wrong build command, missing deps, Node.js mismatch | Check `FailReason` via `--json`; verify local build works; cloud uses Node 18 |
| Framework not detected | No framework signature in `package.json` | Specify `--framework`, `--build-command`, `--output-dir` explicitly |
| Directory not found | `--cwd` or `root` points to non-existent path | Verify `--cwd` exists and `app.root` resolves under it |
| Build timeout (5 min) | Large upload or slow build | Add `ignore` patterns; check for accidental `node_modules` upload |
| Name conflict prompt | App already exists | Use `--force` or `--yes` to skip; creates new version |
| URL unreachable after deploy | CDN propagation or bad `outputDir` | Wait 1-2 min; verify `outputDir` contains `index.html` |
| Env ID required | `--yes`/`--json` without `--env-id` | Always pass `--env-id` in non-interactive mode |

---

## Cloud-build upload scope

On the public cloud-build path, `tcb app deploy` packages the **application directory** (after `--cwd` and `app.root`), not just `outputDir`. The build publishes `outputDir` from that package. Exclude unrelated large directories with `app.ignore` or `--ignore "**/target/**"`. For a pure static app, `--framework static --output-dir ./dist` uploads the built files directly; private deployments also require local artifacts.

---

## Self-Check

- [ ] `tcb` CLI installed, version >= 3.0.0
- [ ] Logged in (`tcb login`) and confirmed the `-e <envId>` used for deploy and verification
- [ ] Framework auto-detected correctly (or specified explicitly)
- [ ] `outputDir` matches the actual build output
- [ ] `envVariables` contain no secrets (build-time only, may leak into bundle)
- [ ] For monorepo: `app.root` resolves under the intended `--cwd` directory
- [ ] For CI/CD: `--env-id` + `--yes` both specified
- [ ] For deletion: previewed with `--dry-run` first
- [ ] For redeployment: `cloudbaserc.json` config reviewed for correctness
