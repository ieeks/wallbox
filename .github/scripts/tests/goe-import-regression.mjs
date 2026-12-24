import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceImportState, chooseSessionEnergy, completionForRetry, meterSessionKey, resolveSessionEnd,
} from '../../../src/goe-import-state.js';
import '../../../src/charge-sync.js';

const serial = 'test-serial';
const totalWh = 1859784;
const wh = 78084.23330755427;
const observation = '2026-12-24T07:57:02.955Z';
const rbt = 80723630;
const lccfc = -3451869;
const expectedEnd = '2026-12-23T08:34:07.456Z';
const boot = Date.parse(observation) - rbt;

test('Ladeende vor Reboot: bestätigte Logwerte mit und ohne tab', () => {
  for (const tab of [null, 0, boot, String(boot)]) {
    const end = resolveSessionEnd({ rbt, lccfc, tab, observedAt: observation, hasMeterKey: true });
    assert.equal(end?.toISOString(), expectedEnd);
  }
  const end = resolveSessionEnd({
    rbt, lccfc, tab: boot, observedAt: new Date(Date.parse(observation) + 30000).toISOString(),
    hasMeterKey: true,
  });
  assert.equal(end?.toISOString(), expectedEnd);
});

test('Nachholimport nach bereits zurückgesetztem Zustand; nächster Poll, keine Duplikate oder Reimporte gelöschter Ladungen', () => {
  const prior = advanceImportState(null, { serial, car: 1, totalWh, observedAt: observation }).state;
  const nextAt = new Date(Date.parse(observation) + 15 * 60000).toISOString();
  const next = advanceImportState(prior, { serial, car: 1, totalWh, observedAt: nextAt });
  assert.equal(next.completed, null);
  const completed = completionForRetry(prior, next.completed, serial, totalWh);
  const energy = chooseSessionEnergy(completed, wh);
  assert.equal(energy.source, 'wh-fallback');
  const end = resolveSessionEnd({ rbt: rbt + 15 * 60000, lccfc, tab: boot,
    observedAt: nextAt, hasMeterKey: true });
  assert.equal(end?.toISOString(), expectedEnd);
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  });
  const [date, time] = formatter.format(end).split(' ');
  const entry = {
    id: 'goe-test-serial-' + totalWh, sessionKey: meterSessionKey(serial, totalWh),
    date, time, sessionDate: date, sessionTime: time, kwh: Math.round(energy.energyWh) / 1000,
  };
  assert.deepEqual([date, time, entry.kwh], ['2026-12-23', '09:34', 78.084]);
  const first = globalThis.ChargeSync.importSession({ charges: [] }, [], entry);
  assert.equal(first.imported, true);
  assert.equal(first.charges.length, 1);
  const again = globalThis.ChargeSync.importSession({ charges: first.charges }, [], entry);
  assert.equal(again.imported, false);
  assert.equal(again.charges.length, 1);
  const deleted = globalThis.ChargeSync.importSession({ charges: [] }, [globalThis.ChargeSync.deletionMarker(entry)], entry);
  assert.equal(deleted.imported, false);
  assert.equal(deleted.charges.length, 0);
});

test('Normales Ladeende nach Boot weiterhin möglich; fehlende oder unplausible Zeitwerte ablehnen', () => {
  const input = { rbt, lccfc: rbt - 600000, tab: boot, observedAt: observation, hasMeterKey: true };
  assert.equal(resolveSessionEnd(input)?.toISOString(), '2026-12-24T07:47:02.955Z');
  for (const patch of [
    { lccfc: null }, { lccfc: 0 }, { lccfc: rbt + 1 }, { rbt: -1 }, { rbt: null },
    { lccfc: NaN }, { lccfc: -1e15 }, { lccfc, hasMeterKey: false },
    { tab: boot - 3600000 }, { observedAt: 'invalid' },
  ]) assert.equal(resolveSessionEnd({ ...input, ...patch }), null);
});

test('Ein später gültiges Ladeende nutzt vorgemerktes eto-Delta nur für denselben Key', () => {
  const pending = { startEto: totalWh - 78000, endEto: totalWh, energyWh: 78000 };
  const prior = { serial, pendingCompleted: pending };
  assert.deepEqual(completionForRetry(prior, null, serial, totalWh), pending);
  assert.equal(chooseSessionEnergy(completionForRetry(prior, null, serial, totalWh), wh).source, 'eto-delta');
  assert.equal(completionForRetry(prior, null, serial, totalWh + 1), null);
  assert.equal(completionForRetry(prior, null, 'other-device', totalWh), null);
  assert.equal(completionForRetry({ serial, pendingCompleted: { ...pending, energyWh: 1 } }, null, serial, totalWh), null);
  const newCompletion = { startEto: totalWh, endEto: totalWh + 2000, energyWh: 2000 };
  assert.deepEqual(completionForRetry(prior, newCompletion, serial, totalWh + 2000), newCompletion);
});
