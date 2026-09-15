const fs = require("node:fs");
const path = require("node:path");
const db = require("../config/db");
(async () => {
  try {
    await db.query(fs.readFileSync(path.join(__dirname, "../migrations/20260907_module_access.sql"), "utf8"));
    console.log("Configuración de módulos preparada. Se mantienen los accesos actuales por defecto.");
  } finally { await db.end(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
