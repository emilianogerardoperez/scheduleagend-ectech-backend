const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const jwt = require("jsonwebtoken");
const db = require("../config/db");
process.env.JWT_SECRET = "module-access-isolated-test-secret";
const { defaults, validatePermissions, modulesForRequest, getConfiguration, isRequestEnabled } = require("../services/moduleAccessService");
const roles = require("../middlewares/roleMiddleware");
const auth = require("../middlewares/authMiddleware");
const dni = require("../middlewares/patientDniMiddleware");
const routes = require("../routes/moduleAccess");
async function main() {
  let cx, server;
  try {
    assert.equal(defaults().secretary.users, true);
    assert.equal(defaults().doctor.users, false);
    assert.throws(() => validatePermissions({}));
    const invalid = defaults(); invalid.doctor.backup = true;
    assert.throws(() => validatePermissions(invalid));
    assert.deepEqual(modulesForRequest("PUT", "/patients/3"), ["patients"]);
    assert.deepEqual(modulesForRequest("GET", "/patients/3/medical-chart"), ["medical_records"]);
    assert.deepEqual(modulesForRequest("POST", "/health-circuits/2/bookings"), ["health_circuits"]);
    assert.deepEqual(modulesForRequest("GET", "/module-access/me"), []);
    for (const [value, valid] of [["12345678", true], ["00123456", true], [12345678, true], [null, true], ["", true], ["12.345.678", false], ["12a34567", false], [" 12345678", false], ["-123", false], ["1e7", false], [[], false], [{}, false]]) {
      let passed = false, code;
      dni({ body: { dni: value } }, { status(c) { code = c; return this; }, json() {} }, () => { passed = true; });
      assert.equal(passed, valid, `DNI ${JSON.stringify(value)}`);
      if (!valid) assert.equal(code, 400);
    }
    cx = await db.getConnection();
    // Connection-local tables shadow real names. No application data is changed.
    await cx.query("CREATE TEMPORARY TABLE clinics (id INT PRIMARY KEY) ENGINE=InnoDB");
    await cx.query("CREATE TEMPORARY TABLE clinic_module_access (clinic_id INT PRIMARY KEY, revision INT, permissions JSON, updated_by INT) ENGINE=InnoDB");
    await cx.query("INSERT INTO clinics VALUES (1), (2)");
    db.query = (...args) => cx.query(...args);
    const executor = { query: (...args) => cx.query(...args), getConnection: async () => ({ query: (...args) => cx.query(...args), beginTransaction: () => cx.beginTransaction(), commit: () => cx.commit(), rollback: () => cx.rollback(), release() {} }) };
    let failAudit = false;
    const app = express(); app.use(express.json());
    app.use("/module-access", routes({ db: executor, writeAuditLog: async () => {
      if (failAudit) { const e = new Error("Fallo simulado de auditoría"); e.status = 500; throw e; }
    } }));
    app.post("/patients", auth, roles(["admin", "secretary"]), dni, (_req, res) => res.json({ ok: true }));
    app.get("/users", auth, roles(["admin", "secretary"]), (_req, res) => res.json({ ok: true }));
    server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    async function request(method, path, body, role = "admin", clinicId = 1) {
      const token = jwt.sign({ role, clinicId, userId: 1 }, process.env.JWT_SECRET);
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    }
    assert.equal((await request("GET", "/module-access", undefined, "secretary")).status, 403);
    assert.equal((await request("PUT", "/module-access", {}, "doctor")).status, 403);
    const original = (await request("GET", "/module-access")).body;
    assert.equal(original.revision, 0);
    const permissions = original.permissions;
    permissions.secretary.users = false;
    permissions.secretary.patients = false;
    assert.equal((await request("PUT", "/module-access", { permissions, revision: 0 })).status, 200);
    assert.equal((await request("GET", "/users", undefined, "secretary")).status, 403);
    assert.equal((await request("POST", "/patients", { dni: "12345678" }, "secretary")).status, 403);
    assert.equal((await request("GET", "/users", undefined, "secretary", 2)).status, 200);
    assert.equal((await request("GET", "/module-access/me", undefined, "secretary")).body.permissions.users, false);
    assert.equal(await isRequestEnabled(executor, { clinicId: 1, role: "secretary" }, "GET", "/patients"), true, "Patient selector is available through enabled agenda");
    assert.equal((await request("PUT", "/module-access", { permissions, revision: 0 })).status, 409);
    permissions.secretary.users = true; permissions.secretary.patients = true;
    assert.equal((await request("PUT", "/module-access", { permissions, revision: 1 })).status, 200);
    assert.equal((await request("GET", "/users", undefined, "secretary")).status, 200);
    assert.equal((await request("POST", "/patients", { dni: "12345678" }, "secretary")).status, 200);
    assert.equal((await request("POST", "/patients", { dni: "ABC" }, "secretary")).status, 400);
    permissions.admin.users = false;
    failAudit = true;
    assert.equal((await request("PUT", "/module-access", { permissions, revision: 2 })).status, 500);
    failAudit = false;
    assert.equal((await getConfiguration(executor, 1)).permissions.admin.users, true, "Audit failure rolls back permission changes");
    assert.equal((await request("PUT", "/module-access", { permissions, revision: 2 })).status, 200);
    assert.equal((await request("GET", "/users")).status, 403);
    assert.equal((await request("GET", "/module-access")).status, 200, "Administrator can always recover module access");
    console.log("Módulos: permisos, bloqueo y rehabilitación, clínica, revisión, rollback, panel protegido y DNI: OK");
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (cx) cx.destroy();
    await db.end();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
