// Envío de la confirmación por WhatsApp usando la Cloud API de Meta.
// Requiere una cuenta de WhatsApp Business y un número verificado.
// Doc: https://developers.facebook.com/docs/whatsapp/cloud-api

const GRAPH_VERSION = "v20.0";

function digitsOnly(phone) {
  return String(phone).replace(/\D/g, "");
}

// Ojo: en algún momento este archivo insertaba automáticamente un "9" extra
// para números argentinos — se sacó porque terminaba armando un número
// distinto al que realmente estaba verificado como destinatario de prueba
// en Meta (ver historial). Lo único que se completa acá es el código de
// país si falta directamente: si el cliente escribe el número local, sin
// "54" adelante (10 dígitos: código de área + número, formato típico
// argentino), se lo agregamos. Si ya viene con código de país, o tiene otra
// cantidad de dígitos, se manda tal cual lo escribió — así no hay
// ambigüedad ni se corre el riesgo de armar un número distinto al
// verificado.
function normalizePhone(phone) {
  const digits = digitsOnly(phone);
  if (digits.length === 10 && !digits.startsWith("54")) {
    return `54${digits}`;
  }
  return digits;
}

async function sendWhatsAppMessage(phone, payload, { logLabel }) {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneNumberId) {
    console.warn(`[whatsapp] Faltan WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID, no se envía "${logLabel}".`);
    return { skipped: true };
  }
  if (!phone) {
    console.warn(`[whatsapp] Sin teléfono, no se envía "${logLabel}".`);
    return { skipped: true };
  }

  const res = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messaging_product: "whatsapp", to: phone, ...payload }),
    }
  );

  const data = await res.json();
  if (!res.ok) {
    console.error(`[whatsapp] Error enviando "${logLabel}":`, data);
  }
  return data;
}

export async function sendWhatsAppConfirmation(reservation) {
  const to = normalizePhone(reservation.clientPhone);
  const hour = `${String(reservation.hour).padStart(2, "0")}:00`;
  const templateName = process.env.WHATSAPP_TEMPLATE_NAME;

  // Si hay una plantilla configurada (necesaria para mandar fuera de la
  // ventana de 24hs desde que el cliente escribió), se manda como
  // "template". El orden de los parámetros tiene que coincidir con las
  // variables {{1}}, {{2}}, {{3}} tal como quedó aprobada la plantilla en
  // Meta — ver la sugerencia de texto en el README del backend.
  const payload = templateName
    ? {
        type: "template",
        template: {
          name: templateName,
          language: { code: process.env.WHATSAPP_TEMPLATE_LANG || "es_AR" },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: reservation.courtName },
                { type: "text", text: reservation.date },
                { type: "text", text: hour },
              ],
            },
            // Botón "Agregar al calendario" con URL dinámica — la parte fija
            // (https://tu-front/reserva/) ya está cargada en la plantilla
            // aprobada en Meta; acá sólo se completa la parte variable
            // ({{1}} del botón) con el id de esta reserva puntual, así el
            // link lleva a la pantalla de confirmación de este turno.
            {
              type: "button",
              sub_type: "url",
              index: "0",
              parameters: [{ type: "text", text: reservation.id }],
            },
          ],
        },
      }
    : {
        type: "text",
        text: {
          body:
            `¡Turno confirmado! 🎾⚽\n` +
            `${reservation.courtName}, ${reservation.date} a las ${hour}.\n` +
            `Pago acreditado por Mercado Pago. Te esperamos 10 min antes.\n\n` +
            `Agregalo a tu calendario: ${process.env.FRONTEND_URL}/reserva/${reservation.id}`,
        },
      };

  return sendWhatsAppMessage(to, payload, { logLabel: `confirmación ${reservation.id}` });
}

