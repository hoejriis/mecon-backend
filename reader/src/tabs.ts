export interface TabDef {
  id: 'chats' | 'map' | 'fleet' | 'settings';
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
  /**
   * Session roles that show this tab: it is in the bar only when one of these session capabilities is
   * `available`. Advisory, as the contract says: showing a tab grants nothing, and the server
   * authorizes every operation as before.
   */
  roles?: readonly ('fleet' | 'admin')[];
}

/**
 * The bottom bar (decided 29 November 2026): Chats, Map, Fleet, Settings. Nodes is
 * replaced by Fleet, and the account's own devices are in Settings; Tools is removed.
 *
 * Fleet is for Fleet Owners and Instance Admins only. It shows when the session's `fleet` (the
 * account owns a fleet) or `admin` (an enabled Instance Admin) capability is `available`; a Backend
 * that does not send them shows it to nobody. That is advisory: it grants nothing.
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
    id: 'fleet',
    roles: ['fleet', 'admin'],
    label: 'Fleet',
    path: '/fleet',
    listTitle: 'Fleet',
    // Not shown: the Fleet workspace has its own routes (FleetPage).
    emptyTitle: 'Fleet',
    emptyBody: '',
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

/** The tabs this session shows: a tab with `roles` only when one of them is `available`. */
export function visibleTabs(capabilities: Readonly<Record<string, string | undefined>> | null | undefined): TabDef[] {
  return TABS.filter((t) => !t.roles || hasRole(capabilities, t.roles));
}

/** The one role rule: some of these session capabilities is `available`. Advisory; the server authorizes. */
export function hasRole(
  capabilities: Readonly<Record<string, string | undefined>> | null | undefined,
  roles: readonly ('fleet' | 'admin')[],
): boolean {
  return roles.some((r) => capabilities?.[r] === 'available');
}
