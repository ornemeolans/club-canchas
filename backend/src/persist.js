// Persistencia del estado del club (reservas, bloqueos, series de bloqueos
// y holds en curso), para que un reinicio o un deploy del backend no borre
// nada.
//
// Dos modos, según el .env:
//
// - Con DATABASE_URL (producción — Render + Supabase): todo se guarda en
//   PostgreSQL. Es el modo que sobrevive a reinicios Y a deploys nuevos.
// - Sin DATABASE_URL (desarrollo local): se guarda en un archivo JSON
//   (DATA_FILE_PATH, o ./data/store.json por defecto). En Render este modo
//   NO alcanza: el disco se borra en cada deploy.
//
// store.js sigue trabajando en memoria (rápido y sincrónico) y llama a
// saveState() después de cada cambio. Acá se comparan las filas contra lo
// último que se guardó y sólo se escriben a la base las que cambiaron.

import fs from "fs";
import path from "path";
import pg from "pg";

const DATABASE_URL = process.env.DATABASE_URL?.trim() || "";
export const usingDatabase = Boolean(DATABASE_URL);

const DATA_FILE = process.env.DATA_FILE_PATH
  ? path.resolve(process.env.DATA_FILE_PATH)
  : path.resolve(process.cwd(), "data", "store.json");

// ---------------------------------------------------------------------------
// Archivo JSON (modo local)
// ---------------------------------------------------------------------------

function readFileState() {
  try {
    if (!fs.existsSync(DATA_FILE)) return null;
    const raw = fs.readFileSync(DATA_FILE, "utf8");
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[persist] No se pudo leer ${DATA_FILE}:`, err.message);
    return null;
  }
}

function writeFileState(state) {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const tmpFile = `${DATA_FILE}.tmp`;
    // Escribe a un temporal y después lo renombra: si el proceso se corta a
    // mitad de la escritura, queda el archivo viejo completo o el nuevo
    // completo, nunca uno a medio escribir.
    fs.writeFileSync(tmpFile, JSON.stringify(state));
    fs.renameSync(tmpFile, DATA_FILE);
  } catch (err) {
    console.error(`[persist] No se pudo guardar ${DATA_FILE}:`, err.message);
  }
}

// ---------------------------------------------------------------------------
// PostgreSQL (modo producción)
// ---------------------------------------------------------------------------

// Cada colección del store va a su propia tabla, una fila por elemento:
// `id` + el objeto completo en `data` (jsonb). Así se puede mirar y
// filtrar desde el Table Editor de Supabase sin atar el esquema a cada
// campo nuevo que se le agregue a una reserva.
const TABLES = {
  reservations: "reservations",
  blocks: "blocks",
  blockSeries: "block_series",
  holds: "holds",
};

let pool = null;

function getPool() {
  if (pool) return pool;
  const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(DATABASE_URL);
  pool = new pg.Pool({
    connectionString: DATABASE_URL,
    // Supabase exige SSL. No se valida la cadena del certificado porque
    // Node no trae la CA de Supabase; la conexión igual va cifrada.
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 3,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  // Sin este handler, si Supabase corta una conexión ociosa el proceso
  // entero se cae con un error no manejado.
  pool.on("error", (err) => {
    console.error("[persist] Error en una conexión ociosa de Postgres:", err.message);
  });
  return pool;
}

async function ensureSchema(client) {
  for (const table of Object.values(TABLES)) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS ${table} (
        id         text PRIMARY KEY,
        data       jsonb NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // Supabase expone automáticamente las tablas del esquema "public" en su
    // API REST, accesible con la clave pública "anon". Con RLS activado y
    // sin políticas, esa API no puede leer ni escribir nada; este backend
    // se conecta como dueño de las tablas y no se ve afectado.
    await client.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
  }
}

// Lo último que quedó guardado en la base, por tabla: Map<id, json>.
// Sirve para escribir sólo lo que cambió (y borrar lo que ya no está).
const lastSaved = {
  reservations: new Map(),
  blocks: new Map(),
  blockSeries: new Map(),
  holds: new Map(),
};

function stateToRows(state) {
  return {
    reservations: (state.reservations || []).map((r) => [r.id, r]),
    blocks: (state.blocks || []).map((b) => [b.id, b]),
    blockSeries: (state.blockSeries || []).map((s) => [s.id, s]),
    holds: state.holds || [], // ya viene como [[id, hold], ...]
  };
}

async function syncToDatabase(state) {
  const rows = stateToRows(state);
  const changes = {};
  let total = 0;

  for (const key of Object.keys(TABLES)) {
    const current = new Map();
    for (const [id, obj] of rows[key]) current.set(String(id), JSON.stringify(obj));
    const upserts = [];
    for (const [id, json] of current) {
      if (lastSaved[key].get(id) !== json) upserts.push([id, json]);
    }
    const deletes = [...lastSaved[key].keys()].filter((id) => !current.has(id));
    changes[key] = { current, upserts, deletes };
    total += upserts.length + deletes.length;
  }
  if (total === 0) return;

  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    for (const [key, table] of Object.entries(TABLES)) {
      const { upserts, deletes } = changes[key];
      for (const [id, json] of upserts) {
        await client.query(
          `INSERT INTO ${table} (id, data, updated_at) VALUES ($1, $2::jsonb, now())
           ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
          [id, json]
        );
      }
      if (deletes.length) {
        await client.query(`DELETE FROM ${table} WHERE id = ANY($1::text[])`, [deletes]);
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Recién cuando la transacción se confirmó se da por guardado. Si falló,
  // lastSaved queda como estaba y el próximo intento vuelve a mandar todo
  // lo pendiente.
  for (const key of Object.keys(TABLES)) lastSaved[key] = changes[key].current;
}

