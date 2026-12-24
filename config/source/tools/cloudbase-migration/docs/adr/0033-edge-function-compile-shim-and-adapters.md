# ADR 0033：Edge Function 保留编译 + shim 主线，并提供按需适配扩展

## 背景

Edge Function 迁移继续采用「esbuild 编译打包 + Deno 运行时 shim → CloudBase Node 云函数」方案（`modules.functions.deploy: true` 时部署并创建 `/functions/v1/<name>` HTTP 访问路径）。Supabase Edge Functions 还使用较多平台专有能力（`Deno.*` 中非标准成员、`EdgeRuntime.*`、`Supabase.ai` 等），不可能全部内置到 shim 中；需要一套按需扩展机制，让迁移者可以针对具体函数补充适配，同时保留不兼容时降级容器保真的能力。

## 决策

- **平台 API 分类**：`scanFunctions` 扫描源码中的 `Deno.<member>`、`EdgeRuntime.<member>`、`Supabase.<member>` 以及 `supabase-js` 的 `.channel()`，输出到 `platformApis`：
  - `builtin`：shim 内置支持（`Deno.serve`、`Deno.env`、`Deno.errors`、`Deno.cron`、`Deno.version`）；
  - `adapter`：可由按需适配器补全（其余 Deno 成员、`EdgeRuntime.*`、`Supabase.*`、`Realtime.channel`）。
  - 未配置适配器时 `adapter` 类 API 会让函数进入 `container`（保真运行）并给出提示；配置了适配器后该函数进入 `rewrite` 参与编译，是否真正可用由构建/运行结果决定。
- **按需适配器（`modules.functions.adapters` / `functionAdapters`）**：
  - 适配器是普通 TS/JS 模块，在编译入口中按「Deno shim → 全局适配器 → 函数级适配器 → 函数入口」的顺序静态导入，因此可在函数代码执行前 patch `globalThis.Deno`、`globalThis.EdgeRuntime`、`globalThis.Supabase` 等平台专有 API。
  - `adapters` 为全局适配器列表；`functionAdapters.<name>` 仅对指定函数追加适配器。
  - 配置中的相对路径以迁移 YAML 所在目录解析，包名保持原样交给 esbuild 解析。
- **模块别名（`modules.functions.aliases`）**：把函数 import 的平台专有模块（如 `@platform/sdk`、`npm:@supabase/server`）重定向到本地适配模块或其它包；实现为 esbuild 解析插件，值支持绝对/相对路径与包名。
- **兼容性清单/报告**：函数兼容性报告与 `functions-manifest.json` 增加 `platformApis`（名称、builtin/adapter、是否已适配）和 `adapters` 列表；报告 Markdown 中标注“已适配/待适配”。

## 示例

```yaml
modules:
  functions:
    enabled: true
    deploy: true
    adapters:
      - ./adapters/edge-runtime.ts        # 全局：补 EdgeRuntime / Supabase.ai 等
    functionAdapters:
      worker: [./adapters/deno-fs.ts]     # 仅 worker 函数：补 Deno 文件 API
    aliases:
      "@platform/sdk": ./adapters/platform-sdk.ts
```

```ts
// ./adapters/edge-runtime.ts —— 适配器模块在函数入口前执行
const g = globalThis as any;
g.EdgeRuntime = g.EdgeRuntime ?? {
  waitUntil(promise: Promise<unknown>) {
    Promise.resolve(promise).catch(() => {});
  },
};
g.Supabase = g.Supabase ?? { ai: { /* 按需补充 */ } };
```

## 结论

保留编译 + shim 方案作为默认迁移路径；平台专有 API 通过 `adapters` / `functionAdapters` / `aliases` 按函数按需适配，并在报告与体检中透明呈现适配状态。无法适配或依赖 Deno 运行时的函数仍标记 `container`，走容器保真运行路径。
