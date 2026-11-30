// Store en memoria, respaldado en PostgreSQL (o en un archivo JSON en
// desarrollo local) — ver persist.js. Todas las lecturas salen de memoria;
// cada cambio llama a persist() para que quede guardado.

import { nanoid } from "nanoid";
import { loadState, saveState, flushState } from "./persist.js";

export { flushState };

const HOLD_MINUTES = 5;
const HOLD_MS = HOLD_MINUTES * 60 * 1000;
// Una vez que el cliente entra al checkout de Mercado Pago, le damos más
// margen antes de liberar el horario — pagar puede tardar más que los
// minutos que quedaban del hold original.
const PAYMENT_GRACE_MINUTES = 15;
const PAYMENT_GRACE_MS = PAYMENT_GRACE_MINUTES * 60 * 1000;

// Zona horaria del club, para decidir qué horarios ya pasaron. Ajustar acá
// si el club está en otra provincia con huso distinto.
const CLUB_TIMEZONE = "America/Argentina/Buenos_Aires";

// No se puede reservar un turno si empieza en menos de este margen.
const BOOKING_CUTOFF_MINUTES = 15;

function nowInClubTimezone() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: CLUB_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    hour: Number(get("hour")),
    minute: Number(get("minute")),
  };
}

// Minutos transcurridos desde una referencia arbitraria pero común, sólo
// para poder restar fechas/horas entre sí. Como tanto "ahora" como el
// turno se calculan con la misma zona horaria del club, la diferencia da
// bien aunque tratemos los campos como si fueran UTC.
function toMinutesSinceEpoch(date, hour, minute = 0) {
  const [year, month, day] = date.split("-").map(Number);
  return Date.UTC(year, month - 1, day, hour, minute) / 60000;
}

// Un turno ya no se puede reservar si es de un día anterior a hoy, o si
// falta menos de BOOKING_CUTOFF_MINUTES para que empiece (o ya empezó).
// Se usa "<=" y no "<": como nowInClubTimezone() sólo tiene precisión de
// minuto (sin segundos), "ahora" puede estar hasta 59s adelantado respecto
// del minuto que se lee — con "<" el turno quedaba visible todo ese último
// minuto antes de cumplirse el corte real de 15 minutos.
export function isPastSlot(date, hour) {
  const now = nowInClubTimezone();
  const nowMinutes = toMinutesSinceEpoch(now.date, now.hour, now.minute);
  const slotMinutes = toMinutesSinceEpoch(date, hour);
  return slotMinutes - nowMinutes <= BOOKING_CUTOFF_MINUTES;
}

export const SPORTS = {
  futbol: {
    label: "Fútbol",
    price: 120,
    courts: [
      { id: "f1", name: "Cancha de Fútbol 1" },
      { id: "f2", name: "Cancha de Fútbol 2" },
    ],
  },
  tenis: {
    label: "Tenis",
    price: 90,
    courts: [
      { id: "t1", name: "Cancha de Tenis 1" },
      { id: "t2", name: "Cancha de Tenis 2" },
    ],
  },
};

export function findCourt(courtId) {
  for (const sport of Object.values(SPORTS)) {
    const court = sport.courts.find((c) => c.id === courtId);
    if (court) return { court, sport };
  }
  return null;
}

// holds: reservas en curso, todavía no pagadas. Expiran solas.
// Map<holdId, { id, courtId, date, hour, clientName, clientPhone,
//               status: 'pending'|'paying'|'confirmed'|'expired',
//               preferenceId, paymentId, expiresAt }>
const holds = new Map();

// reservations: turnos ya confirmados (pago acreditado). Esto es "la planilla".
const reservations = [];

// blocks: horarios que el club bloqueó a mano (clases, mantenimiento, etc.)
// para que no aparezcan como disponibles, sin que exista una reserva real.
// [{ id, courtId, date, hour, reason, createdAt }]
const blocks = [];

function slotKey(courtId, date, hour) {
  return `${courtId}__${date}__${hour}`;
}

export function isSlotBlocked(courtId, date, hour) {
  return blocks.some((b) => slotKey(b.courtId, b.date, b.hour) === slotKey(courtId, date, hour));
}

export function getBlock(courtId, date, hour) {
  return blocks.find((b) => slotKey(b.courtId, b.date, b.hour) === slotKey(courtId, date, hour)) || null;
}

