import { lazy, Suspense, useEffect, useState } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './auth/AuthContext';
import { DeviceProvider } from './device/DeviceContext';
import { Connectivity } from './components/Connectivity';
import { HandoffNotice } from './discovery/HandoffNotice';
import { BUILD_COMMIT } from './buildInfo';
import { Header } from './components/Header';
import { LoginScreen } from './components/LoginScreen';
import { TabBar } from './components/TabBar';
import { OfflineScreen } from './offline/OfflineScreen';
import { OfflineSync } from './offline/OfflineSync';
import { useOffline } from './offline/OfflineContext';
import { MessagingProvider } from './messaging/MessagingContext';
import { ChatsRoutes } from './routes/ChatsPage';
import { ChannelsPage } from './routes/ChannelsPage';
import { ContactsPage } from './routes/ContactsPage';
import { Loading } from './components/States';
import { SkipLink } from './components/SkipLink';
import { TabPage } from './routes/TabPage';
import { SettingsRoutes } from './routes/SettingsPage';
import { FleetRoutes } from './routes/FleetPage';
import { runStaleShellCheck } from './staleShell';
import { collectBlockers } from './update/guards';
import { startUpdates } from './update/register';
import { UpdateBanner } from './update/UpdateBanner';
import type { UpdateController } from './update/updateController';
import { TABS, visibleTabs } from './tabs';

// Dev-only BLE harness. `import.meta.env.DEV` is a build-time constant, so a
// production build drops this import and the whole BLE module graph with it.
// Read-only BLE probe (/probe/ble): its own lazy chunk, so the main bundle stays BLE-free.
const BleProbePage = lazy(() => import('./ble/probe/BleProbePage'));
// Read-only USB probe (/probe/usb): its own lazy chunk; Web Serial code stays out of the main bundle.
const UsbProbePage = lazy(() => import('./device/probe/UsbProbePage'));

const UsbDevPage = import.meta.env.DEV ? lazy(() => import('./device/UsbDevPage')) : null;
const BleDevPage = import.meta.env.DEV ? lazy(() => import('./ble/BleDevPage')) : null;
const BleSessionDevPage = import.meta.env.DEV ? lazy(() => import('./ble/BleSessionDevPage')) : null;

export function Shell() {
  const { session } = useAuth();
  return (
    <div className="shell">
      <SkipLink />
      <Header>
        <Connectivity />
      </Header>
      <main className="content" id="main" tabIndex={-1}>
        <MessagingProvider>
        <OfflineSync />
        <Routes>
          <Route path="/chats/contacts" element={<ContactsPage />} />
          <Route path="/chats/channels" element={<ChannelsPage />} />
          <Route path="/chats/*" element={<ChatsRoutes />} />
          <Route path="/" element={<Navigate to={TABS[0]!.path} replace />} />
          {/* Retired tabs (decided 29 November 2026): the account's devices moved to Settings; Tools had no function. */}
          <Route path="/nodes" element={<Navigate to="/settings/devices" replace />} />
          <Route path="/tools" element={<Navigate to={TABS[0]!.path} replace />} />
          {BleDevPage && (
            <Route
              path="/dev/ble"
              element={
                <Suspense fallback={null}>
                  <BleDevPage />
                </Suspense>
              }
            />
          )}
          {BleSessionDevPage && (
            <Route
              path="/dev/ble-session"
              element={
                <Suspense fallback={null}>
                  <BleSessionDevPage />
                </Suspense>
              }
            />
          )}
          {UsbDevPage && (
            <Route
              path="/dev/usb"
              element={
                <Suspense fallback={null}>
                  <UsbDevPage />
                </Suspense>
              }
            />
          )}
          {/* Fleet is routed for every session: one that does not show the tab is refused there, not sent elsewhere. */}
          <Route path="/fleet/*" element={<FleetRoutes />} />
          <Route path="/settings/*" element={<SettingsRoutes />} />
          {/* A tab the session does not show has no route either: its path falls to the default. */}
          {visibleTabs(session?.capabilities).filter((t) => t.id !== 'chats' && t.id !== 'fleet' && t.id !== 'settings').map((tab) => (
            <Route key={tab.id} path={tab.path} element={<TabPage tab={tab} />} />
          ))}
          <Route path="*" element={<Navigate to={TABS[0]!.path} replace />} />
        </Routes>
        </MessagingProvider>
      </main>
      <TabBar />
    </div>
  );
}

export function App() {
  const [updates, setUpdates] = useState<UpdateController | null>(null);
  useEffect(() => {
    void startUpdates(BUILD_COMMIT).then((c) => {
      setUpdates(c);
      // A stale shell repairs itself only when nothing can be lost; otherwise the update banner asks.
      return runStaleShellCheck(BUILD_COMMIT, {
        getBlockers: collectBlockers,
        onBlocked: () => c?.noteStaleBlocked(),
        activateWaiting: () => c?.activateWaiting() ?? false,
      });
    });
  }, []);

  // The probe uses no Backend, so it is reachable before sign-in.
  return (
    <DeviceProvider>
    <UpdateBanner controller={updates} />
    <HandoffNotice />
    <Routes>
      <Route
        path="/probe/ble"
        element={
          <Suspense fallback={<Loading />}>
            <BleProbePage />
          </Suspense>
        }
      />
      <Route
        path="/probe/usb"
        element={
          <Suspense fallback={<Loading />}>
            <UsbProbePage />
          </Suspense>
        }
      />
      <Route path="*" element={<AuthGate />} />
    </Routes>
    </DeviceProvider>
  );
}

function AuthGate() {
  const { status, loginPhase } = useAuth();
  const off = useOffline();
  // The Backend cannot be reached and no session could be loaded: if this device has an offline
  // cache, offer it (locked: unlock form only). A reachable Backend that says "signed out" gets the login screen.
  const unreachable = status === 'signedOut' && (loginPhase === 'error' || !navigator.onLine);
  // Offline at start with a cache on this device: show it at once instead of waiting on the session read.
  const offlineAtStart = status === 'loading' && !navigator.onLine;
  if ((unreachable || offlineAtStart) && off.profiles.length > 0) return <OfflineScreen />;
  if (status === 'loading') {
    return (
      <div className="shell">
        <SkipLink />
        <Header />
        <main className="content" id="main" tabIndex={-1}>
          <div className="pane"><Loading /></div>
        </main>
      </div>
    );
  }
  if (status === 'signedOut') return <LoginScreen />;
  return <Shell />;
}
