# 缺少数据库连接串时按可执行模块继续并如实标注跳过项

`plan` 始终成功，并列出因缺少连接信息而不可执行的模块及原因；`migrate` 只执行当前入参下可执行的模块，无法执行的模块（例如缺源或目标 databaseUrl 时的 schema/data/auth）记为 skipped，不使整个迁移单元失败。目标端认证方式按「显式配置 > CloudBase CLI 登录态 > API Key > 腾讯云 AK/SK」的顺序自动探测。