// Aviso de baja de un turno, disparado cuando el admin cancela una reserva
// ya confirmada. Igual que con la confirmación: si hay una plantilla
// aprobada configurada (WHATSAPP_CANCEL_TEMPLATE_NAME) se manda como
// "template" (funciona aunque hayan pasado más de 24hs desde el último
// mensaje del cliente); si no, se manda como texto libre, que sólo llega si
// el cliente le escribió al número del club en las últimas 24hs.
export async function sendWhatsAppCancellation(reservation, { reason } = {}) {
  const to = normalizePhone(reservation.clientPhone);
  const hour = `${String(reservation.hour).padStart(2, "0")}:00`;
  const templateName = process.env.WHATSAPP_CANCEL_TEMPLATE_NAME;
  // Las plantillas de Meta no admiten variables opcionales: todas las
  // {{n}} declaradas al crear la plantilla tienen que llevar texto en
  // cada envío. Si el admin no cargó motivo, se manda este valor fijo en
  // su lugar en vez de mandar una línea vacía (Meta la rechaza).
  const reasonText = reason?.trim() || "Sin motivo especificado";

  const payload = templateName
    ? {
        type: "template",
        template: {
          name: templateName,
          language: {
            // Esta plantilla en particular la aprobaste como "Español" a
            // secas (código `es`), no `es_AR` como las otras dos — Meta
            // identifica la plantilla por nombre + idioma exactos, así que
            // si no coinciden la rechaza. Por eso tiene su propia variable
            // en vez de compartir WHATSAPP_TEMPLATE_LANG con confirmación
            // y modificación.
            code: process.env.WHATSAPP_CANCEL_TEMPLATE_LANG || process.env.WHATSAPP_TEMPLATE_LANG || "es_AR",
          },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: reservation.courtName },
                { type: "text", text: reservation.date },
                { type: "text", text: hour },
                { type: "text", text: reasonText },
              ],
            },
          ],
        },
      }
    : {
        type: "text",
        text: {
          body:
            `Turno cancelado ❌\n` +
            `${reservation.courtName}, ${reservation.date} a las ${hour}.\n` +
            (reason?.trim() ? `Motivo: ${reason.trim()}\n` : "") +
            `Cualquier duda, escribinos por acá.`,
        },
      };

  return sendWhatsAppMessage(to, payload, { logLabel: `cancelación ${reservation.id}` });
}

// Aviso de cambio de horario/cancha, disparado cuando el admin modifica una
// reserva ya confirmada. `previous` trae los datos de antes del cambio.
export async function sendWhatsAppModification(reservation, previous) {
  const to = normalizePhone(reservation.clientPhone);
  const newHour = `${String(reservation.hour).padStart(2, "0")}:00`;
  const prevHour = `${String(previous.hour).padStart(2, "0")}:00`;
  const templateName = process.env.WHATSAPP_MODIFY_TEMPLATE_NAME;

  const payload = templateName
    ? {
        type: "template",
        template: {
          name: templateName,
          language: { code: process.env.WHATSAPP_TEMPLATE_LANG || "es_AR" },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: previous.courtName },
                { type: "text", text: previous.date },
                { type: "text", text: prevHour },
                { type: "text", text: reservation.courtName },
                { type: "text", text: reservation.date },
                { type: "text", text: newHour },
              ],
            },
            // Mismo botón dinámico que en la confirmación: lleva a
            // /reserva/{id} (el id de la reserva no cambia al modificarla),
            // que ahora muestra el horario nuevo y deja actualizar el
            // calendario. Requiere que la plantilla tenga el botón
            // configurado igual que la de confirmación (ver README).
            {
              type: "button",
              sub_type: "url",
              index: "0",
              parameters: [{ type: "text", text: reservation.id }],
            },
          ],
        },
      }
    : {
        type: "text",
        text: {
          body:
            `Tu turno cambió 🔄\n` +
            `Antes: ${previous.courtName}, ${previous.date} a las ${prevHour}.\n` +
            `Ahora: ${reservation.courtName}, ${reservation.date} a las ${newHour}.\n\n` +
            `Actualizá tu calendario: ${process.env.FRONTEND_URL}/reserva/${reservation.id}`,
        },
      };

  return sendWhatsAppMessage(to, payload, { logLabel: `modificación ${reservation.id}` });
}

