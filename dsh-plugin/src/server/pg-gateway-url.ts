/**
 * CloudBase data-plane gateway origin for PG storage uploads and signed URLs.
 *
 * - intl:  https://{envId}.api.intl.tcloudbasegateway.com
 * - other: https://{envId}.api.tcloudbasegateway.com
 *
 * Site comes from the explicit argument or TCB_SITE. Region alone is not
 * enough to choose the intl host.
 */
export function pgStorageGatewayBaseUrl(envId: string, site?: string): string {
  const resolved = (site ?? process.env.TCB_SITE ?? "").trim().toLowerCase();
  const host =
    resolved === "intl"
      ? `${envId}.api.intl.tcloudbasegateway.com`
      : `${envId}.api.tcloudbasegateway.com`;
  return `https://${host}`;
}
