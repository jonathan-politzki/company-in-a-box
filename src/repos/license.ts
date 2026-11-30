// What a project's licence lets a stranger do with it, as far as Pivot will
// decide on its own. Only licences known to allow selling a product or a
// service built on the code are "permissive". Everything else that is a
// licence is "restricted": a person reads it before anything is offered.
// This is a sorting rule, not legal advice.

import type { LicenseClass } from '../types';

/** SPDX ids, lower case, that allow commercial use, hosting and closed changes (MPL: see below). */
const PERMISSIVE = new Set(['mit', 'mit-0', 'apache-2.0', 'bsd-2-clause', 'bsd-3-clause', 'isc', '0bsd', 'unlicense', 'mpl-2.0']);

/**
 * Classify the licence id GitHub reports.
 *   null or empty            -> 'none': no licence, so no right to use the code at all.
 *   a known permissive id    -> 'permissive'.
 *   anything else            -> 'restricted': copyleft (GPL, AGPL, LGPL), source-available
 *                               (BUSL, SSPL, Elastic, Commons Clause), a custom licence
 *                               ("NOASSERTION", "other"), or an id this list does not know.
 * An unknown id is never permissive.
 */
export function classifyLicense(spdx: string | null | undefined): LicenseClass {
  const id = (spdx ?? '').trim().toLowerCase();
  if (!id || id === 'none') return 'none';
  return PERMISSIVE.has(id) ? 'permissive' : 'restricted';
}

const REQUIRES: Record<string, string> = {
  mit: 'Keep the copyright notice and the licence text in every copy or substantial part of the code. Nothing else is required; you may sell it, host it and keep your changes private.',
  'mit-0': 'No conditions. You may sell it, host it and keep your changes private.',
  'apache-2.0':
    'Keep the licence text and the copyright and NOTICE files, and state which files you changed. It grants a patent licence, which ends for anyone who sues over those patents. It gives no right to the project\'s name or logo. You may sell it, host it and keep your changes private.',
  'bsd-2-clause': 'Keep the copyright notice and the licence text in source and in the documentation of binaries. You may sell it, host it and keep your changes private.',
  'bsd-3-clause':
    'Keep the copyright notice and the licence text in source and in the documentation of binaries, and do not use the project\'s or its contributors\' names to promote your product without permission. You may sell it, host it and keep your changes private.',
  isc: 'Keep the copyright notice and the licence text in every copy. You may sell it, host it and keep your changes private.',
  '0bsd': 'No conditions. You may sell it, host it and keep your changes private.',
  unlicense: 'Public domain dedication with no conditions. You may sell it, host it and keep your changes private.',
  'mpl-2.0':
    'File-level copyleft: any file of the project that you change must stay under MPL-2.0 and its source must be made available to the people you distribute it to. Your own new files may be under any licence. You may sell it and host it.',
  'gpl-2.0': 'Copyleft: if you distribute the software or anything built from it, the whole work must be offered under the GPL with source. Running it as a hosted service is not distribution. A person must confirm the intended offering fits.',
  'gpl-3.0': 'Copyleft: if you distribute the software or anything built from it, the whole work must be offered under the GPL with source. Running it as a hosted service is not distribution. A person must confirm the intended offering fits.',
  'lgpl-2.1': 'Weak copyleft: changes to the library itself must be released under the LGPL; software that only links to it may stay closed if users can swap the library. A person must confirm the intended offering fits.',
  'lgpl-3.0': 'Weak copyleft: changes to the library itself must be released under the LGPL; software that only links to it may stay closed if users can swap the library. A person must confirm the intended offering fits.',
  'agpl-3.0': 'Network copyleft: anyone who uses your modified version over a network must be offered its complete source under the AGPL. A hosted service built on it has to publish its changes. A person must confirm the intended offering fits.',
  'busl-1.1': 'Source-available, not open source: production use is limited by the licensor\'s own terms (often "no competing hosted service") until a change date. Read the project\'s parameters; a hosted offering is commonly forbidden.',
  'sspl-1.0': 'Source-available: offering the software as a service requires releasing the source of the whole service stack. In practice a hosted offering needs a commercial licence from the owner.',
  'elastic-2.0': 'Source-available: you may not offer the software to others as a hosted or managed service. A hosted offering needs a commercial licence from the owner.',
};

/** What the licence requires, in plain words, for the common ones. Not legal advice. */
export function licenseRequirements(spdx: string | null | undefined): string {
  const id = (spdx ?? '').trim().toLowerCase().replace(/-(only|or-later)$/, '');
  if (!id || id === 'none') return 'No licence. The code is under its owner\'s copyright and nobody else has the right to use, change or offer it. Do not build on it without written permission from the owner.';
  return REQUIRES[id] ?? 'Pivot does not know this licence. Read it in full, and have a person confirm that the intended offering is allowed, before building on the project.';
}
