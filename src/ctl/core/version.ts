/** An exact release version, `x.y.z`, as n8n, qdrant and n8c publish them. */
export type Version3 = [number, number, number];

/** The rule for an exact version in the config and on the command line. */
export const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

/** "2.49.9" -> [2, 49, 9]; null for anything else (no "v", no pre-release, no spaces). */
export function parseVersion(text: string): Version3 | null {
  if (!EXACT_VERSION.test(text)) return null;
  const [a, b, c] = text.split(".").map(Number);
  return [a, b, c];
}

/** Below 0 when `a` is older than `b`, 0 when equal, above 0 when newer. */
export function compareVersions(a: Version3, b: Version3): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
