# DTS 为可选文档流程，迁移工具定位为 skill 脚本工具

## 背景

迁移工具已经内置在 `cloudbase-migration` skill 中。此前 ADR 0026 设想由工具通过腾讯云 DTS API 自动创建、等待和校验任务，实际实现只保留 `modules.data.transport: dts` 的 skipped 占位。同时需要明确工具的分发形态：不独立发布，只作为 skill 内的脚本工具；但保留 CLI 入口用于本地/内部交互。

## 决策

1. **工具定位**：迁移工具随 skill 分发，不独立发布（包设为 `private`）；保留 `bin` 命令 `cloudbase-migrate` 供内部 CLI 交互，同时支持 `node scripts/src/cli.ts` 直接运行；`supabase-migrate` 别名已移除。
2. **DTS 可选且不默认**：`modules.data.transport` 默认仍为 `copy`，不默认 DTS；工具不封装 DTS API，不增加 `dts.taskId` 等字段。`transport: dts` 只表示按 DTS 文档流程人工执行，工具跳过数据搬运并给出指引，之后可用 `verify` 校验。
3. **流程上优先推荐 DTS**：skill 的工作流程把“是否使用 DTS”作为明确决策点，先说明 DTS 文档流程并推荐；只有用户明确不用 DTS 时，才回退到工具内置的 `copy`（直连快照+COPY）或 `sql-api`（AK/SK 下 ExecutePGSQL 小数据量兜底）。
4. **不引入 pg_dump 编排**：保持现状，不新增 `pg_dump` 通道或脚本；回退方案仅为现有 `copy` / `sql-api` 执行通道。
5. **示例与模板**：本地验收示例保持显式 `transport: copy`；skill 配置模板同时说明默认 `copy` 与可选 `dts` 流程。

## 后果

- ADR 0026 中“工具默认通过 DTS API 创建任务、允许 taskId”的约定不再成立，DTS 仅作为文档化可选流程。
- 工具默认行为不变（`copy`），但 skill 必须在数据迁移前显式完成 DTS 决策，不能静默跳过 DTS 推荐。
