/** X-App-Version (sos-relay-PRD.md §18.10): recorded for diagnostics, never enforced. */

/** The header value is informational only and must never affect request handling. */
export function sanitizeAppVersion(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) return null;
  return [...raw]
    .filter((char) => {
      const code = char.charCodeAt(0);
      return !(code <= 0x1f || code === 0x7f);
    })
    .join('')
    .slice(0, 64);
}
