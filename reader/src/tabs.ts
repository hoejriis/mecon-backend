export interface TabDef {
  id: 'chats' | 'map' | 'settings';
  label: string;
  path: string;
  /** Honest placeholder copy: nothing here is simulated. */
  listTitle: string;
  emptyTitle: string;
  emptyBody: string;
  /**
   * Session capability that gates this tab's content, when there is one.
   * `devices` is no longer a tab capability: the Nodes tab is gone, and the
   * session's `devices` capability now gates the devices section in Settings.
   */
  capability?: 'messaging' | 'observations';
}

/**
 * The bottom bar (Issue #182, decided 29 November 2026): Chats, Map, Fleet, Settings. Nodes is
 * replaced by Fleet, and the account's own devices are in Settings; Tools is removed.
 *
 * Fleet is for Fleet Owners and Instance Admins only, and the Reader API session carries no role
 * yet. Until a published contract says who may see it, Fleet is not shown to anyone: showing it
 * from a guess would put a management destination in front of an ordinary Device User.
 */
export const TABS: readonly TabDef[] = [
  {
    id: 'chats',
    capability: 'messaging',
    label: 'Chats',
    path: '/chats',
    listTitle: 'Conversations',
    emptyTitle: 'No conversations yet',
    emptyBody: 'Conversations will appear here once messaging is available for your account.',
  },
  {
    id: 'map',
    capability: 'observations',
    label: 'Map',
    path: '/map',
    listTitle: 'Map',
    emptyTitle: 'Map unavailable',
    emptyBody: 'Observer locations will be shown here once connected to a Backend that authorizes them.',
  },
  {
    id: 'settings',
    label: 'Settings',
    path: '/settings',
    listTitle: 'Settings',
    emptyTitle: 'Account',
    emptyBody: '',
  },
];
