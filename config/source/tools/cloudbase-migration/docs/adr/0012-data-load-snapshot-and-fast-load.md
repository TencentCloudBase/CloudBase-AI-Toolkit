# 数据加载用共享快照、主键分片与可关闭的 fast-load

内置数据通道的默认行为：并行 worker 共享同一个源库快照（`REPEATABLE READ` + `pg_export_snapshot`）保证跨表一致；大表按主键区间分片并行 `COPY`，无主键表整表单 worker 搬运；fast-load 默认开启——先建表与主键、搬数据，再补索引、外键、触发器和非空约束，加载后按源端最大值 `setval` 序列，小表场景可配置关闭。DTS 通道自带一致性与增量机制，不套用此规则。

**Consequences**：fast-load 会临时改变目标端的约束状态，迁移期间目标环境不应对外提供写入。
