const pool = require('../../config/db');

exports.runCalculations = async (year, month, user, userId) => {
  const startTime = Date.now();
  
  try {
    // Get current database from session
    const sessionId = userId.toString();
    const dbName = pool.getCurrentDatabase(sessionId);
    
    if (!dbName) {
      throw new Error('No database context found for user session');
    }
    
    console.log(`Running calculations in database: ${dbName} for user session: ${sessionId}`);
    
    // Get system configuration dynamically from py_paysystem
    const [systemConfig] = await pool.query(`
      SELECT comp_code, mthly_tax 
      FROM py_paysystem 
      LIMIT 1
    `);
    
    const compcode = systemConfig[0]?.comp_code || 'NAVY';
    const mthly_tax = systemConfig[0]?.mthly_tax || 'No';
    
    console.log(`System config - Company: ${compcode}, Monthly Tax: ${mthly_tax}`);
    
    // Run calculation procedure with dynamic parameters
    const procedures = [
      'py_calculate_pay'
    ];
    
    for (const py of procedures) {
      console.log(`Executing ${py}...`);
      await pool.query(`CALL ${py}(?, ?, ?, ?)`, [user, 500, compcode, mthly_tax]);
      console.log(`✅ ${py} completed`);
    }

    // Reconciliation: cumulative totals against the pay elements
    console.log('Fetching reconciliation data...');
    const recon = await exports.getReconciliation();
    
    const executionTime = Math.round((Date.now() - startTime) / 1000);

    console.log(`✅ Calculations completed in ${executionTime}s`);
    console.log(`Employees processed: ${recon.employee_count || 0}`);
    console.log(`Total net: ₦${parseFloat(recon.total_net_cumulative || 0).toLocaleString()}`);
    console.log(`Status: ${recon.reconciliation_status}`);

    return {
      year: recon.year || year,
      month: recon.month || month,
      database: dbName,
      employees_processed: parseInt(recon.employee_count) || 0,
      time_seconds: executionTime,
      system_config: {
        compcode,
        mthly_tax
      },
      reconciliation: {
        total_net_cumulative: parseFloat(recon.total_net_cumulative) || 0,
        total_net_detail: parseFloat(recon.total_net_detail) || 0,
        total_gross: parseFloat(recon.total_gross) || 0,
        total_tax: parseFloat(recon.total_tax) || 0,
        total_deductions: parseFloat(recon.total_deductions) || 0,
        total_allowances: parseFloat(recon.total_allowances) || 0,
        variance: parseFloat(recon.variance) || 0,
        status: recon.reconciliation_status,
        is_balanced: recon.reconciliation_status === 'BALANCED'
      }
    };
  } catch (err) {
    console.error('❌ Payroll calculation service error:', err);
    throw err;
  }
};
// Reconciliation for the Payroll Calculations page: net pay from the
// cumulative records against net pay worked out from the pay elements.
//
// Both sides count only the employees calculated this month (those with a
// py_mastercum row for the month). py_masterpayded also keeps the elements of
// staff who are not in this payroll (left, transferred, retired) with their
// old amounts; adding those in made the page show a variance while the
// control sheet balanced.
exports.getReconciliation = async () => {
  const [[period = {}]] = await pool.query(
    "SELECT ord, mth FROM py_stdrate WHERE type = 'BT05' LIMIT 1"
  );

  const [[cum = {}]] = await pool.query(
    `SELECT COUNT(DISTINCT his_empno)     AS employee_count,
            COALESCE(SUM(his_netmth), 0)   AS net,
            COALESCE(SUM(his_roundup), 0)  AS roundup,
            COALESCE(SUM(his_grossmth), 0) AS gross,
            COALESCE(SUM(his_taxmth), 0)   AS tax
       FROM py_mastercum
      WHERE his_type = ?`,
    [period.mth]
  );

  // PU is the rounding brought forward from last month: the calculation pays
  // it with the allowances (PT).
  const [[det = {}]] = await pool.query(
    `SELECT COALESCE(SUM(CASE WHEN LEFT(mp.his_type, 2) IN ('BP', 'BT') THEN mp.amtthismth END), 0) AS pay,
            COALESCE(SUM(CASE WHEN LEFT(mp.his_type, 2) IN ('PT', 'PU') THEN mp.amtthismth END), 0) AS allowances,
            COALESCE(SUM(CASE WHEN LEFT(mp.his_type, 2) = 'PR' THEN mp.amtthismth END), 0)          AS deductions,
            COALESCE(SUM(CASE WHEN LEFT(mp.his_type, 2) = 'PL' THEN mp.amtthismth END), 0)          AS loans
       FROM py_masterpayded mp
       INNER JOIN (SELECT DISTINCT his_empno FROM py_mastercum WHERE his_type = ?) mc
         ON mc.his_empno = mp.his_empno`,
    [period.mth]
  );

  const num = (v) => parseFloat(v) || 0;
  const r2 = (v) => Math.round(v * 100) / 100;

  const tax = num(cum.tax);
  const deductions = num(det.deductions) + num(det.loans); // PR and PL
  const netDetail = num(det.pay) + num(det.allowances) - deductions - tax;
  const variance = Math.abs(num(cum.net) + num(cum.roundup) - netDetail);

  return {
    year: period.ord,
    month: period.mth,
    employee_count: num(cum.employee_count),
    total_net_cumulative: r2(num(cum.net)),
    total_net_detail: r2(netDetail),
    total_gross: r2(num(cum.gross)),
    total_tax: r2(tax),
    total_deductions: r2(deductions),
    total_allowances: r2(num(det.allowances)),
    variance: r2(variance),
    reconciliation_status: variance < 1 ? 'BALANCED' : 'VARIANCE_DETECTED',
  };
};
