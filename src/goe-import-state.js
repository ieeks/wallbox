// Reine Zustandslogik für den go-e Auto-Import.
// Ziel: Energie bevorzugt aus dem geeichten Gesamtzähler (eto) ableiten,
// ohne den Peak-Tracker als dauerhaften Importzustand zu missbrauchen.

export function normalizeEto(raw) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

export function meterSessionKey(serial, totalWh) {
  if (!serial || !Number.isSafeInteger(totalWh) || totalWh <= 0) return null;
  return `goe:${serial}:${totalWh}`;
}

function freshState(serial, car, totalWh, observedAt) {
  return {
    version: 1,
    serial,
    lastCar: car,
    lastEto: totalWh,
    idleEto: car === 1 ? totalWh : null,
    sessionStartEto: null,
    sessionSeenCharging: car === 2,
    updatedAt: observedAt,
  };
}

// Liefert den neuen Zustand und – nur bei einem beobachteten Abschluss –
// ein belastbares eto-Delta. Wenn der Importzustand mitten in einer Ladung
// initialisiert wurde, bleibt completed=null und der Aufrufer darf auf wh
// zurückfallen.
export function advanceImportState(previous, observation) {
  const { serial, car, totalWh, observedAt = new Date().toISOString() } = observation;

  if (!serial || !Number.isInteger(car) || !Number.isSafeInteger(totalWh) || totalWh < 0) {
    return { state: previous || null, completed: null, reset: false };
  }

  const prev = previous && previous.serial === serial ? previous : null;
  if (!prev || !Number.isSafeInteger(prev.lastEto)) {
    return { state: freshState(serial, car, totalWh, observedAt), completed: null, reset: false };
  }

  // eto sollte monoton steigen. Bei Zählerwechsel/Reset lieber neu initialisieren
  // als ein riesiges oder negatives Delta zu erzeugen.
  if (totalWh < prev.lastEto) {
    return { state: freshState(serial, car, totalWh, observedAt), completed: null, reset: true };
  }

  let idleEto = Number.isSafeInteger(prev.idleEto) ? prev.idleEto : null;
  let sessionStartEto = Number.isSafeInteger(prev.sessionStartEto) ? prev.sessionStartEto : null;
  let sessionSeenCharging = Boolean(prev.sessionSeenCharging);
  let completed = null;

  if (car === 2) {
    // Neue beobachtete Ladephase: der letzte echte Idle-Zählerstand bleibt auch
    // über Zwischenzustände 3/4 hinweg die vertrauenswürdige Baseline. Bei
    // Deployment mitten in der Ladung ist idleEto null → wh-Fallback bleibt.
    if (!sessionSeenCharging) {
      sessionStartEto = Number.isSafeInteger(idleEto) ? idleEto : null;
      sessionSeenCharging = true;
    }
  } else if (car === 1) {
    if (sessionSeenCharging && Number.isSafeInteger(sessionStartEto) && totalWh >= sessionStartEto) {
      completed = {
        startEto: sessionStartEto,
        endEto: totalWh,
        energyWh: totalWh - sessionStartEto,
      };
    }

    // Idle ist die Baseline der nächsten Session. Damit heilt sich der Zustand
    // auch nach Reboot oder einem nicht importierbaren Endzeitpunkt selbst.
    idleEto = totalWh;
    sessionStartEto = null;
    sessionSeenCharging = false;
  }

  return {
    state: {
      version: 1,
      serial,
      lastCar: car,
      lastEto: totalWh,
      idleEto,
      sessionStartEto,
      sessionSeenCharging,
      updatedAt: observedAt,
    },
    completed,
    reset: false,
  };
}

export function chooseSessionEnergy(completed, wh) {
  if (completed && Number.isSafeInteger(completed.energyWh) && completed.energyWh >= 10) {
    return {
      energyWh: completed.energyWh,
      source: 'eto-delta',
      meterStartWh: completed.startEto,
      meterEndWh: completed.endEto,
    };
  }

  const whValue = typeof wh === 'number' && Number.isFinite(wh) ? wh : NaN;
  if (whValue >= 10) {
    return {
      energyWh: whValue,
      source: 'wh-fallback',
      meterStartWh: null,
      meterEndWh: completed?.endEto ?? null,
    };
  }

  return null;
}

const MAX_CLOCK_DRIFT_MS = 5 * 60 * 1000;
const MAX_NEGATIVE_END_AGE_MS = 90 * 24 * 60 * 60 * 1000;

// lccfc ist vorzeichenbehaftet und kann ein Ladeende vor dem letzten Boot
// bezeichnen. Der Zeitabstand ist rbt - lccfc, auch nach einem Neustart.
// tab (UTC-Zeit beim Boot) stabilisiert den Zeitpunkt gegen Poll-Latenz.
export function resolveSessionEnd({ rbt, lccfc, tab, observedAt, hasMeterKey }) {
  if (!Number.isSafeInteger(rbt) || rbt < 0 ||
      !Number.isSafeInteger(lccfc) || lccfc === 0 || lccfc > rbt) return null;
  const age = rbt - lccfc;
  const observedMs = Date.parse(observedAt);
  if (!Number.isSafeInteger(age) || !Number.isFinite(observedMs)) return null;

  // Vor-Boot-Ende nur mit stabiler Zähleridentität und plausibler Historie.
  // Ältere oder nicht identifizierbare Fälle bleiben der CSV-Reconciliation vorbehalten.
  if (lccfc < 0 && (!hasMeterKey || age > MAX_NEGATIVE_END_AGE_MS)) return null;

  let endMs = observedMs - age;
  const bootMs = normalizeEto(tab);
  if (bootMs !== null && bootMs > 0) {
    const chargerNow = bootMs + rbt;
    if (!Number.isSafeInteger(chargerNow) ||
        Math.abs(chargerNow - observedMs) > MAX_CLOCK_DRIFT_MS) return null;
    endMs = bootMs + lccfc;
  }
  if (!Number.isSafeInteger(endMs) || endMs <= 0 || endMs > observedMs) return null;
  const end = new Date(endMs);
  return Number.isFinite(end.getTime()) ? end : null;
}

// Delta eines übersprungenen Ladeendes nur für exakt denselben Zählerstand
// wiederverwenden. Bei neuer Ladung nie ein altes Delta auf den neuen Key buchen.
export function completionForRetry(previous, completed, serial, totalWh) {
  if (completed) return completed;
  if (previous?.serial !== serial || !meterSessionKey(serial, totalWh)) return null;
  const pending = previous.pendingCompleted;
  if (!pending || pending.endEto !== totalWh ||
      !Number.isSafeInteger(pending.startEto) || pending.startEto < 0 ||
      !Number.isSafeInteger(pending.energyWh) || pending.energyWh < 10 ||
      pending.energyWh !== pending.endEto - pending.startEto) return null;
  return pending;
}
