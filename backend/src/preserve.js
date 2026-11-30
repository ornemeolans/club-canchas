// Ciclo de vida de los turnos "preservados" (los que carga un empleado a
// nombre de un cliente, sin cobrar en el momento):
//
//   1. Un día antes del turno, se le pide confirmación al cliente por
//      WhatsApp (ver whatsapp.js: sendWhatsAppPreserveConfirmationRequest).
//   2. Si el cliente contesta "SI" o "NO", eso lo levanta el webhook de
//      WhatsApp (ver routes.js: POST /webhooks/whatsapp) al toque, no este
//      job — no hace falta esperar al próximo ciclo.
//   3. Si llega la hora del turno y nunca contestó, este job lo libera.

import {
  listPreservedReservationsNeedingConfirmationRequest,
  markConfirmationRequested,
  listPreservedReservationsToRelease,
  cancelReservation,
} from "./store.js";
import { sendWhatsAppPreserveConfirmationRequest, sendWhatsAppPreserveReleased } from "./whatsapp.js";

const CHECK_EVERY_MS = 15 * 60 * 1000; // cada 15 min alcanza: total, el margen es de 24hs

export async function checkPreservedReservations() {
  const toAsk = listPreservedReservationsNeedingConfirmationRequest();
  for (const reservation of toAsk) {
    try {
      await sendWhatsAppPreserveConfirmationRequest(reservation);
      markConfirmationRequested(reservation.id);
    } catch (err) {
      console.error(`[preserve] Error pidiendo confirmación de ${reservation.id}:`, err.message);
    }
  }

  const toRelease = listPreservedReservationsToRelease();
  for (const reservation of toRelease) {
    const removed = cancelReservation(reservation.id);
    if (!removed) continue;
    console.log(`[preserve] Turno ${removed.id} liberado por falta de confirmación del cliente.`);
    sendWhatsAppPreserveReleased(removed).catch((err) =>
      console.error(`[preserve] Error avisando liberación de ${removed.id}:`, err.message)
    );
  }

  return { asked: toAsk.length, released: toRelease.length };
}

export function startPreservedReservationsJob() {
  const interval = setInterval(() => {
    checkPreservedReservations().catch((err) => console.error("[preserve] Error en el chequeo:", err.message));
  }, CHECK_EVERY_MS);
  interval.unref();
  // Igual que con las alertas de bloqueos: reviso una vez apenas arranca el
  // servidor, por si algún turno ya estaba pasado mientras estaba reiniciando.
  checkPreservedReservations().catch((err) => console.error("[preserve] Error en el chequeo inicial:", err.message));
  return interval;
}
