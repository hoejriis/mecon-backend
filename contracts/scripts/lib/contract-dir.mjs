import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** Whether `id` (such as `federation/v1`) names a contract under `root`: a live one, or one in contracts/archive. */
export const isContract = (id, root = '.') => existsSync(join(root, id)) || existsSync(join(root, 'archive', id));
