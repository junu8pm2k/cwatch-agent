import assert from 'node:assert/strict';
import { formatCheckedAtLocal, utcInstantFromDate } from '../.agents/skills/verify-cwatch/scripts/checked-at.ts';
import { check } from './harness.ts';

check('contract', 'doctor local stamp is the same instant as the UTC stamp and names the machine zone', () => {
  const instant = new Date('2026-12-10T02:46:13.169Z');
  const utc = utcInstantFromDate(instant);
  assert.equal(utc, '2026-12-10T02:46:13.169Z');

  const local = formatCheckedAtLocal(instant);
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2})(?: (.*))?$/.exec(local);
  assert.ok(match, `local stamp has no numeric offset: ${local}`);
  assert.equal(new Date(match[1]).toISOString(), instant.toISOString());

  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (zone) assert.equal(match[2], zone);
  else assert.equal(match[2], undefined);
});
