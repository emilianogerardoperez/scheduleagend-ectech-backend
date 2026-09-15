const fs = require("fs");
const path = require("path");
const db = require("../config/db");
const { ensureDefaultCircuits } = require("../services/healthCircuitService");
async function main() {
  try {
    const statements = fs.readFileSync(path.join(__dirname, "../migrations/20260906_create_health_circuits.sql"), "utf8").split(";").map((s) => s.trim()).filter(Boolean);
    for (const sql of statements) {
      if (sql.startsWith("ALTER TABLE")) {
        const [columns] = await db.query("SHOW COLUMNS FROM appointments LIKE 'health_circuit_booking_id'");
        if (columns.length) continue;
      }
      await db.query(sql);
    }
    const [clinics] = await db.query("SELECT id FROM clinics");
    for (const clinic of clinics) await ensureDefaultCircuits(db, clinic.id);
    console.log("Migración de circuitos aplicada y tres circuitos iniciales preparados por clínica.");
  } finally { await db.end(); }
}
main().catch((error) => { console.error(error.code || error.message); process.exitCode = 1; });
