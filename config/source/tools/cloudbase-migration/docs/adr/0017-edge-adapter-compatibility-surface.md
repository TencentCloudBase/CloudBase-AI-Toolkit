# Edge 适配层的兼容面按白名单划定

可自动改写并打包成 Node 云函数的范围：`Deno.serve`、`Deno.env.get`、`Deno.errors.*`、Web 标准 API（`Request`/`Response`/`fetch`/`crypto`/`TextEncoder` 等 Node 18+ 原生能力）、构建期解析 `npm:`/`esm.sh`/`jsr:` 导入与 `_shared` 相对导入。`@supabase/supabase-js` 通过注入自定义 `fetch` 改写路径（`/rest/v1` → `/v1/rdb/rest`）并映射密钥到 CloudBase 网关；使用 `.channel()`/Realtime/Storage 的调用写入不兼容清单。其余 `Deno.*`（子进程、原生插件、`Deno.cron`、KV 等）不垫片，标记为需容器保真运行或不可迁移。
