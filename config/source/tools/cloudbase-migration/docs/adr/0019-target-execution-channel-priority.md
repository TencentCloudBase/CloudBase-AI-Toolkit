# 目标端优先直连执行，ExecutePGSql 作为降级

目标端执行 DDL 与数据优先使用 PostgreSQL 协议直连（或连接池）；拿不到直连时降级为 `ExecutePGSql` 逐条执行，DDL 失败自动用 `DO LANGUAGE plpgsql $$ EXECUTE ... $$` 包装重试。`auth` schema 的写入按平台实际授权能力处理，做不了就报明确的阻塞项，不静默跳过。
