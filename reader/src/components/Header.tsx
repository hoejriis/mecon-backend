import type { ReactNode } from 'react';

/** The brand lockup, and on signed-in screens the connectivity (Issue #182). */
export function Header({ children }: { children?: ReactNode }) {
  return (
    <header className="app-header">
      <picture>
        <source srcSet="/brand/lockup-dark.svg" media="(prefers-color-scheme: dark)" />
        <img className="lockup" src="/brand/lockup-light.svg" alt="MeshContinuum (MECON)" height="32" />
      </picture>
      <span className="app-name">Reader</span>
      {children}
    </header>
  );
}
