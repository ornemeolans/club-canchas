import "dotenv/config";
import express from "express";
import cors from "cors";
import routes from "./routes.js";
import { startReconciliationJob } from "./reconcile.js";
import { startBlockSeriesAlertJob } from "./alerts.js";
import { startPreservedReservationsJob } from "./preserve.js";
import { flushState } from "./store.js";

const app = express();

app.use(cors());
app.use(express.json());

app.use("/api", routes);

app.get("/", (_req, res) => {
  res.send("Club Canchas backend OK");
});

const port = process.env.PORT || 4000;
app.listen(port, () => {
  console.log(`Backend escuchando en http://localhost:${port}`);
  startReconciliationJob();
  console.log("Job de reconciliación con Mercado Pago activo (cada 60s).");
  startBlockSeriesAlertJob();
  console.log("Job de alertas de bloqueos por mail activo (cada 1h).");
  startPreservedReservationsJob();
  console.log("Job de turnos preservados (pedido de confirmación + liberación) activo (cada 15min).");
  if (!process.env.MP_ACCESS_TOKEN) {
    console.warn("⚠️  Falta MP_ACCESS_TOKEN en .env — el pago no va a funcionar.");
  }
  if (!process.env.PUBLIC_BASE_URL?.startsWith("https://")) {
    console.warn(
      "⚠️  PUBLIC_BASE_URL no parece una URL https pública — Mercado Pago " +
        "no va a poder pegarle al webhook. Ver README (ngrok/deploy)."
    );
  }
  if (!process.env.EMPLOYEE_TOKEN) {
    console.warn("⚠️  Falta EMPLOYEE_TOKEN en .env — el perfil de empleado no va a poder entrar al panel.");
  }
  if (!process.env.WHATSAPP_VERIFY_TOKEN) {
    console.warn(
      "⚠️  Falta WHATSAPP_VERIFY_TOKEN en .env — el webhook de WhatsApp entrante no va a poder " +
        "verificarse en Meta, y no se van a poder levantar las confirmaciones de turnos preservados."
    );
  }
});

// Al apagarse prolijo (Ctrl+C en local, o un reinicio/deploy en Render),
// escribe ya mismo cualquier cambio que hubiera quedado pendiente en el
// debounce de persist.js — así no se pierde el último turno cargado
// justo antes de reiniciar. Con Postgres la escritura es asíncrona, así
// que espera a que termine (con un tope de 10s) antes de salir.
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const timeout = new Promise((resolve) => setTimeout(resolve, 10_000));
  await Promise.race([flushState(), timeout]);
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
