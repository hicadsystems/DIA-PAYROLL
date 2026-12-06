// ============================================================================
// Running Cost (DIA)
// ============================================================================
// Not payroll: the agency's list of regular monthly expenses, kept in the
// main database whichever class is logged into:
//   py_operation    the register (one line per expense: reference number,
//                   description, amount, bank/branch or CASH, account,
//                   location, remark, exit date)
//   py_operhistory  what was generated for each month (YYYYMM)
//
//   Register             add / change / list; only a super admin deletes,
//                        everyone else sets an exit date
//   Month-end generation copies the expenses still in force into the history
//                        for a month (asks before redoing a month)
//   Reports              bank schedule (bank codes not starting CASH) or
//                        cash schedule (bank code starting CASH), detail or
//                        summary
//   Monthly variance     each expense this month against the month before
//
// Each page needs its own menu (Role Management); a super admin has them all.
// ============================================================================
const express = require("express");
const ExcelJS = require("exceljs");
const pool = require("../../config/db");
const verifyToken = require("../../middware/authentication");
const { requireAdminMenu, adminAccess } = require("../../middware/adminAuth");
const { getConfig } = require("../../config/db-config");
const superAdmin = require("../../lib/superAdmin");
const chromiumPdfGenerator = require("../../lib/chromiumPdfGenerator");

const router = express.Router();

const ORG = { title: "DEFENCE INTELLIGENCE AGENCY", subtitle: "ASOKORO - ABUJA", dark: "FF14532D", header: "FF15803D" };
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MENU = {
  parent: { key: "running-cost", name: "Running Cost" },
  items: [
    { key: "running-cost-register", name: "Operational Details" },
    { key: "running-cost-generate", name: "Month End Generation" },
    { key: "running-cost-reports", name: "Running Cost Reports" },
    { key: "running-cost-variance", name: "Monthly Variance" },
  ],
};

const qid = (name) => "`" + String(name).replace(/`/g, "``") + "`";
const locationTable = () => `${qid(pool.getMasterDb())}.py_location`;
const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (n) => Math.round(n * 100) / 100;
const isCash = (bankcode) => String(bankcode || "").trim().toUpperCase().startsWith("CASH");
const dateOnly = (d) => {
  if (!d) return null;
  if (d instanceof Date) {
    if (isNaN(d)) return null;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  const s = String(d).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !s.startsWith("0000") ? s : null;
};
const fail = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });

// ── periods ─────────────────────────────────────────────────────────────────
function parsePeriod(src) {
  const year = parseInt(src.year, 10);
  const month = parseInt(src.month, 10);
  if (!(year >= 1990 && year <= 2200) || !(month >= 1 && month <= 12)) return null;
  const code = `${year}${String(month).padStart(2, "0")}`;
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  return {
    year,
    month,
    code,
    label: `${MONTHS[month - 1]} ${year}`,
    lastDay: dateOnly(new Date(year, month, 0)),
    prev: { code: `${prevYear}${String(prevMonth).padStart(2, "0")}`, label: `${MONTHS[prevMonth - 1]} ${prevYear}` },
  };
}