export function createBlock({ courtId, date, hour, reason, seriesId, color }) {
  if (isSlotBlocked(courtId, date, hour)) return null;
  const id = nanoid(10);
  const block = {
    id,
    courtId,
    date,
    hour,
    reason: reason || "",
    seriesId: seriesId || null,
    color: color || null,
    createdAt: Date.now(),
  };
  blocks.push(block);
  persist();
  return block;
}

export function removeBlock(id) {
  const idx = blocks.findIndex((b) => b.id === id);
  if (idx === -1) return false;
  blocks.splice(idx, 1);
  persist();
  return true;
}

// Cambia motivo y/o color de un bloqueo puntual, sin tocar el resto de la
// serie a la que pertenezca (si pertenece a alguna). Sólo actualiza los
// campos que vienen definidos.
export function updateBlock(id, { reason, color } = {}) {
  const block = blocks.find((b) => b.id === id);
  if (!block) return null;
  if (reason !== undefined) block.reason = reason || "";
  if (color !== undefined) block.color = color || null;
  persist();
  return block;
}

// blockSeries: agrupa un bloqueo masivo (ej. "cancha de tenis 1, 18hs,
// todos los martes de agosto") para poder avisar por mail cuando se acerca
// el último turno bloqueado de la tanda.
// [{ id, courtId, hour, reason, dates: [...], lastDate, createdAt, alerted }]
const blockSeries = [];

// Al arrancar, si hay un estado guardado de la última vez, lo carga acá —
// así un reinicio del backend no borra los turnos, bloqueos ni holds en
// curso. Tiene que ir después de declarar los cuatro arrays/Map de arriba.
// El "await" hace que el servidor no empiece a atender pedidos hasta que
// el estado esté cargado (si no, mostraría como libres turnos ya tomados).
{
  const persisted = await loadState();
  if (persisted) {
    if (Array.isArray(persisted.reservations)) reservations.push(...persisted.reservations);
    if (Array.isArray(persisted.blocks)) blocks.push(...persisted.blocks);
    if (Array.isArray(persisted.blockSeries)) blockSeries.push(...persisted.blockSeries);
    if (Array.isArray(persisted.holds)) {
      for (const [id, hold] of persisted.holds) holds.set(id, hold);
    }
    console.log(
      `[persist] Estado recuperado: ${reservations.length} reserva(s), ${blocks.length} bloqueo(s), ${holds.size} hold(s) en curso.`
    );
  }
}

// Guarda una foto completa del estado en disco (con debounce — ver
// persist.js). Se llama al final de cada función que modifica algo.
function persist() {
  saveState({
    version: 1,
    reservations,
    blocks,
    blockSeries,
    holds: [...holds.entries()],
  });
}

export function createBlockSeries({ courtId, hour, dates, reason, color }) {
  const seriesId = nanoid(10);
  const created = [];
  const skipped = [];
  for (const date of dates) {
    const block = createBlock({ courtId, date, hour, reason, seriesId, color });
    if (block) created.push(block);
    else skipped.push(date);
  }
  const sortedDates = [...dates].sort();
  const series = {
    id: seriesId,
    courtId,
    hour,
    reason: reason || "",
    color: color || null,
    dates: sortedDates,
    lastDate: sortedDates[sortedDates.length - 1],
    createdAt: Date.now(),
    alerted: false,
  };
  blockSeries.push(series);
  persist();
  return { series, created, skipped };
}

export function getBlockSeries(id) {
  return blockSeries.find((s) => s.id === id) || null;
}

// Cambia motivo y/o color para todos los bloqueos de una serie a la vez
// (además de en la serie misma), tal como al editar "todos los eventos"
// de una serie recurrente en Google Calendar.
export function updateBlockSeries(seriesId, { reason, color } = {}) {
  const series = blockSeries.find((s) => s.id === seriesId);
  if (!series) return null;
  if (reason !== undefined) series.reason = reason || "";
  if (color !== undefined) series.color = color || null;
  for (const block of blocks) {
    if (block.seriesId === seriesId) {
      if (reason !== undefined) block.reason = reason || "";
      if (color !== undefined) block.color = color || null;
    }
  }
  persist();
  return series;
}

