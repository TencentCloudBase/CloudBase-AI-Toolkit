# 一期跳过 Storage 模块

Storage（Bucket 元数据、`storage.objects`、文件实体）一期不实现，但保留在迁移模块清单里以便后续补上；迁移报告仍列出源端 Storage 概况作为未迁移项。

**Consequences**：`auth`/`storage` schema 中随数据库结构导出的对象仍需识别并排除，避免把平台管理的 schema 当业务对象迁移。
