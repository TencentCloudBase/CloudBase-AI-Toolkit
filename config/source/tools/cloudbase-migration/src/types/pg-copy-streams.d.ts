declare module 'pg-copy-streams' {
  export function from(text: string, options?: Record<string, unknown>): any;
  export function to(text: string, options?: Record<string, unknown>): any;
  const _default: { from: typeof from; to: typeof to };
  export default _default;
}