// Anula de una sola vez todos los bloqueos de una serie (equivalente a
// borrar "todos los eventos" de una serie recurrente).
export function removeBlockSeries(seriesId) {
  const idx = blockSeries.findIndex((s) => s.id === seriesId);
  if (idx === -1) return false;
  blockSeries.splice(idx, 1);
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].seriesId === seriesId) blocks.splice(i, 1);
  }
  persist();
  return true;
}

// Series cuyo último turno bloqueado ya es hoy (o quedó atrás) y todavía no
// se avisó por mail. La usa el job de alertas.
export function listSeriesNeedingAlert() {
  const { date: today } = nowInClubTimezone();
  return blockSeries.filter((s) => !s.alerted && s.lastDate <= today);
}

export function markSeriesAlerted(id) {
  const series = blockSeries.find((s) => s.id === id);
  if (series) series.alerted = true;
  persist();
}

export function isSlotTaken(courtId, date, hour) {
  const key = slotKey(courtId, date, hour);
  if (isSlotBlocked(courtId, date, hour)) return true;
  const activeHold = [...holds.values()].some(
    (h) =>
      slotKey(h.courtId, h.date, h.hour) === key &&
      (h.status === "pending" || h.status === "paying") &&
      h.expiresAt > Date.now()
  );
  if (activeHold) return true;
  return reservations.some((r) => slotKey(r.courtId, r.date, r.hour) === key);
}

export function getTakenHours(courtId, date) {
  const hours = new Set();
  for (const h of holds.values()) {
    if (
      h.courtId === courtId &&
      h.date === date &&
      (h.status === "pending" || h.status === "paying") &&
      h.expiresAt > Date.now()
    ) {
      hours.add(h.hour);
    }
  }
  for (const r of reservations) {
    if (r.courtId === courtId && r.date === date) hours.add(r.hour);
  }
  for (const b of blocks) {
    if (b.courtId === courtId && b.date === date) hours.add(b.hour);
  }
  // Los horarios que ya pasaron tampoco se ofrecen, aunque nadie los haya
  // reservado.
  for (let h = 9; h <= 21; h++) {
    if (isPastSlot(date, h)) hours.add(h);
  }
  return [...hours];
}

// Vista completa de una cancha/fecha para el panel de administrador: el
// estado de cada hora (disponible, en curso de pago, reservada, bloqueada,
// o ya pasada), con el detalle que corresponda en cada caso.
export function getCourtSchedule(courtId, date) {
  const hours = [];
  for (let hour = 9; hour <= 21; hour++) {
    const reservation = reservations.find(
      (r) => r.courtId === courtId && r.date === date && r.hour === hour
    );
    if (reservation) {
      hours.push({
        hour,
        status: "reserved",
        reservationId: reservation.id,
        clientName: reservation.clientName,
        clientPhone: reservation.clientPhone,
        amount: reservation.amount,
        source: reservation.source || "client",
        confirmationStatus: reservation.confirmationStatus || null,
      });
      continue;
    }

    const block = getBlock(courtId, date, hour);
    if (block) {
      // Si el bloqueo es parte de una serie, se informa cuántos turnos
      // tiene en total esa serie — así el panel puede avisar el alcance
      // real antes de modificar o anular "todos los de la serie".
      const series = block.seriesId ? getBlockSeries(block.seriesId) : null;
      hours.push({
        hour,
        status: "blocked",
        blockId: block.id,
        reason: block.reason,
        color: block.color,
        seriesId: block.seriesId,
        seriesCount: series ? series.dates.length : null,
      });
      continue;
    }

    const hold = [...holds.values()].find(
      (h) =>
        h.courtId === courtId &&
        h.date === date &&
        h.hour === hour &&
        (h.status === "pending" || h.status === "paying") &&
        h.expiresAt > Date.now()
    );
    if (hold) {
      hours.push({ hour, status: "holding", clientName: hold.clientName });
      continue;
    }

    if (isPastSlot(date, hour)) {
      hours.push({ hour, status: "past" });
      continue;
    }

    hours.push({ hour, status: "available" });
  }
  return hours;
}

export function createHold({ courtId, date, hour, clientName, clientPhone }) {
  if (isPastSlot(date, hour)) return { error: "past" };
  if (isSlotTaken(courtId, date, hour)) return null;
  const id = nanoid(10);
  const hold = {
    id,
    courtId,
    date,
    hour,
    clientName,
    clientPhone,
    status: "pending",
    preferenceId: null,
    paymentId: null,
    expiresAt: Date.now() + HOLD_MS,
    createdAt: Date.now(),
  };
  holds.set(id, hold);
  persist();
  return hold;
}

