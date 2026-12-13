/**
 * RFC 8785 (JSON Canonicalization Scheme) for the documents of the endpoint-discovery contract: objects, arrays,
 * strings, integers and booleans. Keys are sorted by UTF-16 code unit, there is no white space, and strings and
 * numbers are written as ECMAScript's JSON.stringify writes them, which is what RFC 8785 specifies.
 */
export function jcs(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('jcs: not a finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(jcs).join(',')}]`;
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(o[k])}`).join(',')}}`;
  }
  throw new Error('jcs: unsupported value');
}

/** The text a signature covers: the canonical form of the document without its `signature` field. */
export function signedText(doc: Record<string, unknown>): string {
  const rest = { ...doc };
  delete rest.signature;
  return jcs(rest);
}
