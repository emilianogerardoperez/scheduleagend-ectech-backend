const BACKUP_FORMAT = "ectech-clinic-backup";
const BACKUP_VERSION = 1;

const TENANT_CHILD_FILTERS = {
  appointment_notifications: {
    sql: "appointment_id IN (SELECT id FROM appointments WHERE clinic_id = ?)",
  },
};

const REFERENCE_FILTERS = {
  roles: {
    sql: "id IN (SELECT DISTINCT role_id FROM users WHERE clinic_id = ?)",
  },
  shift_status: {
    sql: "id IN (SELECT DISTINCT status_id FROM appointments WHERE clinic_id = ?)",
  },
};

function safeJsonStringify(value) {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === "bigint") return item.toString();
    if (Buffer.isBuffer(item)) return { type: "Buffer", data: item.toString("base64") };
    return item;
  });
}

function getTableFilter(tableName, columns) {
  if (tableName === "clinics") return { sql: "id = ?", kind: "tenant" };
  if (columns.includes("clinic_id")) return { sql: "clinic_id = ?", kind: "tenant" };
  if (TENANT_CHILD_FILTERS[tableName]) {
    return { ...TENANT_CHILD_FILTERS[tableName], kind: "tenant-child" };
  }
  if (REFERENCE_FILTERS[tableName]) {
    return { ...REFERENCE_FILTERS[tableName], kind: "reference" };
  }
  return null;
}

async function createClinicBackup(db, { clinicId, requestedBy }) {
  const connection = await db.getConnection();

  try {
    await connection.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await connection.query("SET TRANSACTION READ ONLY");
    await connection.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");

    const [tableRows] = await connection.query(
      `SELECT TABLE_NAME
       FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
       ORDER BY TABLE_NAME`
    );

    const tables = {};
    const omittedTables = [];

    for (const { TABLE_NAME: tableName } of tableRows) {
      const [columnRows] = await connection.query(
        `SELECT COLUMN_NAME
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
         ORDER BY ORDINAL_POSITION`,
        [tableName]
      );
      const columns = columnRows.map(({ COLUMN_NAME }) => COLUMN_NAME);
      const filter = getTableFilter(tableName, columns);

      if (!filter) {
        omittedTables.push(tableName);
        continue;
      }

      const [createRows] = await connection.query(`SHOW CREATE TABLE \`${tableName}\``);
      const createSql = createRows[0]["Create Table"];
      const [rows] = await connection.query(
        `SELECT * FROM \`${tableName}\` WHERE ${filter.sql}`,
        [clinicId]
      );

      tables[tableName] = {
        scope: filter.kind,
        schema: createSql,
        rowCount: rows.length,
        rows,
      };
    }

    await connection.commit();

    const generatedAt = new Date().toISOString();
    const document = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      generatedAt,
      clinicId,
      requestedBy,
      database: process.env.DB_NAME || null,
      omittedTables,
      tables,
    };

    return {
      buffer: Buffer.from(safeJsonStringify(document), "utf8"),
      generatedAt,
    };
  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error("ERROR rollback system backup =>", rollbackError);
    }
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = { createClinicBackup };