async function loadFromDatabase() {
  const client = await getPool().connect();
  try {
    await ensureSchema(client);
    const state = {};
    for (const [key, table] of Object.entries(TABLES)) {
      const { rows } = await client.query(`SELECT id, data FROM ${table}`);
      state[key] = rows.map((r) => [r.id, r.data]);
    }
    return state;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Interfaz que usa store.js
// ---------------------------------------------------------------------------

function countOf(state) {
  return (
    (state.reservations?.length || 0) +
    (state.blocks?.length || 0) +
    (state.blockSeries?.length || 0) +
    (state.holds?.length || 0)
  );
}

// Devuelve { reservations, blocks, blockSeries, holds: [[id, hold], ...] }
// o null si no hay nada guardado todavía.
//
// Con base de datos, si no puede conectarse después de varios intentos,
// TIRA un error (y el backend no arranca) a propósito: arrancar "vacío"
// mostraría como libres horarios que ya están reservados.
export async function loadState() {
  if (!usingDatabase) {
    console.log(`[persist] Sin DATABASE_URL: guardando en el archivo ${DATA_FILE}.`);
    return readFileState();
  }

  let dbState = null;
  const attempts = 5;
  for (let i = 1; i <= attempts; i++) {
    try {
      dbState = await loadFromDatabase();
      break;
    } catch (err) {
      console.error(`[persist] No se pudo conectar a Postgres (intento ${i}/${attempts}):`, err.message || err.code || String(err));
      if (i === attempts) {
        throw new Error(
          "No se pudo cargar el estado desde Postgres. Revisá DATABASE_URL y que el proyecto de Supabase no esté pausado."
        );
      }
      await new Promise((r) => setTimeout(r, i * 2000));
    }
  }

  for (const [key] of Object.entries(TABLES)) {
    lastSaved[key] = new Map(dbState[key].map(([id, obj]) => [String(id), JSON.stringify(obj)]));
  }

  const state = {
    reservations: dbState.reservations.map(([, r]) => r),
    blocks: dbState.blocks.map(([, b]) => b),
    blockSeries: dbState.blockSeries.map(([, s]) => s),
    holds: dbState.holds,
  };

  // Primera vez con base de datos: si la base está vacía pero hay un
  // archivo JSON de antes (el que usaba el modo archivo), se importa.
  if (countOf(state) === 0) {
    const fileState = readFileState();
    if (fileState && countOf(fileState) > 0) {
      console.log(`[persist] Base vacía: importando los datos de ${DATA_FILE} a Postgres...`);
      await syncToDatabase(fileState);
      console.log("[persist] Importación terminada.");
      return fileState;
    }
  }

  console.log("[persist] Conectado a Postgres.");
  return state;
}

let saveTimer = null;
let pendingState = null;
let retryTimer = null;
// Cadena de escrituras: nunca corren dos sincronizaciones a la vez.
let writing = Promise.resolve();

function writeNow() {
  const state = pendingState;
  pendingState = null;
  if (!state) return writing;

  if (!usingDatabase) {
    writeFileState(state);
    return writing;
  }

  writing = writing
    .then(() => syncToDatabase(state))
    .catch((err) => {
      console.error("[persist] No se pudo guardar en Postgres, reintento en 5s:", err.message);
      // Se vuelve a intentar con el estado más nuevo que haya para ese momento.
      if (pendingState == null) pendingState = state;
      if (!retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          writeNow();
        }, 5000);
      }
    });
  return writing;
}

// Escritura "debounced": si llegan varios cambios seguidos (por ejemplo,
// una serie de 10 bloqueos), se guardan de una sola vez, 200ms después del
// último.
export function saveState(state) {
  pendingState = state;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeNow();
  }, 200);
  saveTimer.unref?.();
}

// Para cuando el proceso se está por cerrar (SIGTERM/SIGINT): guarda ya
// mismo lo pendiente y espera a que termine.
export async function flushState() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  await writeNow();
  if (pool) await pool.end().catch(() => {});
}

// Supabase (plan gratis) pausa los proyectos que pasan una semana sin
// actividad. Una consulta mínima cada 6 horas mientras el backend está
// despierto ayuda a que eso no pase.
if (usingDatabase) {
  setInterval(() => {
    getPool()
      .query("SELECT 1")
      .catch((err) => console.error("[persist] Ping a Postgres falló:", err.message));
  }, 6 * 60 * 60 * 1000).unref();
}
