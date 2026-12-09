import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Read from disk: vitest serves a CSS import, raw or not, as an empty string.
const css = readFileSync(resolve(import.meta.dirname, 'app.css'), 'utf8');

/**
 * The compact rows' stylesheet rules (Issue #182, UX-25). jsdom does no layout, so this reads the rules
 * themselves; e2e/compact.spec.ts measures the rendered rows in a real browser at phone width.
 */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const found = [...css.matchAll(new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, 'g'))];
  expect(found, `one rule for ${selector}`).toHaveLength(1);
  return found[0]![1]!.replace(/\s+/g, ' ');
}

describe('compact rows: the stylesheet', () => {
  it('keeps a row on one line', () => {
    expect(rule('.row-line')).toMatch(/flex-wrap: nowrap;/);
    expect(rule('.row-line')).toMatch(/white-space: nowrap;/);
  });

  it('truncates the name with an ellipsis rather than widening or wrapping the row', () => {
    const title = rule('.row-title');
    expect(title).toMatch(/min-width: 0;/);
    expect(title).toMatch(/overflow: hidden;/);
    expect(title).toMatch(/text-overflow: ellipsis;/);
    expect(rule('.row-meta')).toMatch(/text-overflow: ellipsis;/);
  });

  it('puts further facts on one muted line at most', () => {
    const sub = rule('.row-sub');
    expect(sub).toMatch(/white-space: nowrap;/);
    expect(sub).toMatch(/overflow: hidden;/);
    expect(sub).toMatch(/text-overflow: ellipsis;/);
    expect(sub).toMatch(/color: var\(--text-muted\);/);
  });

  it('keeps the 44 px tap targets on the rows and menu items it tightens', () => {
    expect(rule('.conv')).toMatch(/min-height: var\(--tap-min\);/);
    expect(rule('.settings-menu-item')).toMatch(/min-height: var\(--tap-min\);/);
  });

  it('adds no colour of its own: only the existing role tokens', () => {
    const start = css.indexOf('/* Compact rows');
    expect(start).toBeGreaterThan(0);
    // Comments out first: an Issue number such as #182 is not a colour.
    const compact = css.slice(start).replace(/\/\*[\s\S]*?\*\//g, '');
    expect(compact).toMatch(/\.row-line/);
    expect(compact).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });
});

describe('fleet: the phone entry to the overview (stylesheet)', () => {
  it('is hidden from 900 px, where the overview is already beside the list, and not before', () => {
    expect(css).toMatch(/@media \(min-width: 900px\) \{ \.fleet-entry \{ display: none; \} \}/);
    expect(rule('.fleet-entry')).not.toMatch(/display/);
  });
});
