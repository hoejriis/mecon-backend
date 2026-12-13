// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCsp, cspOriginsOf, ENDPOINT_ORIGINS_ENV, parseEndpointOrigins } from './csp';

const READER = resolve(import.meta.dirname, '../..');
const caddy = readFileSync(resolve(READER, '../deploy/reader-headers.caddy'), 'utf8');
// The policy of every single-origin deployment before endpoint discovery, written out so it cannot move by accident.
const TODAY = "default-src 'self'; img-src 'self' data:; connect-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

describe('the Content-Security-Policy', () => {
  it("unconfigured, is exactly today's policy", () => {
    expect(buildCsp()).toBe(TODAY);
    expect(buildCsp([])).toBe(TODAY);
    expect(parseEndpointOrigins(undefined)).toEqual([]);
    expect(parseEndpointOrigins('')).toEqual([]);
    expect(parseEndpointOrigins('   ')).toEqual([]);
  });

  it('configured, names exactly the configured origins in connect-src, frame-src and frame-ancestors and nowhere else', () => {
    const csp = buildCsp(['https://cloud.example.test', 'https://proxy.example.test:8443']);
    const d = Object.fromEntries(csp.split('; ').map((x) => [x.split(' ')[0]!, x.split(' ').slice(1)]));
    expect(d['connect-src']).toEqual(["'self'", 'https://cloud.example.test', 'https://proxy.example.test:8443']);
    expect(d['frame-src']).toEqual(['https://cloud.example.test', 'https://proxy.example.test:8443']);
    expect(d['frame-ancestors']).toEqual(['https://cloud.example.test', 'https://proxy.example.test:8443']);
    for (const k of ['default-src', 'img-src', 'style-src', 'script-src', 'base-uri', 'form-action']) expect(d[k]!.join(' ')).not.toMatch(/example\.test/);
    expect(csp).not.toMatch(/https:(?!\/\/)|\*|http:/);
    expect(d['frame-ancestors']).not.toContain("'none'");
  });

  it('refuses anything that is not a plain https origin: a scheme, a wildcard, http, a path, a list separator', () => {
    for (const bad of ['https:', 'https://*.example.test', '*', 'http://a.example.test', 'https://a.example.test/x', 'https://a.example.test;', "https://a.example.test 'unsafe-inline'", 'https://A.example.test', 'https://u@a.example.test', 'ws://a.example.test', 'data:']) {
      expect(() => parseEndpointOrigins(bad), bad).toThrow();
      expect(() => buildCsp(bad.split(' ')), bad).toThrow();
    }
  });

  it('never takes the origin of a local endpoint or one with a pinned key', () => {
    const e = (id: string, kind: 'local' | 'cloud' | 'proxy', origin: string, tls: { mode: 'public_ca' } | { mode: 'pinned_spki'; pins: string[] }) => ({ id, kind, origin, tls });
    const got = cspOriginsOf([
      e('a', 'local', 'https://local.example.test', { mode: 'public_ca' }),
      e('b', 'cloud', 'https://cloud.example.test', { mode: 'public_ca' }),
      e('c', 'proxy', 'https://proxy.example.test', { mode: 'public_ca' }),
      e('d', 'proxy', 'https://pinned.example.test', { mode: 'pinned_spki', pins: ['x'] }),
      e('f', 'cloud', 'https://cloud.example.test', { mode: 'public_ca' }),
    ]);
    expect(got).toEqual(['https://cloud.example.test', 'https://proxy.example.test']);
  });
});

describe('the Caddy file and the Vite preview policy cannot drift', () => {
  const policies = [...caddy.matchAll(/header (@\w+) Content-Security-Policy "([^"]+)"/g)].map((m) => ({ matcher: m[1]!, value: m[2]! }));
  const placeholder = '{$' + ENDPOINT_ORIGINS_ENV + '}';

  it('the Caddy file has the strict policy and the configured one, each for its own matcher', () => {
    expect(policies.map((p) => p.matcher)).toEqual(['@strict_csp', '@endpoint_origins']);
  });

  it("the strict Caddy policy is the builder's unconfigured policy", () => {
    expect(policies[0]!.value).toBe(buildCsp());
  });

  it("the configured Caddy policy is the builder's policy for the same origins", () => {
    const list = ['https://cloud.example.test', 'https://proxy.example.test:8443'];
    expect(policies[1]!.value.split(placeholder).length - 1).toBe(3);
    expect(policies[1]!.value.split(placeholder).join(list.join(' '))).toBe(buildCsp(list));
  });

  it('the matchers are one condition and its negation, so exactly one policy applies, and the condition admits plain https origins only', () => {
    const strict = /@strict_csp not (expression "[^\n]+")\n/.exec(caddy)![1]!;
    const widened = /@endpoint_origins (expression "[^\n]+")\n/.exec(caddy)![1]!;
    expect(strict).toBe(widened);
    expect(widened).toContain('{$' + ENDPOINT_ORIGINS_ENV + ':}');
    const re = new RegExp(/matches\('(.+)'\)"/.exec(widened)![1]!);
    for (const ok of ['https://a.example.test', 'https://a.example.test:8443 https://b.example.test']) expect(re.test(ok), ok).toBe(true);
    for (const bad of ['', 'https:', 'https://*.example.test', 'http://a.example.test', 'https://a.example.test;x', 'https://a.example.test https:', "https://a.example.test 'unsafe-inline'", 'https://a.example.test/x']) expect(re.test(bad), bad).toBe(false);
  });

  it('vite preview takes its policy from the same builder and the same environment variable, with no policy text of its own', () => {
    const vite = readFileSync(resolve(READER, 'vite.config.ts'), 'utf8');
    expect(vite).toContain("from './src/discovery/csp.ts'");
    expect(vite).toContain('buildCsp(parseEndpointOrigins(process.env[ENDPOINT_ORIGINS_ENV]))');
    expect(vite).not.toMatch(/default-src|connect-src|frame-ancestors/);
    expect(vite).toMatch(/preview: \{ headers: \{ 'Content-Security-Policy': CSP \} \}/);
  });
});
