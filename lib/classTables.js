// Whether a payroll class's database has a given table.
//
// The Running Cost class has a database of its own but no payroll tables
// (its records live in the main database), so screens shared by every class,
// such as the dashboard, check first instead of failing on it.
const pool = require("../config/db");

const TTL_MS = 60 * 1000;
const cache = new Map();

async function classHasTable(dbName, table) {
  if (!dbName) return true; // no class known: let the query run as before
  const key = `${dbName}.${table}`.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.ok;
  try {
    const [rows] = await pool.query(
      "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? LIMIT 1",
      [dbName, table],
    );
    const ok = rows.length > 0;
    cache.set(key, { ok, at: Date.now() });
    return ok;
  } catch {
    return true; // could not tell: behave as before
  }
}

module.exports = { classHasTable };
