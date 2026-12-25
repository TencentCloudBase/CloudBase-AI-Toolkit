# 一期跳过 Storage 模块（已由 [0037-storage-byte-migration.md](./0037-storage-byte-migration.md) 替代）

> **状态：Superseded by ADR 0037**。Storage 的 Bucket 元数据与对象字节搬运、TUS 大文件分片续传与计数/字节大小校验已作为 `storage` 工具模块实现；Storage RLS 策略与权限核验仍由 skill 编排，工具不自动生成或改写策略。

Storage（Bucket 元数据、`storage.objects`、文件实体）一期不实现，但保留在迁移模块清单里以便后续补上；迁移报告仍列出源端 Storage 概况作为未迁移项。

**Consequences**：`auth`/`storage` schema 中随数据库结构导出的对象仍需识别并排除，避免把平台管理的 schema 当业务对象迁移。
