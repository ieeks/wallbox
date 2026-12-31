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

// Exercise the actual workflow entry point with isolated SDK and API doubles.
import { registerHooks } from 'node:module';
test('Polling, Wiederanlauf und Nachtrag mit Firestore-Double', async t => {
  t.mock.method(console, 'log', () => {});
  const docs = new Map();
  const state = 'goe-import-state';
  const charges = () => docs.get('haushalt')?.charges || [];
  const collection = () => ({ doc: id => ({
    id, collection,
    get: () => ({ exists: docs.has(id), data: () => structuredClone(docs.get(id)),
      updateTime: { isEqual: () => true } }),
    set: data => docs.set(id, structuredClone(data)),
    delete: () => docs.delete(id),
  }) });
  const db = { collection, runTransaction: fn => fn({
    get: ref => ref.get(), set: (ref, data) => ref.set(data), delete: ref => ref.delete(),
  }) };
  const hooks = registerHooks({ resolve(name, ctx, next) {
    if (name !== 'firebase-admin') return next(name, ctx);
    return { shortCircuit: true, url: 'data:text/javascript,export default globalThis.testAdmin' };
  } });
  globalThis.testAdmin = { initializeApp() {}, credential: { cert() {} }, firestore: () => db };
  const saved = process.env;
  process.env = { ...saved, GOE_SERIAL: serial, FIREBASE_SERVICE_ACCOUNT: '{}' };
  t.after(() => { hooks.deregister(); delete globalThis.testAdmin; process.env = saved; });
  let status, n = 0;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: () => status }));
  t.mock.method(process, 'exit', () => { throw Error('Importer failed'); });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-30T22:51:10.905Z') });
  async function poll(car, eto, extra = {}) {
    status = { car, eto, ...extra };
    await import('../goe-import-v2.js?poll=' + ++n);
  }
  const end = 1940268;
  const done = { wh: 80839.9, lch: 12878198, rbt: 46602563, lccfc: 42708632,
    tab: 1798624441009, cdi: { value: 7200000 } };
  async function prepare() {
    docs.clear();
    await poll(1, totalWh);
    await poll(2, 1900876, { wh: 41276, nrg: { 11: 10382.6 } });
    await poll(4, end, done);
    assert.equal(charges().length, 0);
  }
  await prepare();
  await poll(3, end);
  await poll(1, end);
  await poll(1, end);
  assert.equal(charges().length, 1);
  const c = charges()[0];
  assert.deepEqual([c.date, c.time, c.kwh, c.maxKw, c.dauer, c.lch],
    ['2026-12-30', '22:45', 80.484, 10.38, '2:00:00', 12878198]);
  await prepare();
  await poll(2, end + 100, { ...done, lch: 45000000, lccfc: null });
  assert.equal(charges().length, 1);
  assert.equal(docs.get(state).sessionStartEto, end);
  await prepare();
  await poll(2, end + 100, { ...done, lccfc: null });
  assert.equal(charges().length, 0);
  await poll(1, end + 200, done);
  assert.equal(charges()[0].kwh, 80.684);
  docs.clear();
  t.mock.timers.setTime(Date.parse('2026-12-31T10:41:42Z'));
  await poll(1, totalWh);
  await poll(2, 1900876);
  await poll(1, end);
  const pending = docs.get(state);
  assert.equal(pending.pendingCompleted.energyWh, 80484);
  await poll(1, end);
  assert.equal(charges()[0].kwh, 80.484);
  assert.equal(charges()[0].time, '22:45');
  assert.equal(charges()[0].dauer, null);
  docs.set(state, pending);
  await poll(1, end);
  assert.equal(charges().length, 1);
  docs.set(state, pending);
  docs.delete('haushalt');
  docs.set('charge-deletions', { entries: [ChargeSync.deletionMarker(c)] });
  await poll(1, end);
  assert.equal(charges().length, 0);
  docs.clear();
  docs.set(state, pending);
  docs.set('haushalt', { charges: [{ id: 'manual', date: c.date, kwh: 80.48 }] });
  await poll(1, end);
  assert.equal(charges().length, 1);
  assert.ok(docs.get(state).pendingCompleted);
  await poll(2, end + 10);
  assert.equal(docs.get(String(end)).energyWh, 80484);
});
