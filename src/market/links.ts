// The URLs Company in a Box hands out. src/public.ts serves them.
import { config } from '../core/config';

/** The landing page itself. */
export const pageUrl = (slug: string, base = config.publicBaseUrl): string => `${base}/p/${slug}`;

/**
 * The link to put in an outreach email. It records a link_click for the
 * message (and so its variant and prospect), then redirects to the page.
 */
export const trackedUrl = (messageId: string, base = config.publicBaseUrl): string => `${base}/r/${messageId}`;
