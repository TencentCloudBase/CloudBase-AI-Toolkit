# Edge Functions 用统一兼容适配层，构建期兼容为主、容器运行时兜底

「兼容适配层」同时兼容两层：函数源码（Deno + TypeScript：`Deno.serve`、`Deno.env.get`、`npm:`/`esm.sh`/`jsr:` 依赖、`_shared`、`config.toml` 的 `verify_jwt`）和调用协议（`/functions/v1/<name>`、JWT 校验、CORS）。适配层先静态扫描函数，产出兼容性报告；能改写的用 esbuild 打包并注入 Node 运行时垫片，部署为 CloudBase 云函数（Node 运行时）；依赖 Deno 专属能力或二进制依赖、无法改写的走 CloudBase 云托管容器运行原 Deno 代码，前面挂协议适配。

**Consequences**：两条执行路径共享同一份兼容规格和兼容性报告；调用路径与 `verify_jwt` 语义尽量保持 Supabase 原样，让客户端只改 base URL 与密钥。
