import type { Client } from '../client';
import * as account from './account';
import * as dashboards from './dashboards';
import * as monitoring from './monitoring';

/** One recording file per suite. Each suite works in a workspace of its own. */
export const suites = { ...monitoring, ...dashboards, ...account } as unknown as Record<string, (t: Client) => Promise<void>>;
