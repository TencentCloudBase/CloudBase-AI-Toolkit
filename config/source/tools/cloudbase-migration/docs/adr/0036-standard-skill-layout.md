# cloudbase-migration skill 采用标准 skill 目录结构

## 背景

此前迁移工具的 `src/`、`tests/`、`package.json`、`examples/`、`docs/` 与 `GLOSSARY.md` 直接放在 skill 根目录，不符合标准 skill 的资源组织方式（`SKILL.md` + `scripts/` + `references/` + `assets/`），也不利于渐进披露与工具分发。

## 决策

1. 迁移工具代码、依赖与测试移到 `scripts/`（`scripts/src`、`scripts/tests`、`scripts/package.json` 等）。
2. 领域术语、provider 文档与 ADR 放在 `references/`（`references/GLOSSARY.md`、`references/adr/`、`references/providers/`）。
3. 示例配置放在 `assets/examples/`。
4. 保留 `bin` 命令 `cloudbase-migrate`，移除 `supabase-migrate` 别名（统一入口为 `cloudbase-migration`）。
5. `SKILL.md` 中的命令与路径统一指向 `scripts/`。

## 后果

- skill 结构符合标准组成；新增 provider 文档放 `references/providers/`，工具改动放 `scripts/src/providers/`。
- 旧命令 `supabase-migrate` 不再可用，需改用 `cloudbase-migrate` 或 `node scripts/src/cli.ts`。