export function getHold(id) {
  return holds.get(id) || null;
}

export function attachPreference(id, preferenceId) {
  const hold = holds.get(id);
  if (!hold) return null;
  hold.preferenceId = preferenceId;
  hold.status = "paying";
  hold.expiresAt = Date.now() + PAYMENT_GRACE_MS;
  persist();
  return hold;
}

export function findHoldByPreference(preferenceId) {
  return [...holds.values()].find((h) => h.preferenceId === preferenceId) || null;
}

// Holds que ya generaron una preferencia de pago y todavía no se confirmaron
// (esperando webhook). Los usa el job de reconciliación.
export function listPayingHolds() {
  return [...holds.values()].filter((h) => h.status === "paying");
}

export function confirmHold(id, paymentId) {
  const hold = holds.get(id);
  if (!hold) return null;
  hold.status = "confirmed";
  hold.paymentId = paymentId;

  const { court, sport } = findCourt(hold.courtId) || {};
  const reservation = {
    id: hold.id,
    courtId: hold.courtId,
    courtName: court?.name || hold.courtId,
    sportLabel: sport?.label || "",
    date: hold.date,
    hour: hold.hour,
    amount: sport?.price || 0,
    clientName: hold.clientName,
    clientPhone: hold.clientPhone,
    paymentId,
    confirmedAt: new Date().toISOString(),
  };
  reservations.push(reservation);
  holds.delete(id);
  persist();
  return reservation;
}

export function listReservations() {
  return [...reservations].sort((a, b) => b.confirmedAt.localeCompare(a.confirmedAt));
}

export function getReservation(id) {
  return reservations.find((r) => r.id === id) || null;
}

function phoneDigits(phone) {
  return String(phone || "").replace(/\D/g, "");
}

// Compara dos teléfonos sin que importe si a uno le falta el "54" de
// código de país adelante: el que carga el empleado puede no tenerlo, pero
// WhatsApp siempre manda el número completo en los mensajes entrantes.
function samePhone(a, b) {
  const da = phoneDigits(a);
  const db = phoneDigits(b);
  if (!da || !db) return false;
  return da === db || da.endsWith(db) || db.endsWith(da);
}

// Reserva "preservada": la carga un empleado del club a pedido de un
// cliente, sin cobrar en el momento. Ocupa el horario ya mismo (vive en el
// mismo array `reservations`, así que isSlotTaken/getCourtSchedule la
// tratan como cualquier otro turno tomado) pero queda con
// confirmationStatus "pending" hasta que, un día antes, se le pide al
// cliente por WhatsApp que la confirme (ver preserve.js).
export function createPreservedReservation({ courtId, date, hour, clientName, clientPhone, employeeName }) {
  if (isPastSlot(date, hour)) return { error: "past" };
  if (isSlotTaken(courtId, date, hour)) return { error: "taken" };

  const found = findCourt(courtId);
  if (!found) return { error: "invalid_court" };

  const id = nanoid(10);
  const reservation = {
    id,
    courtId,
    courtName: found.court.name,
    sportLabel: found.sport.label,
    date,
    hour,
    amount: found.sport.price,
    clientName,
    clientPhone,
    paymentId: null, // no se cobró online — por eso al cancelarla no hay nada que devolver
    source: "staff",
    employeeName: employeeName || "",
    confirmationStatus: "pending", // pending -> awaiting -> confirmed (o se libera antes si contesta que no)
    confirmationRequestedAt: null,
    confirmedAt: new Date().toISOString(),
  };
  reservations.push(reservation);
  persist();
  return { reservation };
}

// Turnos preservados a los que ya les toca el pedido de confirmación por
// WhatsApp (falta 24hs o menos) y todavía no se les mandó.
export function listPreservedReservationsNeedingConfirmationRequest() {
  const now = nowInClubTimezone();
  const nowMinutes = toMinutesSinceEpoch(now.date, now.hour, now.minute);
  return reservations.filter((r) => {
    if (r.source !== "staff" || r.confirmationStatus !== "pending") return false;
    const slotMinutes = toMinutesSinceEpoch(r.date, r.hour);
    return slotMinutes - nowMinutes <= 24 * 60;
  });
}

