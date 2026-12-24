# Edge Functions 源码仍来自 functionsDir，启用 functions 模块时必填

标准 Supabase project 的函数源码位于本地项目目录 `supabase/functions`，运行时 API 不能提供源码；因此启用 functions 模块时 `source.functionsDir` 为必填，缺失则在预检中明确报出。托管版通过 Management API 拉取函数源码列为后续扩展。
