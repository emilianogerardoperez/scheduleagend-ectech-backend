const fs = require("fs");
const path = require("path");
const db = require("../config/db");

async function main() {
  try {
    const [columns] = await db.query("SHOW COLUMNS FROM users WHERE Field IN ('observation_title', 'observation_text')");
    if (columns.length === 2) {
      console.log("La migración de observaciones ya está aplicada.");
      return;
    }
    if (columns.length !== 0) throw new Error("Migración parcial: revisar las columnas existentes antes de continuar.");
    await db.query(fs.readFileSync(path.join(__dirname, "../migrations/20260906_add_doctor_observations.sql"), "utf8"));
    console.log("Migración de observaciones aplicada.");
  } finally {
    await db.end();
  }
}
main().catch((error) => { console.error(error.code || error.message); process.exitCode = 1; });
