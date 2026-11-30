import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyLicense, licenseRequirements } from './license';

test('the common open licences are permissive, in any letter case', () => {
  for (const id of ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', '0BSD', 'Unlicense', 'MPL-2.0', 'mit', ' apache-2.0 ']) {
    assert.equal(classifyLicense(id), 'permissive', id);
  }
});

test('copyleft, source-available and custom licences are restricted', () => {
  for (const id of ['GPL-2.0', 'GPL-3.0', 'GPL-3.0-only', 'AGPL-3.0', 'AGPL-3.0-or-later', 'LGPL-2.1', 'LGPL-3.0', 'BUSL-1.1', 'SSPL-1.0', 'Elastic-2.0', 'NOASSERTION', 'other', 'Commons-Clause']) {
    assert.equal(classifyLicense(id), 'restricted', id);
  }
});

test('an id nobody has heard of is restricted, never permissive', () => {
  assert.equal(classifyLicense('Totally-Free-1.0'), 'restricted');
  assert.equal(classifyLicense('MIT-but-not-really'), 'restricted');
  assert.equal(classifyLicense('CC-BY-4.0'), 'restricted');
});

test('no licence is none', () => {
  assert.equal(classifyLicense(null), 'none');
  assert.equal(classifyLicense(undefined), 'none');
  assert.equal(classifyLicense('  '), 'none');
});

test('the requirements are stated for the common licences, MPL names its file-level terms, and an unknown one sends a person to read it', () => {
  assert.match(licenseRequirements('MIT'), /copyright notice/);
  assert.match(licenseRequirements('Apache-2.0'), /NOTICE/);
  assert.match(licenseRequirements('MPL-2.0'), /File-level copyleft/);
  assert.match(licenseRequirements('AGPL-3.0-or-later'), /over a network/);
  assert.match(licenseRequirements('Elastic-2.0'), /may not offer the software to others as a hosted/);
  assert.match(licenseRequirements('Weird-1.0'), /does not know this licence/);
  assert.match(licenseRequirements(null), /No licence/);
});
