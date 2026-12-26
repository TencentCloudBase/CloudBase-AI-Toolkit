import { supabaseProvider } from './supabase.ts';
import type { SourceProvider } from './types.ts';

export const DEFAULT_SOURCE_PROVIDER = 'supabase';

const registry = new Map<string, SourceProvider>();
const aliasToCanonical = new Map<string, string>();

export function registerSourceProvider(provider: SourceProvider): void {
  const canonical = provider.name.trim().toLowerCase();
  registry.set(canonical, provider);
  aliasToCanonical.set(canonical, canonical);
  for (const alias of provider.aliases ?? []) {
    const normalized = alias.trim().toLowerCase();
    if (normalized) {
      aliasToCanonical.set(normalized, canonical);
    }
  }
}

export function getSourceProvider(name?: string): SourceProvider {
  const raw = (name || DEFAULT_SOURCE_PROVIDER).trim();
  const normalized = raw.toLowerCase();
  const canonical = aliasToCanonical.get(normalized) ?? normalized;
  const provider = registry.get(canonical);
  if (!provider) {
    throw new Error(
      `不支持的源提供商 source.provider=${raw}（可用：${[...registry.keys()].join(', ')}）`,
    );
  }
  return provider;
}

export function unregisterSourceProvider(name: string): void {
  const canonical = name.trim().toLowerCase();
  registry.delete(canonical);
  for (const [alias, target] of aliasToCanonical.entries()) {
    if (target === canonical) {
      aliasToCanonical.delete(alias);
    }
  }
}

export function listSourceProviders(): SourceProvider[] {
  return [...registry.values()];
}

registerSourceProvider(supabaseProvider);
