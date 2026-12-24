# 统一 CloudBase 迁移 skill 与源提供商抽象

## 背景

此前 skill（`supabase-migration`）与迁移工具都以 Supabase 为唯一来源：skill 名称、术语表、工具配置类型、预检与模块实现都直接绑定 Supabase 的 `apiUrl`/`serviceRoleKey`、Auth/Realtime/Edge Functions 等概念。后续需要支持从其他服务商迁移到 CloudBase，若继续按源厂商分叉 skill 或分叉工具，会产生重复入口与无法共用的编排逻辑。

## 决策

1. **统一入口**：skill 更名为 `cloudbase-migration`，定位为“把应用统一迁移到 CloudBase”的唯一入口；原 Supabase 迁移保留触发关键词并作为首个源提供商文档。
2. **共同流程、分提供商资料**：`SKILL.md` 只保留跨提供商的通用流程（识别源/目标 → plan → migrate → verify → report），各提供商的入参、兼容性与差异放在 `references/providers/<provider>.md`，按需加载。
3. **工具 provider 化**：工具保留通用核心（状态、重试、报告、目标连接与通道选择、模块编排），引入源提供商扩展接口；提供商的配置解析、预检、自省、转换与模块适配由该提供商实现。能力不足的模块沿用“可执行模块降级”，记为 skipped 并写明原因。
4. **源端入参**：公共抽象部分统一（至少包含提供商标识），提供商实际字段不强求一致、允许扩展；现有 Supabase 配置字段保持可读。
5. **首期提供商**：先只保留 Supabase provider，把 Supabase 迁入新抽象；其他服务商（包括通用 PostgreSQL）后续按 provider 扩展，不硬塞进当前 Supabase 特化实现。
6. **唯一实现与文档**：迁移工具、术语表与 ADR 以 skill 内置版本为唯一实现/文档来源，`workspace/supabase-migration` 只保留示例与验收应用；第三方动态加载提供商暂不纳入。

## 后果

- 现有 Supabase 迁移配置与使用方式保持兼容：`source.provider` 缺省为 `supabase`，命令统一为 `cloudbase-migrate`（移除 `supabase-migrate` 别名）。
- 新增源提供商需要实现对应 provider 扩展（配置解析、预检、能力声明、结构自省）与说明文档，并补充 provider 测试；非 PG 源可能需要新的迁移通道与模块实现。
