# 独立 TypeScript CLI（现作为 skill 脚本工具）

工具最初以独立的 TypeScript/Node CLI 包形式放在 `workspace/supabase-migration`。按 ADR 0034/0035，现已迁入 `cloudbase-migration` skill 作为脚本工具，不独立发布（包 `private`），保留 `bin` 命令供内部 CLI 交互，也支持 `node src/cli.ts` 运行。核心逻辑（源适配、转换、目标执行、编排、校验）与 CLI 分离。

**Considered Options**：直接做成 `cloudbase-cli` 子命令（会绑定 CLI 的发布节奏，也不便单独演化为平台任务）；Python/Go 脚本（仓库现有 CloudBase 工具链以 TS/Node 为主，SDK 现成）。
