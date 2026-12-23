/**
 * 打包后的单文件工具没有随附的 runtime/ 目录与 node_modules，构建脚本会把
 * runtime/*.mjs 与打包好的 @supabase/supabase-js 作为虚拟模块内嵌进单文件。
 * 源码模式（node src/cli.ts）下虚拟模块不存在，返回 undefined 并由调用方回退到磁盘读取。
 */
export interface EmbeddedFunctionAssets {
  /** 文件名（如 supabase-server-core.mjs） -> 源码 */
  runtime: Record<string, string>;
  /** 打包成单文件的 @supabase/supabase-js ESM 源码 */
  supabaseJs: string;
  /** esbuild-wasm 的文件内容，gzip + base64；仅编译函数时解压到私有临时目录 */
  compiler: Record<string, string>;
}

export const EMBEDDED_ASSETS_MODULE = 'cloudbase-migration:embedded-assets';

export async function loadEmbeddedAssets(): Promise<EmbeddedFunctionAssets | undefined> {
  try {
    // @ts-ignore 该模块仅在单文件打包时由 esbuild 插件提供
    const mod = await import('cloudbase-migration:embedded-assets');
    return mod.assets as EmbeddedFunctionAssets;
  } catch {
    return undefined;
  }
}