async function currentPeriod() {
  try {
    const [rows] = await pool.query("SELECT ord, mth FROM py_stdrate WHERE type = 'BT05' LIMIT 1");
    if (rows.length && parsePeriod({ year: rows[0].ord, month: rows[0].mth })) {
      return { year: parseInt(rows[0].ord, 10), month: parseInt(rows[0].mth, 10) };
    }
  } catch {
    /* fall back to today */
  }
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

// ── first use: tables and menu entries ──────────────────────────────────────
// The tables come with the DIA database; they are created only if missing.
// The menu entries are added once and given to the super-admin roles, who can
// give them to other roles in Role Management.
let setupDone = null;
async function ensureSetup() {
  if (setupDone) return setupDone;
  const run = (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS py_operation (
      opnumb VARCHAR(20) NOT NULL,
      opdesc VARCHAR(50) DEFAULT NULL,
      opbank VARCHAR(15) DEFAULT NULL,
      opbankbr VARCHAR(15) DEFAULT NULL,
      oploc VARCHAR(15) DEFAULT NULL,
      opacno VARCHAR(15) DEFAULT NULL,
      opamt DECIMAL(19,4) DEFAULT NULL,
      opremark VARCHAR(50) DEFAULT NULL,
      exitdate DATE DEFAULT NULL,
      PRIMARY KEY (opnumb)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await pool.query(`CREATE TABLE IF NOT EXISTS py_operhistory (
      opcode VARCHAR(20) DEFAULT NULL,
      opdesc VARCHAR(50) DEFAULT NULL,
      opperiod VARCHAR(6) DEFAULT NULL,
      opamt DECIMAL(19,4) DEFAULT NULL,
      KEY idx_operhistory_period (opperiod)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    const added = [];
    const idOf = async (key) => {
      const [r] = await pool.query("SELECT id FROM menu_items WHERE menu_key = ? LIMIT 1", [key]);
      return r.length ? r[0].id : null;
    };
    let parentId = await idOf(MENU.parent.key);
    if (!parentId) {
      const [[{ n }]] = await pool.query("SELECT COALESCE(MAX(menu_order), 0) + 1 AS n FROM menu_items WHERE parent_id IS NULL");
      const [r] = await pool.query(
        "INSERT INTO menu_items (menu_key, menu_name, parent_id, menu_order, menu_type) VALUES (?, ?, NULL, ?, 'menu')",
        [MENU.parent.key, MENU.parent.name, n],
      );
      parentId = r.insertId;
      added.push(parentId);
    }
    for (const [i, item] of MENU.items.entries()) {
      if (await idOf(item.key)) continue;
      const [r] = await pool.query(
        "INSERT INTO menu_items (menu_key, menu_name, parent_id, menu_order, menu_type) VALUES (?, ?, ?, ?, 'item')",
        [item.key, item.name, parentId, i + 1],
      );
      added.push(r.insertId);
    }
    if (added.length) {
      await superAdmin.refresh(true);
      const [roles] = await pool.query("SELECT id, name FROM roles");
      const grantTo = roles.filter((r) => superAdmin.isSuperAdminRole(r.name));
      for (const role of grantTo) {
        for (const menuId of added) {
          await pool.query(
            `INSERT INTO role_menu_permissions (role_id, menu_item_id)
             SELECT ?, ? FROM DUAL WHERE NOT EXISTS
               (SELECT 1 FROM role_menu_permissions WHERE role_id = ? AND menu_item_id = ?)`,
            [role.id, menuId, role.id, menuId],
          );
        }
      }
      console.log(
        `✅ Running Cost menu added (${added.length} entries), given to: ${grantTo.map((r) => r.name).join(", ") || "no role (tick it in Role Management)"}`,
      );
    }
  })();
  setupDone = run;
  run.catch((err) => {
    setupDone = null; // try again on the next request
    console.error("⚠️  Running Cost setup:", err.message);
  });
  return run;
}

// Whether this login is the Running Cost class. As in the legacy system the
// menu shows only there, and that class shows no payroll menus
// (runningCostOnly). With no Running Cost database configured the menu is
// shown in every class and nothing else is hidden.
router.get("/context", verifyToken, async (req, res) => {
  try {
    await ensureSetup().catch(() => {});
    const cfg = await getConfig();
    const rcDb = cfg && cfg.databases ? cfg.databases["Running Cost"] : null;
    const inClass = !!rcDb && String(req.current_class || "").toLowerCase() === String(rcDb).toLowerCase();
    res.json({
      success: true,
      runningCostClass: !rcDb || inClass,
      runningCostOnly: inClass,
      period: await currentPeriod(),
    });
  } catch (err) {
    console.error("❌ Running Cost context:", err.message);
    fail(res, 500, "Could not read the Running Cost settings");
  }
});

// ── register ────────────────────────────────────────────────────────────────
const canRegister = [verifyToken, requireAdminMenu("running-cost-register")];

const REGISTER_SQL = `
  SELECT o.opnumb, o.opdesc, o.opamt, o.opbank, o.opbankbr, o.oploc, o.opacno, o.opremark, o.exitdate,
         bn.bankname, b.branchname, l.locdesc
  FROM py_operation o
  LEFT JOIN (SELECT bankcode, MAX(bankname) AS bankname FROM py_bank GROUP BY bankcode) bn ON bn.bankcode = o.opbank
  LEFT JOIN py_bank b ON b.bankcode = o.opbank AND b.branchcode = o.opbankbr
  LEFT JOIN (SELECT loccode, MAX(locdesc) AS locdesc FROM __LOC__ GROUP BY loccode) l ON l.loccode = o.oploc`;
const registerSql = () => REGISTER_SQL.replace("__LOC__", locationTable());
const shapeOperation = (r) => ({ ...r, opamt: num(r.opamt), exitdate: dateOnly(r.exitdate) });

router.get("/lookups", canRegister, async (req, res) => {
  try {
    const [banks] = await pool.query("SELECT bankcode, MAX(bankname) AS bankname FROM py_bank GROUP BY bankcode ORDER BY bankname, bankcode");
    const [branches] = await pool.query("SELECT bankcode, branchcode, branchname FROM py_bank ORDER BY bankcode, branchname, branchcode");
    const [locations] = await pool.query(`SELECT loccode, MAX(locdesc) AS locdesc FROM ${locationTable()} GROUP BY loccode ORDER BY locdesc, loccode`);
    res.json({ success: true, banks, branches, locations });
  } catch (err) {
    console.error("❌ Running Cost lookups:", err.message);
    fail(res, 500, "Could not load banks and locations");
  }
});

router.get("/operations", canRegister, async (req, res) => {
  try {
    const [rows] = await pool.query(registerSql() + " ORDER BY o.opnumb");
    res.json({ success: true, data: rows.map(shapeOperation) });
  } catch (err) {
    console.error("❌ Running Cost list:", err.message);
    fail(res, 500, "Could not load the running cost register");
  }
});

router.get("/operations/:opnumb", canRegister, async (req, res) => {
  try {
    const [rows] = await pool.query(registerSql() + " WHERE o.opnumb = ? LIMIT 1", [req.params.opnumb]);
    if (!rows.length) return fail(res, 404, "Record not found");
    res.json({ success: true, data: shapeOperation(rows[0]) });
  } catch (err) {
    console.error("❌ Running Cost read:", err.message);
    fail(res, 500, "Could not load the record");
  }
});

async function validateOperation(body, opnumbFromUrl) {
  const errors = [];
  const text = (v) => (v == null ? "" : String(v).trim());
  const rec = {
    opnumb: text(opnumbFromUrl != null ? opnumbFromUrl : body.opnumb),
    opdesc: text(body.opdesc),
    opacno: text(body.opacno),
    opbank: text(body.opbank),
    opbankbr: text(body.opbankbr),
    oploc: text(body.oploc),
    opremark: text(body.opremark),
    exitdate: text(body.exitdate),
  };
  const amountText = text(body.opamt).replace(/,/g, "");
  rec.opamt = /^-?\d+(\.\d+)?$/.test(amountText) ? round2(parseFloat(amountText)) : NaN;

  if (!rec.opnumb) errors.push("Reference number must be present");
  else if (rec.opnumb.length > 20) errors.push("Reference number: at most 20 characters");
  if (!rec.opdesc) errors.push("Description must be present");
  else if (rec.opdesc.length > 50) errors.push("Description: at most 50 characters");
  if (!(rec.opamt > 0)) errors.push("Amount must be present (a number above zero)");
  else if (rec.opamt >= 1e15) errors.push("Amount is too large");
  if (!rec.opbank) errors.push("Bank must be present");
  if (!rec.opbankbr) errors.push("Bank branch must be present");
  if (rec.opacno.length > 15) errors.push("Account number: at most 15 characters");
  if (rec.opremark.length > 50) errors.push("Remark: at most 50 characters");
  if (rec.exitdate) {
    const d = new Date(rec.exitdate + "T00:00:00");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rec.exitdate) || isNaN(d) || dateOnly(d) !== rec.exitdate) errors.push("Exit date is not a valid date");
  }
  if (rec.opbank && rec.opbankbr) {
    const [b] = await pool.query("SELECT 1 FROM py_bank WHERE bankcode = ? AND branchcode = ? LIMIT 1", [rec.opbank, rec.opbankbr]);
    if (!b.length) errors.push(`Bank ${rec.opbank} has no branch ${rec.opbankbr}`);
  }
  if (rec.oploc) {
    const [l] = await pool.query(`SELECT 1 FROM ${locationTable()} WHERE loccode = ? LIMIT 1`, [rec.oploc]);
    if (!l.length) errors.push(`Location ${rec.oploc} is not known`);
  }
  rec.exitdate = rec.exitdate || null;
  for (const k of ["opacno", "oploc", "opremark"]) rec[k] = rec[k] || null;
  return { rec, errors };
}

router.post("/operations", canRegister, async (req, res) => {
  try {
    const { rec, errors } = await validateOperation(req.body || {});
    if (errors.length) return fail(res, 400, errors[0], { errors });
    const [dup] = await pool.query("SELECT 1 FROM py_operation WHERE opnumb = ? LIMIT 1", [rec.opnumb]);
    if (dup.length) return fail(res, 409, `Reference number ${rec.opnumb} is already used`);
    await pool.query(
      `INSERT INTO py_operation (opnumb, opdesc, opamt, opacno, opbank, opbankbr, oploc, opremark, exitdate)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [rec.opnumb, rec.opdesc, rec.opamt, rec.opacno, rec.opbank, rec.opbankbr, rec.oploc, rec.opremark, rec.exitdate],
    );
    res.status(201).json({ success: true, message: `${rec.opnumb} added`, data: rec });
  } catch (err) {
    console.error("❌ Running Cost add:", err.message);
    fail(res, 500, "Could not save the record");
  }
});

router.put("/operations/:opnumb", canRegister, async (req, res) => {
  try {
    const { rec, errors } = await validateOperation(req.body || {}, req.params.opnumb);
    if (errors.length) return fail(res, 400, errors[0], { errors });
    const [r] = await pool.query(
      `UPDATE py_operation SET opdesc = ?, opamt = ?, opacno = ?, opbank = ?, opbankbr = ?, oploc = ?, opremark = ?, exitdate = ?
       WHERE opnumb = ?`,
      [rec.opdesc, rec.opamt, rec.opacno, rec.opbank, rec.opbankbr, rec.oploc, rec.opremark, rec.exitdate, rec.opnumb],
    );
    if (!r.affectedRows) return fail(res, 404, "Record not found");
    res.json({ success: true, message: `${rec.opnumb} updated`, data: rec });
  } catch (err) {
    console.error("❌ Running Cost update:", err.message);
    fail(res, 500, "Could not save the record");
  }
});

router.delete("/operations/:opnumb", canRegister, async (req, res) => {
  try {
    const access = await adminAccess(req, ["running-cost-register"]);
    if (!access.superAdmin) {
      return fail(res, 403, "Only a super admin can delete. Supply the exit date and update instead.");
    }
    const [r] = await pool.query("DELETE FROM py_operation WHERE opnumb = ?", [req.params.opnumb]);
    if (!r.affectedRows) return fail(res, 404, "Record not found");
    console.log(`Running Cost ${req.params.opnumb} deleted by ${req.user_fullname || req.user_id}`);
    res.json({ success: true, message: `${req.params.opnumb} deleted` });
  } catch (err) {
    console.error("❌ Running Cost delete:", err.message);
    fail(res, 500, "Could not delete the record");
  }
});

router.get("/operations-print", canRegister, async (req, res) => {
  try {
    const [rows] = await pool.query(registerSql() + " ORDER BY o.opnumb");
    const data = rows.map(shapeOperation);
    await sendReport(res, {
      format: req.query.format,
      filename: "running_cost_register",
      title: "RUNNING COST - LIST OF OPERATIONAL EXPENSES",
      subtitle: `${data.length} record(s), printed ${new Date().toLocaleDateString("en-GB")}`,
      landscape: true,
      columns: [
        { key: "sn", header: "S/N", width: 6 },
        { key: "opnumb", header: "Ref. No.", width: 12 },
        { key: "opdesc", header: "Description", width: 34 },
        { key: "opamt", header: "Amount", width: 16, money: true },
        { key: "bank", header: "Bank", width: 24 },
        { key: "branch", header: "Branch", width: 20 },
        { key: "opacno", header: "Account No.", width: 14, text: true },
        { key: "location", header: "Location", width: 18 },
        { key: "exitdate", header: "Exit Date", width: 12 },
        { key: "opremark", header: "Remark", width: 24 },
      ],
      groups: [
        {
          rows: data.map((r, i) => ({
            ...r,
            sn: i + 1,
            bank: r.bankname || r.opbank || "",
            branch: r.branchname || r.opbankbr || "",
            location: r.locdesc || r.oploc || "",
            exitdate: r.exitdate ? r.exitdate.split("-").reverse().join("/") : "",
          })),
        },
      ],
      totals: ["opamt"],
    });
  } catch (err) {
    console.error("❌ Running Cost register print:", err.message);
    if (!res.headersSent) fail(res, 500, "Could not produce the list");
  }
});

// ── month-end generation ────────────────────────────────────────────────────
const canGenerate = [verifyToken, requireAdminMenu("running-cost-generate")];
const canSeeHistory = [verifyToken, requireAdminMenu("running-cost-generate", "running-cost-reports")];

async function historyRows(code) {
  const [rows] = await pool.query(
    "SELECT opcode, opdesc, opamt FROM py_operhistory WHERE opperiod = ? ORDER BY opcode",
    [code],
  );
  return rows.map((r) => ({ ...r, opamt: num(r.opamt) }));
}

router.post("/generate", canGenerate, async (req, res) => {
  try {
    const p = parsePeriod(req.body || {});
    if (!p) return fail(res, 400, "Year and month must be supplied");
    const replace = req.body.replace === true;
    const [[{ n: existing }]] = await pool.query("SELECT COUNT(*) AS n FROM py_operhistory WHERE opperiod = ?", [p.code]);
    if (existing && !replace) {
      return fail(res, 409, `Data already generated for ${p.label} (${existing} lines). Generate it again?`, {
        exists: existing,
        period: p.code,
      });
    }
    let generated = 0;
    await pool.transaction(async (conn) => {
      await conn.query("DELETE FROM py_operhistory WHERE opperiod = ?", [p.code]);
      // In force: no exit date, or an exit date after the month
      const [r] = await conn.query(
        `INSERT INTO py_operhistory (opcode, opdesc, opperiod, opamt)
         SELECT opnumb, opdesc, ?, opamt FROM py_operation
         WHERE exitdate IS NULL OR YEAR(exitdate) = 0 OR exitdate > ?
         ORDER BY opnumb`,
        [p.code, p.lastDay],
      );
      generated = r.affectedRows;
    });
    const rows = await historyRows(p.code);
    res.json({
      success: true,
      message: `${generated} expense(s) generated for ${p.label}${existing ? ` (replacing ${existing})` : ""}`,
      period: p.code,
      label: p.label,
      data: rows,
      total: round2(rows.reduce((s, r) => s + r.opamt, 0)),
    });
  } catch (err) {
    console.error("❌ Running Cost generation:", err.message);
    fail(res, 500, "Generation failed");
  }
});

router.get("/history", canSeeHistory, async (req, res) => {
  try {
    const p = parsePeriod(req.query);
    if (!p) return fail(res, 400, "Year and month must be supplied");
    const rows = await historyRows(p.code);
    res.json({ success: true, period: p.code, label: p.label, data: rows, total: round2(rows.reduce((s, r) => s + r.opamt, 0)) });
  } catch (err) {
    console.error("❌ Running Cost history:", err.message);
    fail(res, 500, "Could not load the month");
  }
});

// ── bank / cash schedules ───────────────────────────────────────────────────
const canReport = [verifyToken, requireAdminMenu("running-cost-reports")];

async function scheduleRows(code) {
  const [rows] = await pool.query(
    `SELECT h.opcode, h.opdesc, h.opamt, o.opbank, o.opbankbr, o.opacno, o.opremark, o.oploc,
            bn.bankname, b.branchname, l.locdesc
     FROM py_operhistory h
     LEFT JOIN py_operation o ON o.opnumb = h.opcode
     LEFT JOIN (SELECT bankcode, MAX(bankname) AS bankname FROM py_bank GROUP BY bankcode) bn ON bn.bankcode = o.opbank
     LEFT JOIN py_bank b ON b.bankcode = o.opbank AND b.branchcode = o.opbankbr
     LEFT JOIN (SELECT loccode, MAX(locdesc) AS locdesc FROM ${locationTable()} GROUP BY loccode) l ON l.loccode = o.oploc
     WHERE h.opperiod = ?
     ORDER BY h.opcode`,
    [code],
  );
  return rows.map((r) => ({
    ...r,
    opamt: num(r.opamt),
    bank: r.bankname || r.opbank || "Not in the register",
    branch: r.branchname || r.opbankbr || "",
    location: r.locdesc || r.oploc || "",
  }));
}

router.get("/schedule", canReport, async (req, res) => {
  try {
    const p = parsePeriod(req.query);
    if (!p) return fail(res, 400, "Year and month must be supplied");
    const type = String(req.query.type || "").toLowerCase();
    if (!["bank", "cash"].includes(type)) return fail(res, 400, "Report requirement (Bank or Cash) must be supplied");
    const summary = req.query.summary === "1" || req.query.summary === "true";
    const all = await scheduleRows(p.code);
    if (!all.length) return fail(res, 404, `Sorry, no data found for ${p.label}. Generate the month first.`);
    const rows = all.filter((r) => (type === "cash" ? isCash(r.opbank) : !isCash(r.opbank)));
    if (!rows.length) return fail(res, 404, `No ${type} payments in ${p.label}`);

    const title = `RUNNING COST - ${type === "cash" ? "CASH" : "BANK"} SCHEDULE${summary ? " (SUMMARY)" : ""}`;
    const subtitle = `For the month of ${p.label}`;
    const keyOf = (r) => (type === "cash" ? r.location || "No location" : `${r.bank}|${r.branch}`);
    const grouped = new Map();
    for (const r of rows) {
      const k = keyOf(r);
      if (!grouped.has(k)) grouped.set(k, []);
      grouped.get(k).push(r);
    }
    const groupKeys = [...grouped.keys()].sort();

    if (summary) {
      const summaryRows = groupKeys.map((k, i) => {
        const list = grouped.get(k);
        const [bank, branch] = k.split("|");
        return {
          sn: i + 1,
          bank,
          branch: branch || "",
          location: k,
          count: list.length,
          opamt: round2(list.reduce((s, r) => s + r.opamt, 0)),
        };
      });
      const columns =
        type === "cash"
          ? [
              { key: "sn", header: "S/N", width: 6 },
              { key: "location", header: "Location", width: 34 },
              { key: "count", header: "No. of Items", width: 14 },
              { key: "opamt", header: "Amount", width: 18, money: true },
            ]
          : [
              { key: "sn", header: "S/N", width: 6 },
              { key: "bank", header: "Bank", width: 30 },
              { key: "branch", header: "Branch", width: 26 },
              { key: "count", header: "No. of Items", width: 14 },
              { key: "opamt", header: "Amount", width: 18, money: true },
            ];
      return sendReport(res, {
        format: req.query.format,
        filename: `running_cost_${type}_summary_${p.code}`,
        title,
        subtitle,
        columns,
        groups: [{ rows: summaryRows }],
        totals: ["count", "opamt"],
      });
    }

    const columns =
      type === "cash"
        ? [
            { key: "sn", header: "S/N", width: 6 },
            { key: "opcode", header: "Ref. No.", width: 12 },
            { key: "opdesc", header: "Description", width: 36 },
            { key: "opamt", header: "Amount", width: 18, money: true },
            { key: "opremark", header: "Remark", width: 26 },
          ]
        : [
            { key: "sn", header: "S/N", width: 6 },
            { key: "opcode", header: "Ref. No.", width: 12 },
            { key: "opdesc", header: "Description", width: 34 },
            { key: "opacno", header: "Account No.", width: 15, text: true },
            { key: "opamt", header: "Amount", width: 18, money: true },
            { key: "opremark", header: "Remark", width: 24 },
          ];
    return sendReport(res, {
      format: req.query.format,
      filename: `running_cost_${type}_schedule_${p.code}`,
      title,
      subtitle,
      columns,
      groups: groupKeys.map((k) => {
        const [bank, branch] = k.split("|");
        return {
          title: type === "cash" ? `Location: ${k}` : `Bank: ${bank}${branch ? ` — Branch: ${branch}` : ""}`,
          rows: grouped.get(k).map((r, i) => ({ ...r, sn: i + 1 })),
        };
      }),
      totals: ["opamt"],
    });
  } catch (err) {
    console.error("❌ Running Cost schedule:", err.message);
    if (!res.headersSent) fail(res, 500, "Could not produce the schedule");
  }
});

// ── monthly variance ────────────────────────────────────────────────────────
const canVariance = [verifyToken, requireAdminMenu("running-cost-variance")];

async function varianceRows(p) {
  const [rows] = await pool.query(
    `SELECT h.opcode, h.opdesc, h.opperiod, h.opamt, o.opbank
     FROM py_operhistory h LEFT JOIN py_operation o ON o.opnumb = h.opcode
     WHERE h.opperiod IN (?, ?)
     ORDER BY h.opcode`,
    [p.code, p.prev.code],
  );
  const byCode = new Map();
  for (const r of rows) {
    if (!byCode.has(r.opcode)) {
      byCode.set(r.opcode, { opcode: r.opcode, opdesc: r.opdesc, current: 0, previous: 0, type: isCash(r.opbank) ? "CASH" : "MANDATE" });
    }
    const v = byCode.get(r.opcode);
    if (r.opperiod === p.code) {
      v.current += num(r.opamt);
      v.opdesc = r.opdesc || v.opdesc;
    } else v.previous += num(r.opamt);
  }
  return [...byCode.values()].map((v) => ({
    ...v,
    current: round2(v.current),
    previous: round2(v.previous),
    difference: round2(v.current - v.previous),
  }));
}

router.get("/variance", canVariance, async (req, res) => {
  try {
    const p = parsePeriod(req.query);
    if (!p) return fail(res, 400, "Year and month must be supplied");
    const rows = await varianceRows(p);
    const sum = (k) => round2(rows.reduce((s, r) => s + r[k], 0));
    if (!req.query.format) {
      return res.json({
        success: true,
        period: p.code,
        label: p.label,
        previous: p.prev.label,
        data: rows,
        totals: { current: sum("current"), previous: sum("previous"), difference: sum("difference") },
      });
    }
    if (!rows.length) return fail(res, 404, `No data for ${p.label} or ${p.prev.label}`);
    return sendReport(res, {
      format: req.query.format,
      filename: `running_cost_variance_${p.code}`,
      title: "RUNNING COST - MONTHLY VARIANCE",
      subtitle: `${p.label} against ${p.prev.label}`,
      columns: [
        { key: "sn", header: "S/N", width: 6 },
        { key: "opcode", header: "Ref. No.", width: 12 },
        { key: "opdesc", header: "Description", width: 34 },
        { key: "type", header: "Type", width: 11 },
        { key: "current", header: p.label, width: 17, money: true },
        { key: "previous", header: p.prev.label, width: 17, money: true },
        { key: "difference", header: "Difference", width: 17, money: true },
      ],
      groups: [{ rows: rows.map((r, i) => ({ ...r, sn: i + 1 })) }],
      totals: ["current", "previous", "difference"],
    });
  } catch (err) {
    console.error("❌ Running Cost variance:", err.message);
    if (!res.headersSent) fail(res, 500, "Could not produce the variance");
  }
});

// ── report output (Excel or PDF) ────────────────────────────────────────────
const money = (n) => num(n).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function sendReport(res, spec) {
  const format = String(spec.format || "excel").toLowerCase() === "pdf" ? "pdf" : "excel";
  const allRows = spec.groups.flatMap((g) => g.rows);
  const totalOf = (rows, key) => rows.reduce((s, r) => s + num(r[key]), 0);
  const stamp = Date.now();

  if (format === "excel") {
    const wb = new ExcelJS.Workbook();
    wb.creator = ORG.title;
    wb.created = new Date();
    const ws = wb.addWorksheet("Report", { pageSetup: { orientation: spec.landscape ? "landscape" : "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
    const n = spec.columns.length;
    const banner = (rowNo, text, fill, size, bold = true) => {
      ws.mergeCells(rowNo, 1, rowNo, n);
      const c = ws.getCell(rowNo, 1);
      c.value = text;
      c.font = { name: "Arial", bold, size, color: { argb: fill ? "FFFFFFFF" : "FF000000" } };
      if (fill) c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
      c.alignment = { horizontal: "center", vertical: "middle" };
      ws.getRow(rowNo).height = size + 10;
    };
    banner(1, ORG.title, ORG.dark, 14);
    banner(2, ORG.subtitle, ORG.header, 11);
    banner(3, spec.title, null, 12);
    banner(4, spec.subtitle, null, 10, false);
    spec.columns.forEach((col, i) => (ws.getColumn(i + 1).width = col.width || 14));
    const border = { style: "thin", color: { argb: "FFD3D3D3" } };
    const grid = { top: border, left: border, bottom: border, right: border };
    let r = 6;
    const header = () => {
      const row = ws.getRow(r++);
      spec.columns.forEach((col, i) => {
        const c = row.getCell(i + 1);
        c.value = col.header;
        c.font = { name: "Arial", bold: true, size: 10, color: { argb: "FFFFFFFF" } };
        c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ORG.header } };
        c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
        c.border = grid;
      });
      row.height = 20;
    };
    const totalRow = (label, rows, bold = true) => {
      const row = ws.getRow(r++);
      row.getCell(1).value = label;
      spec.columns.forEach((col, i) => {
        const c = row.getCell(i + 1);
        if ((spec.totals || []).includes(col.key)) {
          c.value = round2(totalOf(rows, col.key));
          if (col.money) c.numFmt = "#,##0.00";
        }
        c.font = { name: "Arial", bold, size: 10 };
        c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF0FDF4" } };
        c.border = grid;
      });
    };
    for (const g of spec.groups) {
      if (g.title) {
        ws.mergeCells(r, 1, r, n);
        const c = ws.getCell(r, 1);
        c.value = g.title;
        c.font = { name: "Arial", bold: true, size: 10, color: { argb: ORG.dark } };
        r++;
      }
      header();
      for (const item of g.rows) {
        const row = ws.getRow(r++);
        spec.columns.forEach((col, i) => {
          const c = row.getCell(i + 1);
          const v = item[col.key];
          c.value = col.money ? round2(num(v)) : v == null ? "" : col.text ? String(v) : v;
          if (col.money) c.numFmt = "#,##0.00";
          if (col.text) c.numFmt = "@";
          c.font = { name: "Arial", size: 10 };
          c.border = grid;
        });
      }
      if (spec.groups.length > 1) totalRow("Sub-total", g.rows);
      r++;
    }
    if (spec.totals && spec.totals.length) totalRow("GRAND TOTAL", allRows);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename=${spec.filename}_${stamp}.xlsx`);
    await wb.xlsx.write(res);
    return res.end();
  }

  // One table, fixed column widths (from the Excel widths), so every group
  // and the totals line up; group titles are full-width rows.
  const widthSum = spec.columns.reduce((s, c) => s + (c.width || 14), 0);
  const colgroup = spec.columns.map((c) => `<col style="width:${(((c.width || 14) / widthSum) * 100).toFixed(2)}%">`).join("");
  const th = spec.columns.map((c) => `<th${c.money ? ' class="num"' : ""}>${esc(c.header)}</th>`).join("");
  const cells = (item) =>
    spec.columns
      .map((c) => (c.money ? `<td class="num">${money(item[c.key])}</td>` : `<td>${esc(item[c.key])}</td>`))
      .join("");
  const totals = (label, rows, cls) => {
    const first = spec.columns.findIndex((c) => (spec.totals || []).includes(c.key));
    const span = first > 0 ? first : 1;
    return (
      `<tr class="${cls}"><td colspan="${span}">${esc(label)}</td>` +
      spec.columns
        .slice(span)
        .map((c) =>
          (spec.totals || []).includes(c.key)
            ? `<td class="num">${c.money ? money(totalOf(rows, c.key)) : totalOf(rows, c.key)}</td>`
            : "<td></td>",
        )
        .join("") +
      "</tr>"
    );
  };
  const n = spec.columns.length;
  const body = spec.groups
    .map(
      (g) =>
        (g.title ? `<tr class="grp"><td colspan="${n}">${esc(g.title)}</td></tr>` : "") +
        g.rows.map((it) => `<tr>${cells(it)}</tr>`).join("") +
        (spec.groups.length > 1 ? totals("Sub-total", g.rows, "sub") : ""),
    )
    .join("");
  const grand = spec.totals && spec.totals.length ? totals("GRAND TOTAL", allRows, "tot") : "";
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; }
    body { font-family: Arial, Helvetica, sans-serif; font-size: 9pt; color: #111; margin: 0; width: ${spec.landscape ? 277 : 190}mm; }
    .head { text-align: center; margin-bottom: 8px; }
    .head h1 { margin: 0; font-size: 15pt; color: #14532d; letter-spacing: 1px; }
    .head h2 { margin: 2px 0; font-size: 10pt; color: #15803d; }
    .head .t { font-weight: bold; font-size: 11pt; margin-top: 6px; }
    .head .s { font-size: 9pt; color: #444; }
    table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    thead { display: table-header-group; }
    th { background: #15803d; color: #fff; padding: 4px; border: 1px solid #d3d3d3; font-size: 8.5pt; text-align: left; }
    td { padding: 3px 4px; border: 1px solid #d3d3d3; overflow-wrap: anywhere; }
    .num { text-align: right; white-space: nowrap; }
    tr { page-break-inside: avoid; }
    tr.grp td { font-weight: bold; color: #14532d; background: #fff; border-left: none; border-right: none; padding-top: 9px; }
    tr.sub td { font-weight: bold; background: #f0fdf4; }
    tr.tot td { font-weight: bold; background: #dcfce7; border-top: 2px solid #15803d; }
  </style></head><body>
    <div class="head"><h1>${esc(ORG.title)}</h1><h2>${esc(ORG.subtitle)}</h2>
    <div class="t">${esc(spec.title)}</div><div class="s">${esc(spec.subtitle)}</div></div>
    <table><colgroup>${colgroup}</colgroup><thead><tr>${th}</tr></thead><tbody>${body}${grand}</tbody></table>
  </body></html>`;
  const pdf = await chromiumPdfGenerator.withPage(
    async (page) => {
      await page.setContent(html, { waitUntil: "domcontentloaded", timeout: 60000 });
      return page.pdf({
        format: "A4",
        landscape: !!spec.landscape,
        printBackground: true,
        timeout: 60000,
        margin: { top: "10mm", right: "10mm", bottom: "12mm", left: "10mm" },
        displayHeaderFooter: true,
        headerTemplate: "<span></span>",
        footerTemplate:
          '<div style="font-size:7pt;width:100%;text-align:center;color:#666;">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>',
      });
    },
    { timeout: 120000 },
  );
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename=${spec.filename}_${stamp}.pdf`);
  return res.send(Buffer.from(pdf));
}

module.exports = router;
module.exports.parsePeriod = parsePeriod;
