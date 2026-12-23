import { supabaseProvider } from './supabase.ts';
import type { SourceProvider } from './types.ts';

export const DEFAULT_SOURCE_PROVIDER = 'supabase';

const registry = new Map<string, SourceProvider>();

export function registerSourceProvider(provider: SourceProvider): void {
  registry.set(provider.name, provider);
}

export function getSourceProvider(name?: string): SourceProvider {
  const key = name || DEFAULT_SOURCE_PROVIDER;
  const provider = registry.get(key);
  if (!provider) {
    throw new Error(
      `不支持的源提供商 source.provider=${key}（可用：${[...registry.keys()].join(', ')}）`,
    );
  }
  return provider;
}

export function listSourceProviders(): SourceProvider[] {
  return [...registry.values()];
}

registerSourceProvider(supabaseProvider);
