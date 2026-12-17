-- =====================================================================
-- DIA: BACKFILL TAX (PY02) INTO PAY HISTORY FOR THIS PAYROLL YEAR
-- ---------------------------------------------------------------------
-- THE PROBLEM
--   PAYE is calculated into py_mastercum (his_taxmth, one row per staff
--   per month, his_type = month). Month-end (py_py37Monthend) copies pay
--   elements and net pay (PY01) to py_payhistory, but not tax, so
--   py_payhistory had no PY02 line. Reports for a closed month therefore
--   showed no tax once that month left py_mastercum.
--
--   From this release, month-end saves PY02 itself (the step in
--   routes/administration/monthendProcessing.js, right after
--   py_py37Monthend). This script fills in the months of the current
--   payroll year that were closed before that.
--
-- WHAT IT DOES (in the database you select with USE)
--   1. Checks that py_payhistory has a unique key on exactly
--      (his_empno, his_year, his_type). Without it the script stops and
--      changes nothing, because the copy relies on that key to overwrite.
--   2. For each month already closed this payroll year (1 up to the BT05
--      month minus 1), copies that month's tax from py_mastercum into
--      py_payhistory as PY02, with tax to date in totpaidtodate<N>.
--      It overwrites, never adds, so running it twice changes nothing.
--   3. Shows, per month, the tax in py_mastercum next to the PY02 total
--      now in py_payhistory. The two should be equal.
--
--   Earlier years cannot be backfilled: their tax is no longer in
--   py_mastercum. py_py37Monthend is NOT replaced or changed: DIA's
--   procedure also updates py_payded (amttd, nomth, mak1), and this
--   script touches only py_payhistory.
--
-- HOW TO RUN
--   1. Take a backup first.
--   2. List the payroll class databases:
--        SELECT classcode, classname, db_name FROM hicaddata.py_payrollclass;
--      (the code refers to the master database as hicaddata; if DIA's
--      master database has another name on the server, use that).
--   3. For EACH class database, select it and run the rest of this
--      script, for example in the mysql command line:
--        USE <class database>;
--        SOURCE config/sql/dia-monthend-tax-to-history.sql;
--   4. Look at the check at the bottom: tax_in_mastercum and
--      py02_in_payhistory should be equal for every month listed.
--   If the script stops with an error, nothing was written; remove the
--   helper it left behind with DROP PROCEDURE IF EXISTS tmp_backfill_py02;
-- =====================================================================

DELIMITER $$

DROP PROCEDURE IF EXISTS tmp_backfill_py02$$
CREATE PROCEDURE tmp_backfill_py02()
BEGIN
    DECLARE v_year SMALLINT DEFAULT NULL;
    DECLARE v_curmonth TINYINT DEFAULT NULL;
    DECLARE v_keys INT DEFAULT 0;
    DECLARE m TINYINT DEFAULT 1;

    -- Any error: undo this run's writes and stop. Without this, a client
    -- that carries on after an error (Workbench, mysql --force) would
    -- commit the months already copied at the next statement.
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;

    -- 1. py_payhistory must have a unique key on (his_empno, his_year, his_type)
    SELECT COUNT(*) INTO v_keys
      FROM (SELECT INDEX_NAME
              FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = 'py_payhistory'
               AND NON_UNIQUE = 0
             GROUP BY INDEX_NAME
            HAVING GROUP_CONCAT(LOWER(COLUMN_NAME) ORDER BY LOWER(COLUMN_NAME))
                   = 'his_empno,his_type,his_year') k;
    IF v_keys = 0 THEN
        SIGNAL SQLSTATE '45000'
           SET MESSAGE_TEXT = 'py_payhistory has no unique key on (his_empno, his_year, his_type): nothing changed';
    END IF;

    -- Current payroll period
    SELECT ord, mth INTO v_year, v_curmonth
      FROM py_stdrate WHERE type = 'BT05' LIMIT 1;
    IF v_year IS NULL OR v_curmonth IS NULL OR v_curmonth < 1 OR v_curmonth > 12 THEN
        SIGNAL SQLSTATE '45000'
           SET MESSAGE_TEXT = 'No valid BT05 period in py_stdrate: nothing changed';
    END IF;

    -- 2. Months already closed this payroll year (1 .. current month - 1)
    START TRANSACTION;
    WHILE m < v_curmonth DO
        SET @sql = CONCAT('
            INSERT INTO py_payhistory (
                his_empno, his_year, his_type, createdby, datecreated,
                amtthismth', m, ', totpaidtodate', m, '
            )
            SELECT mc.his_empno, ', v_year, ', ''PY02'', mc.createdby, mc.datecreated,
                   IFNULL(mc.his_taxmth, 0), IFNULL(mc.his_taxtodate, 0)
              FROM py_mastercum mc
             WHERE mc.his_type = ', m, '
               AND IFNULL(mc.his_taxmth, 0) <> 0
            ON DUPLICATE KEY UPDATE
                amtthismth', m, ' = VALUES(amtthismth', m, '),
                totpaidtodate', m, ' = VALUES(totpaidtodate', m, ')
        ');
        PREPARE stmt FROM @sql;
        EXECUTE stmt;
        DEALLOCATE PREPARE stmt;
        SET m = m + 1;
    END WHILE;
    COMMIT;
END$$

DELIMITER ;

SELECT DATABASE() AS backfilling_database;
CALL tmp_backfill_py02();
DROP PROCEDURE IF EXISTS tmp_backfill_py02;

-- =====================================================================
-- 3. Check: tax per closed month of this payroll year, in py_mastercum
--    and as PY02 in py_payhistory. The two columns should be equal.
-- =====================================================================
SELECT m.mth AS month,
       (SELECT ROUND(SUM(his_taxmth), 2) FROM py_mastercum WHERE his_type = m.mth) AS tax_in_mastercum,
       ROUND(SUM(CASE m.mth
           WHEN 1 THEN ph.amtthismth1 WHEN 2 THEN ph.amtthismth2 WHEN 3 THEN ph.amtthismth3
           WHEN 4 THEN ph.amtthismth4 WHEN 5 THEN ph.amtthismth5 WHEN 6 THEN ph.amtthismth6
           WHEN 7 THEN ph.amtthismth7 WHEN 8 THEN ph.amtthismth8 WHEN 9 THEN ph.amtthismth9
           WHEN 10 THEN ph.amtthismth10 WHEN 11 THEN ph.amtthismth11 WHEN 12 THEN ph.amtthismth12
       END), 2) AS py02_in_payhistory
  FROM (SELECT 1 mth UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6
        UNION SELECT 7 UNION SELECT 8 UNION SELECT 9 UNION SELECT 10 UNION SELECT 11 UNION SELECT 12) m
  JOIN py_stdrate sr ON sr.type = 'BT05' AND m.mth < sr.mth
  LEFT JOIN py_payhistory ph ON ph.his_year = sr.ord AND ph.his_type = 'PY02'
 GROUP BY m.mth
 ORDER BY m.mth;
