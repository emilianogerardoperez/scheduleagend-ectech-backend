const fs = require("fs");
const path = require("path");
const db = require("../config/db");

async function main() {
  try {
    await db.query(fs.readFileSync(path.join(__dirname, "../migrations/20260915_create_doctor_blocked_slots.sql"), "utf8"));
    console.log("Migración de horarios sin atención aplicada.");
  } finally { await db.end(); }
}
main().catch((error) => { console.error(error.code || error.message); process.exitCode = 1; });