// Pedido de confirmación de un turno "preservado" por un empleado (cargado
// sin cobrar en el momento), disparado un día antes del turno. Si hay una
// plantilla configurada se manda como "template" (funciona sin que el
// cliente le haya escrito antes al club); si no, se manda como texto libre.
// En cualquiera de los dos casos, al mandar el mensaje se abre una ventana
// de 24hs en la que el cliente puede contestarnos por texto libre — por
// eso alcanza con pedirle que responda "SI" o "NO".
export async function sendWhatsAppPreserveConfirmationRequest(reservation) {
  const to = normalizePhone(reservation.clientPhone);
  const hour = `${String(reservation.hour).padStart(2, "0")}:00`;
  const templateName = process.env.WHATSAPP_PRESERVE_TEMPLATE_NAME;

  const payload = templateName
    ? {
        type: "template",
        template: {
          name: templateName,
          language: {
            code: process.env.WHATSAPP_PRESERVE_TEMPLATE_LANG || process.env.WHATSAPP_TEMPLATE_LANG || "es_AR",
          },
          components: [
            {
              type: "body",
              parameters: [
                { type: "text", text: reservation.courtName },
                { type: "text", text: reservation.date },
                { type: "text", text: hour },
              ],
            },
          ],
        },
      }
    : {
        type: "text",
        text: {
          body:
            `¡Hola ${reservation.clientName}! 👋 Tenés un turno preservado para mañana:\n` +
            `${reservation.courtName}, ${reservation.date} a las ${hour}.\n\n` +
            `Respondé *SI* para confirmarlo o *NO* si no lo vas a usar. Si no llega tu respuesta antes ` +
            `del turno, se libera el horario.`,
        },
      };

  return sendWhatsAppMessage(to, payload, { logLabel: `pedido de confirmación (turno preservado) ${reservation.id}` });
}

// Aviso corto de que la confirmación llegó bien, cuando el cliente contesta "SI".
export async function sendWhatsAppPreserveConfirmed(reservation) {
  const to = normalizePhone(reservation.clientPhone);
  const hour = `${String(reservation.hour).padStart(2, "0")}:00`;
  return sendWhatsAppMessage(
    to,
    {
      type: "text",
      text: {
        body: `¡Turno confirmado! ${reservation.courtName}, ${reservation.date} a las ${hour}. Te esperamos 🎾⚽`,
      },
    },
    { logLabel: `confirmación de turno preservado ${reservation.id}` }
  );
}

// Aviso de que un turno preservado se liberó porque nadie lo confirmó a
// tiempo (ni con un "NO" explícito ni por falta de respuesta).
export async function sendWhatsAppPreserveReleased(reservation) {
  const to = normalizePhone(reservation.clientPhone);
  const hour = `${String(reservation.hour).padStart(2, "0")}:00`;
  return sendWhatsAppMessage(
    to,
    {
      type: "text",
      text: {
        body:
          `Liberamos el turno preservado en ${reservation.courtName}, ${reservation.date} a las ${hour} ` +
          `porque no llegamos a tener tu confirmación. Si todavía lo querés, escribinos y vemos disponibilidad.`,
      },
    },
    { logLabel: `liberación de turno preservado ${reservation.id}` }
  );
}

// Saca los mensajes de texto de un payload entrante del webhook de
// WhatsApp (Meta manda mucho más que esto: estados de entrega, multimedia,
// etc. — acá sólo nos interesa el texto). Devuelve [{ from, text }].
// Doc: https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/payload-examples
export function extractIncomingWhatsAppMessages(body) {
  const out = [];
  const entries = body?.entry || [];
  for (const entry of entries) {
    for (const change of entry.changes || []) {
      const messages = change.value?.messages || [];
      for (const msg of messages) {
        if (msg.type === "text" && msg.text?.body) {
          out.push({ from: msg.from, text: msg.text.body });
        } else if (msg.type === "button" && msg.button?.text) {
          // Si en algún momento se arma la plantilla con botones de
          // respuesta rápida en vez de pedir texto libre, esto lo cubre.
          out.push({ from: msg.from, text: msg.button.text });
        } else if (msg.type === "interactive" && msg.interactive?.button_reply?.title) {
          out.push({ from: msg.from, text: msg.interactive.button_reply.title });
        }
      }
    }
  }
  return out;
}

// Interpreta la respuesta libre del cliente a "Respondé SI o NO" — tolera
// mayúsculas/minúsculas, tildes, signos de puntuación, y frases más
// naturales ("Si, dale", "No, gracias") mirando sólo la primera palabra.
// Devuelve "yes", "no", o null si no se puede interpretar como ninguna de
// las dos.
const YES_WORDS = new Set(["si", "s", "confirmo", "confirmado", "dale", "ok", "listo", "obvio"]);
const NO_WORDS = new Set(["no", "n", "cancelo", "cancelar"]);

export function parseYesNoReply(text) {
  const normalized = String(text || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // saca tildes (así "sí" también matchea "si")
    .replace(/[^a-z0-9\s]/g, " "); // saca signos de puntuación
  const firstWord = normalized.split(/\s+/).find(Boolean);
  if (!firstWord) return null;
  if (YES_WORDS.has(firstWord)) return "yes";
  if (NO_WORDS.has(firstWord)) return "no";
  return null;
}
