---
description: CloudBase DeepSeek Harness plugin package
globs: *
alwaysApply: true
---

# @cloudbase/dsh-plugin

This directory is the npm package that plugs CloudBase into DeepSeek Harness.

## Source of truth

- Host entry: `src/server/index.ts` (`apply`, `cloudbaseData` typert object)
- Client entry: `src/client/index.ts` (slots: toolview / turnTail；右侧 details 面板 0.1.0 已下线，组件源码保留待 v0.2 以 kit 形态回归，勿在 apply 里重新注册)
- MCP patch: `cordis.patch.yml` — **never** pass `CLOUDBASE_API_KEY`
- Product names: `src/server/term-map.ts` (no FLEXDB / SCF / TDSQL in UI)

## Build

```bash
npm test
npm run build
```

Client bundle **must** wrap `window.__ModuleLoader__.load({id, factory})`. Do not ship bare ESM for the web client.

## Compatibility

DSH `>=0.1.0-rc.6 <0.5.0` (verified on `0.2.x` / `0.3.x`, covers `0.4.x`). This is `engines.dsh` in `package.json`, enforced by DSH 0.2.1+; keep the four doc copies in sync. Runtime dependencies must stay empty; CodeMirror and esbuild are build-time only.
