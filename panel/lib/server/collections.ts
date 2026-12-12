// The panel's collection names, from the one list (db/panel-collections.json).
import list from 'ottis/db/panel-collections.json' with { type: 'json' };
import toolsList from 'ottis/db/tools-collections.json' with { type: 'json' };

export interface PanelCollections {
  betterAuth: {
    user: string;
    session: string;
    account: string;
    verification: string;
    twoFactor: string;
    apikey: string;
    rateLimit: string;
  };
  panel: { audit: string; alerts: string; stepUp: string; proposals: string; proposalAttempts: string; presence: string };
}

export const COLLECTIONS: PanelCollections = Object.freeze({
  betterAuth: Object.freeze({ ...list.betterAuth }),
  panel: Object.freeze({ ...list.panel }),
});

/** Every name in the list, Better Auth's first. */
export const ALL_PANEL_COLLECTIONS: readonly string[] = Object.freeze([
  ...Object.values(COLLECTIONS.betterAuth),
  ...Object.values(COLLECTIONS.panel),
]);

/** The policy collections (docs/phase-1.md): the panel only reads them. */
export const POLICY_COLLECTIONS = Object.freeze(['chats', 'persons', 'sessions', 'routes', 'rules', 'grants', 'relays', 'settings'] as const);
export type PolicyCollection = (typeof POLICY_COLLECTIONS)[number];

/** The policy version document's collection (docs/phase-2.md, section 7): the panel only reads it. */
export const POLICY_META = 'policy_meta';
/** The exactly-once record of applied proposals (written by the policy writer only): the panel only reads it. */
export const POLICY_APPLIED = 'policy_applied';

/** The tools service's collections the panel touches (docs/phase-2b.md §14, role ottisPanel). */
export const TOOLS_COLLECTIONS = Object.freeze({
  talk: toolsList.tools.talk,
  approvals: toolsList.tools.approvals,
  state: toolsList.tools.state,
});