export function markConfirmationRequested(id) {
  const r = reservations.find((x) => x.id === id);
  if (r) {
    r.confirmationStatus = "awaiting";
    r.confirmationRequestedAt = new Date().toISOString();
  }
  persist();
  return r;
}

// Turnos preservados que quedaron esperando respuesta y cuyo horario ya
// llegó (mismo margen que isPastSlot usa para todo lo demás) sin que el
// cliente contestara — hay que liberarlos.
export function listPreservedReservationsToRelease() {
  return reservations.filter(
    (r) => r.source === "staff" && r.confirmationStatus === "awaiting" && isPastSlot(r.date, r.hour)
  );
}

// Entre los turnos preservados que están esperando respuesta, busca el más
// próximo en el tiempo para ese teléfono — por si el mismo cliente tiene
// más de un turno preservado a la vez, la respuesta se aplica al que tiene
// más cerca.
export function findAwaitingConfirmationByPhone(phone) {
  const candidates = reservations
    .filter((r) => r.source === "staff" && r.confirmationStatus === "awaiting" && samePhone(r.clientPhone, phone))
    .sort((a, b) => toMinutesSinceEpoch(a.date, a.hour) - toMinutesSinceEpoch(b.date, b.hour));
  return candidates[0] || null;
}

export function confirmPreservedReservation(id) {
  const r = reservations.find((x) => x.id === id);
  if (r) r.confirmationStatus = "confirmed";
  persist();
  return r;
}

// Baja de una reserva confirmada, hecha por el admin (a pedido del
// cliente, por ejemplo). Libera el horario: al sacarla de `reservations`,
// vuelve a aparecer como disponible.
export function cancelReservation(id) {
  const idx = reservations.findIndex((r) => r.id === id);
  if (idx === -1) return null;
  const [removed] = reservations.splice(idx, 1);
  persist();
  return removed;
}

// Modifica cancha/fecha/hora de una reserva confirmada. Sólo cambia lo que
// se pasa (lo demás queda como estaba). Devuelve { reservation, previous }
// si salió bien, o { error } si no: "not_found", "invalid_court" (cancha
// inexistente), "past" (el nuevo horario ya pasó o falta menos del margen
// mínimo) u "taken" (el nuevo horario ya está ocupado por otra cosa).
//
// `updateCount` viaja en la reserva y se manda como SEQUENCE del archivo
// .ics (ver App.jsx) — así, si el cliente ya había agregado el turno a un
// calendario que respeta ese estándar (Outlook, Apple Calendar), al
// descargar el .ics de nuevo se lo ofrece como "actualizar evento" en vez
// de crear uno duplicado. Google Calendar web no siempre respeta esto.
export function updateReservation(id, { courtId, date, hour } = {}) {
  const idx = reservations.findIndex((r) => r.id === id);
  if (idx === -1) return { error: "not_found" };
  const current = reservations[idx];

  const nextCourtId = courtId || current.courtId;
  const nextDate = date || current.date;
  const nextHour = hour != null ? Number(hour) : current.hour;

  const found = findCourt(nextCourtId);
  if (!found) return { error: "invalid_court" };

  const sameSlot =
    nextCourtId === current.courtId && nextDate === current.date && nextHour === current.hour;

  // Sólo se valida disponibilidad/horario si de verdad se está moviendo el
  // turno a otro lado — si no cambia nada, no tiene sentido chocar contra
  // su propio horario actual.
  if (!sameSlot) {
    if (isPastSlot(nextDate, nextHour)) return { error: "past" };
    if (isSlotTaken(nextCourtId, nextDate, nextHour)) return { error: "taken" };
  }

  const previous = {
    courtId: current.courtId,
    courtName: current.courtName,
    date: current.date,
    hour: current.hour,
  };

  current.courtId = nextCourtId;
  current.courtName = found.court.name;
  current.sportLabel = found.sport.label;
  current.date = nextDate;
  current.hour = nextHour;
  current.amount = found.sport.price;
  current.updatedAt = new Date().toISOString();
  current.updateCount = (current.updateCount || 0) + 1;

  persist();
  return { reservation: current, previous };
}

// Limpieza periódica de holds vencidos.
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const [id, hold] of holds) {
    if (hold.status !== "confirmed" && hold.expiresAt <= now) {
      holds.delete(id);
      changed = true;
    }
  }
  if (changed) persist();
}, 15_000).unref();
