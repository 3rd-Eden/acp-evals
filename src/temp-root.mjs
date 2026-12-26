import { resolveSecureTempRoot } from '@openclaw/fs-safe/secure-temp-root';

// Resolution can create the directory. Keep planning and offline replay side-effect free.
export const sessionRoot = resolveSecureTempRoot.bind(null, { fallbackPrefix: 'acp-evals' });
