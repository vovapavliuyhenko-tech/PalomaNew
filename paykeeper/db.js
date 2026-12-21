/* ════════════════════════════════════════════════════════
   db.js — подключение к базе PostgreSQL (Neon).
   Строка подключения лежит в переменной окружения DATABASE_URL
   (её ты вставляешь в настройках функции, в код она не попадает).

   Важно про «облачную функцию»: она может запускаться во множестве
   копий сразу. Поэтому пул держим маленький и переиспользуем между
   «тёплыми» запусками одной копии.
   ════════════════════════════════════════════════════════ */
"use strict";

const { Pool } = require("pg");

function createDatabase(cs, label) {
  let pool = null;

  // Возвращает пул соединений (создаёт один раз на «тёплую» копию функции).
  function getPool() {
    if (pool) return pool;
    if (!cs) throw new Error("Не задана переменная окружения DATABASE_URL");
    pool = new Pool({
      connectionString: cs,
      max: 3,                       // не больше 3 соединений на копию функции
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: label === "catalog" ? 10000 : 4000,
      ssl: { rejectUnauthorized: false }, // Neon работает только по SSL
    });
    pool.on("error", (error) => {
      console.error("[db] idle connection error", error.code || error.message);
    });
    return pool;
  }

  // Приблизительно считаем активное время при минимальных 0,25 CU.
  // Только после реальной работы. Мониторинг сам не будит базу.
  let nextSample = 0, initialized = false, usage = null;
  async function sample() {
    if (Date.now() < nextSample) return;
    nextSample = Date.now() + 45000;
    try {
      if (!initialized) {
        await pool.query("CREATE TABLE IF NOT EXISTS db_activity (month text PRIMARY KEY, seconds bigint NOT NULL, last_at timestamptz NOT NULL)");
        initialized = true;
      }
      const result = await pool.query(`INSERT INTO db_activity VALUES
        (to_char(now() AT TIME ZONE 'UTC','YYYY-MM'),300,now())
        ON CONFLICT(month) DO UPDATE SET
          seconds=db_activity.seconds+greatest(0, least(300,extract(epoch from excluded.last_at-db_activity.last_at)::int)),
          last_at=greatest(db_activity.last_at,excluded.last_at)
        RETURNING month,seconds`);
      const {month, seconds} = result.rows[0];
      const percent = Math.floor(Number(seconds) / 14400);
      const level = [95,85,70].find(n => percent >= n) || 0;
      if (level && usage?.level !== level) console.warn("[db] оценка расхода", label, month, level + "%");
      usage = {label, month, percent, level};
    } catch (e) { console.warn("[db] activity", label, e.code); }
  }

  // Выполнить набор запросов как ОДНО целое (транзакция): либо всё, либо ничего.
  // fn получает клиента; если внутри выброшена ошибка — делаем ROLLBACK (откат).
  async function withTx(fn) {
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const res = await fn(client);
      await client.query("COMMIT");
      void sample();
      return res;
    } catch (e) {
      try { await client.query("ROLLBACK"); } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
  }

  // Простой запрос вне транзакции.
  async function query(text, params) {
    const result = await getPool().query(text, params);
    void sample();
    return result;
  }

  return { getPool, withTx, query, label, usage: () => usage };
}

const primary = createDatabase(process.env.DATABASE_URL, "catalog");
const orders = process.env.ORDERS_DATABASE_URL
  ? createDatabase(process.env.ORDERS_DATABASE_URL, "orders")
  : primary;
const standby = process.env.STANDBY_DATABASE_URL
  ? createDatabase(process.env.STANDBY_DATABASE_URL, "standby") : null;
const stores = standby ? [orders, standby] : [orders];

// Идентификатор закрепляет заказ за одной БД на весь срок жизни платежа.
function forOrder(id) {
  if (!String(id).endsWith("-R1")) return orders;
  if (!standby) throw new Error("Standby unavailable");
  return standby;
}

async function acrossStores(fn) {
  const results = await Promise.allSettled(stores.map(db => fn(db)));
  const data = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") data.push(result.value);
    else console.error("[store]", stores[i].label, result.reason?.code || "unavailable");
  });
  if (!data.length) throw new Error("Нет доступной базы заказов");
  return { data, partial: data.length !== stores.length };
}
function estimates() {
  return [...new Set([primary, ...stores])].map(db => db.usage()).filter(Boolean);
}
module.exports = { estimates, ...primary, orders, standby, stores, forOrder, acrossStores };
