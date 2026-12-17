// ============================================================================
// services/helpers/monthendTaxHistory.js
//
// Month-end: save the month's tax (PAYE) to py_payhistory as PY02.
//
// PAYE is calculated into py_mastercum.his_taxmth (one row per staff per
// month, his_type = month). py_py37Monthend copies pay elements and net pay
// (PY01) to py_payhistory but, as far as this code base shows, never tax, so
// reports for a closed month had no tax line once py_mastercum no longer
// held that month. The procedure's body is not in this repository (and
// differs from DSA's), so instead of replacing it this step runs right after
// it, on the same connection, from routes/administration/monthendProcessing.js.
//
// It overwrites (never adds), so running it twice, or after a procedure that
// already saves PY02, changes nothing. Tax to date goes in totpaidtodate<N>.
// config/sql/dia-monthend-tax-to-history.sql backfills the months closed
// before this step existed.
// ============================================================================

// Returns MySQL's affected-row count (with ON DUPLICATE KEY UPDATE an
// updated row counts 2 and an unchanged one 0 or 1), not a count of staff.
async function saveTaxToHistory(connection, month, year) {
  const m = Number(month);
  const y = Number(year);
  if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y)) {
    throw new Error(`Invalid month-end period ${month}/${year}`);
  }
  const [result] = await connection.query(
    `INSERT INTO py_payhistory (
        his_empno, his_year, his_type, createdby, datecreated,
        amtthismth${m}, totpaidtodate${m}
     )
     SELECT mc.his_empno, ?, 'PY02', mc.createdby, mc.datecreated,
            IFNULL(mc.his_taxmth, 0), IFNULL(mc.his_taxtodate, 0)
       FROM py_mastercum mc
      WHERE mc.his_type = ?
        AND IFNULL(mc.his_taxmth, 0) <> 0
     ON DUPLICATE KEY UPDATE
        amtthismth${m} = VALUES(amtthismth${m}),
        totpaidtodate${m} = VALUES(totpaidtodate${m})`,
    [y, m],
  );
  return result && typeof result.affectedRows === "number" ? result.affectedRows : 0;
}

/**
 * Month-end step: run saveTaxToHistory and never fail month-end because of it.
 * py_py37Monthend has already committed its own work when this runs, so a
 * failure here is returned as a warning for the reply (and logged) instead of
 * being thrown. The backfill script for the app re-saves any month missed.
 *
 * Returns { rows, warning } where warning is null on success.
 */
async function saveTaxStep(connection, month, year, scriptName) {
  try {
    const rows = await saveTaxToHistory(connection, month, year);
    console.log(`✅ Tax (PY02) saved to pay history (${rows} affected)`);
    return { rows, warning: null };
  } catch (err) {
    console.error("⚠️  Saving tax (PY02) to pay history failed:", err);
    const fix = scriptName ? ` Run config/sql/${scriptName} to save it.` : "";
    return {
      rows: 0,
      warning:
        `Month-end completed, but the tax for ${month}/${year} was not saved to ` +
        `pay history (${err.message}). Reports for this month will show no tax ` +
        `once the month leaves the cumulative table.${fix}`,
    };
  }
}

module.exports = { saveTaxToHistory, saveTaxStep };
