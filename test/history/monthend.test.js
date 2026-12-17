// ============================================================================
// Month-end saves the month's tax (PY02) to pay history, right after
// py_py37Monthend, and a failure there never fails month-end
// (fake pool, no MySQL).
// Run: npm run test:history
// ============================================================================
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const Module = require("module");
const { installFakePool, ROOT } = require("./harness");

const pool = installFakePool(); // before anything loads config/db

// The route's token check is not under test: let every request through.
const authFile = require.resolve(path.join(ROOT, "middware/authentication.js"));
const authStub = new Module(authFile, module);
authStub.filename = authFile;
authStub.loaded = true;
authStub.exports = (req, _res, next) => next();
require.cache[authFile] = authStub;

const { saveTaxToHistory, saveTaxStep } = require("../../services/helpers/monthendTaxHistory");
const router = require("../../routes/administration/monthendProcessing");

const PERIOD = { year: 2026, month: 5, prev_month: 4, status: 999 };

function findHandler(method, routePath) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === routePath && l.route.methods[method],
  );
  assert.ok(layer, `route ${method.toUpperCase()} ${routePath} not found`);
  const handlers = layer.route.stack.map((s) => s.handle);
  return handlers[handlers.length - 1];
}

function fakeRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
}

// Answers the month-end route's queries; `taxError` makes the PY02 insert fail.
function monthendResponder({ taxError } = {}) {
  return (sql) => {
    if (/FROM\s+\S*py_stdrate/i.test(sql) && /BT05/.test(sql) && /^\s*SELECT/i.test(sql)) {
      return [[PERIOD], []];
    }
    if (/COUNT\(\*\)\s+as\s+count\s+FROM\s+\S*py_monthend/i.test(sql)) return [[{ count: 0 }], []];
    if (/^\s*CALL\s+py_py37Monthend/i.test(sql)) return [[[{ status: "SUCCESS" }], []], []];
    if (/INSERT INTO py_payhistory/i.test(sql) && /'PY02'/.test(sql)) {
      if (taxError) throw Object.assign(new Error(taxError), { code: "ER_TEST" });
      return [{ affectedRows: 7 }, []];
    }
    if (/^\s*UPDATE py_stdrate/i.test(sql)) return [{ affectedRows: 1 }, []];
    if (/^\s*INSERT INTO py_monthend/i.test(sql)) return [{ affectedRows: 1 }, []];
    if (/py_performance_log/i.test(sql)) return [[{ records_processed: 10, execution_time_ms: 1500 }], []];
    return [[], []];
  };
}

async function runMonthend(opts) {
  pool.captured.length = 0;
  pool.responder = monthendResponder(opts);
  const res = fakeRes();
  const handler = findHandler("post", "/process-monthend");
  await handler({ current_class: "hicaddata", user_id: "U1", user_fullname: "Test User" }, res);
  const sqls = pool.captured.map((c) => c.sql);
  return { res, sqls };
}

test.afterEach(() => {
  pool.responder = null;
});

test("saveTaxToHistory copies his_taxmth for the month as PY02, overwriting", async () => {
  pool.captured.length = 0;
  pool.responder = () => [{ affectedRows: 3 }, []];
  const conn = { query: pool.query };
  const rows = await saveTaxToHistory(conn, 5, 2026);
  assert.equal(rows, 3);
  const { sql, params } = pool.captured[0];
  assert.match(sql, /INSERT INTO py_payhistory/);
  assert.match(sql, /'PY02'/);
  assert.match(sql, /amtthismth5, totpaidtodate5/);
  assert.match(sql, /IFNULL\(mc\.his_taxmth, 0\)/);
  assert.match(sql, /WHERE mc\.his_type = \?/);
  assert.match(sql, /ON DUPLICATE KEY UPDATE\s+amtthismth5 = VALUES\(amtthismth5\)/);
  assert.doesNotMatch(sql, /amtthismth5\s*\+/, "must overwrite, never add");
  assert.deepEqual(params, [2026, 5]);
});

test("saveTaxToHistory refuses a month or year that is not a whole number", async () => {
  const conn = { query: async () => assert.fail("no SQL expected") };
  for (const [m, y] of [[0, 2026], [13, 2026], ["5x", 2026], [5, "20x6"], [1.5, 2026]]) {
    await assert.rejects(saveTaxToHistory(conn, m, y), /Invalid month-end period/);
  }
});

test("saveTaxStep turns a failure into a warning naming the month and the script", async () => {
  const conn = { query: async () => { throw new Error("Table locked"); } };
  const out = await saveTaxStep(conn, 5, 2026, "dia-monthend-tax-to-history.sql");
  assert.equal(out.rows, 0);
  assert.match(out.warning, /5\/2026/);
  assert.match(out.warning, /Table locked/);
  assert.match(out.warning, /dia-monthend-tax-to-history\.sql/);
});

test("month-end saves tax right after py_py37Monthend, on the same connection", async () => {
  const { res, sqls } = await runMonthend();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  assert.deepEqual(res.body.warnings, []);
  assert.equal(res.body.data.taxRowsAffected, 7);

  const call = sqls.findIndex((s) => /^\s*CALL\s+py_py37Monthend/i.test(s));
  const tax = sqls.findIndex((s) => /INSERT INTO py_payhistory/i.test(s) && /'PY02'/.test(s));
  const bt05 = sqls.findIndex((s) => /^\s*UPDATE py_stdrate/i.test(s));
  assert.ok(call >= 0 && tax === call + 1, "tax step follows the procedure");
  assert.ok(bt05 > tax, "tax is saved before the period moves on");
  assert.equal(pool.captured[tax].params[1], 5, "uses the month being closed");
});

test("a failed tax step still completes month-end, with a warning", async () => {
  const { res, sqls } = await runMonthend({ taxError: "Duplicate column" });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  assert.equal(res.body.warnings.length, 1);
  assert.match(res.body.warnings[0], /Duplicate column/);
  assert.equal(res.body.data.taxRowsAffected, 0);
  assert.ok(sqls.some((s) => /^\s*UPDATE py_stdrate/i.test(s)), "period still advanced");
  assert.ok(sqls.some((s) => /^\s*INSERT INTO py_monthend/i.test(s)), "month-end still recorded");
});
