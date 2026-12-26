import type {
  InputOverrides,
  ModuleName,
  ResolvedConfig,
  RoleStrategy,
  SourceConfig,
  TargetProbeContext,
} from '../types.ts';
import type { SchemaPlan } from '../schema/introspect.ts';

export type TargetAuthMethod = 'apiKey' | 'aksk' | 'cli' | 'none';

export interface ModuleCapability {
  executable: boolean;
  channel?: string;
  reason?: string;
}

export interface SourceProbeMeta {
  kind: 'http-api' | 'postgres';
  serverVersion?: string;
  serverVersionNum?: number;
  database?: string;
  currentUser?: string;
  inRecovery?: boolean;
  detectedFlavor?: string;
  totalBytes?: number;
  largestTable?: { schema: string; name: string; bytes: number; estRows: number };
  recommendedTransport?: 'copy' | 'dts' | 'sql-api';
  warnings?: string[];
}

export interface SourceProbeResult {
  checked: boolean;
  ok: boolean;
  error?: string;
  meta?: SourceProbeMeta;
}

export interface IntrospectProfile {
  /** Schemas excluded before user includeSchemas/excludeSchemas (replaces hardcoded PLATFORM_SCHEMAS). */
  ignoredSchemas: ReadonlySet<string>;
  /** Optional predicate for dynamic vendor-internal schema prefixes (e.g. _timescaledb_*). */
  isIgnoredSchema?: (schema: string) => boolean;
  /** Target-reserved schemas that trigger collision checks if selected from source. */
  reservedTargetSchemas?: ReadonlySet<string>;
  /** Rewrite auth.uid() -> auth.uid()::uuid; 'auto' defers to targetProbe when available. */
  rewriteAuthUid: boolean | 'auto';
  /** Skip FK referencing auth.users(uuid); 'auto' defers to targetProbe when available. */
  skipAuthUsersUuidFk: boolean | 'auto';
  /** Inspect Supabase-specific objects (supabase_realtime publication, supabase_functions.hooks, pg_graphql). */
  inspectSupabaseObjects: boolean;
  /** Handling strategy for non-standard roles in pg_policies and GRANTs. */
  roleStrategy: RoleStrategy;
  /** Explicit source-role -> target-role mapping used when roleStrategy is 'map'. */
  roleMap?: Record<string, string>;
  /** Built-in target roles allowed without explicit mapping. */
  allowedTargetRoles?: ReadonlySet<string>;
  /** Vendor-internal extensions ignored as informational rather than blocking gaps. */
  ignoredVendorExtensions?: ReadonlySet<string>;
}

export interface LoadPlanOptions {
  targetProbe?: TargetProbeContext;
  profile?: IntrospectProfile;
}

export interface SourceProbeOptions {
  modules?: ModuleName[];
}

export interface SourceResolveContext {
  /** Raw source object from YAML; fields are parsed by the provider. */
  rawSource: Record<string, unknown>;
  /** Raw modules object from YAML (providers may read module fields such as functions.sourceDir). */
  rawModules: Record<string, any>;
  baseDir: string;
  overrides: InputOverrides;
}

/**
 * Source provider extension contract.
 * Core depends only on this interface for config resolution, source preflight,
 * capability derivation, introspection profile, and schema plan loading.
 */
export interface SourceProvider {
  /** Canonical provider identifier matching source.provider. */
  name: string;
  /** Optional aliases normalized to this provider. */
  aliases?: readonly string[];
  description?: string;
  /** Modules disabled by default unless explicitly enabled in YAML. */
  defaultDisabledModules?: readonly ModuleName[];
  /** Parse and validate provider-specific source configuration. */
  resolveSource(ctx: SourceResolveContext): SourceConfig;
  /** Optional source connectivity / credential probe. */
  probeSource?(cfg: ResolvedConfig, options?: SourceProbeOptions): Promise<SourceProbeResult>;
  /** Declare module executability and default execution channels for this provider. */
  deriveCapabilities(
    cfg: ResolvedConfig,
    authMethod: TargetAuthMethod,
    options?: { targetDbUnavailable?: boolean },
  ): Record<ModuleName, ModuleCapability>;
  /** Return the provider's schema introspection profile. */
  getIntrospectProfile?(cfg: ResolvedConfig): IntrospectProfile;
  /** Introspect source schema and build a migration plan. */
  loadPlan?(cfg: ResolvedConfig, options?: LoadPlanOptions): Promise<SchemaPlan>;
}
