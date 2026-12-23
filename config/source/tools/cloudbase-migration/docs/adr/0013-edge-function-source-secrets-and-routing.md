# Edge Functions 源码取自工作目录，密钥走环境变量，调用路径与 verify_jwt 尽量保持原样

自建 Supabase 的函数源码由配置指向本地 `supabase/functions` 目录（挂载卷或代码仓库检出），后续再补 Cloud 管理 API 拉取。Secrets 在配置中只写环境变量或密钥文件引用，迁移时注入为 CloudBase 云函数环境变量，不写入状态库和迁移报告。客户端把 base URL 换成 CloudBase 网关后，`/functions/v1/<name>` 仍指向同名函数（工具为每个函数配置路径映射）；`verify_jwt = true` 的函数在适配层保留校验，false 的放行。
