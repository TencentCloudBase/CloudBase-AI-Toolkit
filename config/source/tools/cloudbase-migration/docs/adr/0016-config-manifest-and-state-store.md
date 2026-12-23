# YAML 单单元配置、manifest 批量清单与 SQLite 状态库

每个迁移单元一份 YAML 配置（源连接、目标 envId/连接、启用模块、对象筛选），密钥只引用环境变量；批量用 manifest 清单列出各单元及配置路径，可按源实例分组；状态用 SQLite 持久化（单元、对象、分片、尝试记录），checkpoint 精确到对象与分片，支持 `resume` 和幂等重跑；并发限流可配（源实例连接上限、单元级、模块级并发与失败重试）。CLI 子命令为 `inventory`、`plan`、`migrate`、`verify`、`report`、`resume`。
