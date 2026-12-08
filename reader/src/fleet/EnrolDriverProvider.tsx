import { useContext, useEffect, useState, type ReactNode } from 'react';
import { EnrolDriverContext, type EnrolDriver } from './enrol';

/**
 * Provides the USB enrolment driver to Add Device. The device layer is a lazy chunk: it is fetched
 * when the Fleet workspace is shown, never for a browser that does not have Web Serial, and nothing
 * connects until the person presses a connect button (the chooser needs that press). Until the chunk
 * is here, or without Web Serial, there is no driver and Add Device offers no connection.
 */
export function EnrolDriverProvider({ children }: { children: ReactNode }) {
  const outer = useContext(EnrolDriverContext);
  const [driver, setDriver] = useState<EnrolDriver | null>(null);
  useEffect(() => {
    if (outer) return; // a test or host that supplies its own driver
    if (typeof navigator === 'undefined' || !('serial' in navigator)) return;
    let live = true;
    void import('../device/enrolDriver').then(
      (m) => live && setDriver(m.createUsbEnrolDriver()),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [outer]);
  if (outer) return <>{children}</>;
  return <EnrolDriverContext.Provider value={driver}>{children}</EnrolDriverContext.Provider>;
}
