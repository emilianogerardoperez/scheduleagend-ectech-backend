// Temporary tables isolate these tests from application and patient data.
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const jwt = require("jsonwebtoken");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const db = require("../config/db");
process.env.JWT_SECRET = "blocked-slot-isolated-test-secret";
const routes = require("../routes/doctorBlockedSlots");
const { hasBlockedSlot, getBlockedSlots, validSlotRange } = require("../services/doctorBlockedSlots");

async function main() {
  let connection, server;
  const originalQuery = db.query;
  try {
    assert.equal(validSlotRange("2026-02-30 09:00:00", "2026-02-30 09:30:00"), false);
    assert.equal(validSlotRange("2026-09-15 09:00:00", "2026-09-15 09:00:00"), false);
    assert.equal(validSlotRange("2026-09-15 09:00:00", "2026-09-16 09:30:00"), false);
    assert.equal(validSlotRange("2026-09-15 24:00:00", "2026-09-15 24:30:00"), false);
    connection = await db.getConnection();
    const definitions = {
      clinics: "id INT PRIMARY KEY",
      roles: "id INT PRIMARY KEY, name VARCHAR(30)",
      users: "id INT PRIMARY KEY, clinic_id INT, role_id INT, active INT",
      appointments: "id INT PRIMARY KEY, clinic_id INT, doctor_id INT, start_datetime DATETIME, end_datetime DATETIME, status_id INT, consultory_id INT, is_overbook INT DEFAULT 0",
      shift_status: "id INT PRIMARY KEY, name VARCHAR(30)",
      consultories: "id INT PRIMARY KEY, name VARCHAR(100)",
      doctor_availability: "id INT PRIMARY KEY, clinic_id INT, doctor_id INT, consultory_id INT, weekday INT, start_time TIME, end_time TIME, slot_minutes INT, notes TEXT, active INT",
      clinic_module_access: "clinic_id INT, revision INT, permissions JSON",
    };
    for (const [name, columns] of Object.entries(definitions)) {
      await connection.query(`CREATE TEMPORARY TABLE ${name} (${columns}) ENGINE=InnoDB`);
    }
    // MySQL temporary tables do not support foreign keys; all other schema is identical.
    const migration = fs.readFileSync(path.join(__dirname, "../migrations/20260915_create_doctor_blocked_slots.sql"), "utf8")
      .replace("CREATE TABLE IF NOT EXISTS", "CREATE TEMPORARY TABLE")
      .replace(/,\n  CONSTRAINT[\s\S]*?\n\)/, "\n)");
    await connection.query(migration);
    await connection.query("INSERT INTO clinics VALUES (1), (2)");
    await connection.query("INSERT INTO roles VALUES (1, 'doctor'), (2, 'secretary')");
    await connection.query("INSERT INTO users VALUES (1,1,1,1), (2,1,1,1), (3,2,1,1), (4,1,2,1)");
    await connection.query("INSERT INTO shift_status VALUES (1,'scheduled'), (2,'waiting'), (3,'cancelled'), (4,'completed')");
    await connection.query("INSERT INTO doctor_availability VALUES (1,1,1,NULL,2,'09:30:00','11:30:00',30,NULL,1)");
    db.query = (...args) => connection.query(...args);
    const executor = { query: (...args) => connection.query(...args), getConnection: async () => ({
      query: (...args) => connection.query(...args), beginTransaction: () => connection.beginTransaction(),
      commit: () => connection.commit(), rollback: () => connection.rollback(), release() {},
    }) };
    const audit = [];
    const app = express();
    app.use(express.json());
    app.use("/doctor-blocked-slots", routes({ db: executor, writeAuditLog: async (_db, row) => audit.push(row),
      isValidDateOnly: (value) => typeof value === "string" && validSlotRange(`${value} 00:00:00`, `${value} 00:01:00`) }));
    // Load the actual monolithic server handlers without starting its background jobs.
    const source = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
    const context = { app, db: executor, console, Promise, hasBlockedSlot, getBlockedSlots,
      authMiddleware: require("../middlewares/authMiddleware"), roleMiddleware: require("../middlewares/roleMiddleware"),
      isValidAppointmentRange: validSlotRange,
      isValidDateOnly: (date) => validSlotRange(`${date} 00:00:00`, `${date} 00:01:00`),
      getWeekdayFromDateString: (date) => new Date(`${date}T12:00:00Z`).getUTCDay(),
      isNonWorkingDay: async () => false,
      APPOINTMENT_ALLOWED_STATUSES: ["scheduled", "waiting", "cancelled", "completed"],
      APPOINTMENT_BLOCKING_STATUSES: ["scheduled", "waiting"],
      getShiftStatusIdsByNames: async () => [1, 2],
      getSqlPlaceholders: (items) => items.map(() => "?").join(","),
      timeToMinutes: (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)),
      minutesToTime: (value) => `${String(Math.floor(value / 60)).padStart(2, "0")}:${String(value % 60).padStart(2, "0")}:00`,
    };
    for (const [method, url] of [["post", "/appointments"], ["put", "/appointments/:id"], ["patch", "/appointments/:id/status"], ["get", "/appointments/available-slots"]]) {
      const start = source.indexOf(`app.${method}(\n  "${url}"`);
      assert.ok(start >= 0, `Handler ${method} ${url}`);
      const next = source.indexOf("\napp.", start + 1);
      vm.runInNewContext(source.slice(start, next), context);
    }
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}/doctor-blocked-slots`;
    async function request(url, method = "GET", body, role = "admin", clinicId = 1, userId = 4) {
      const token = jwt.sign({ role, clinicId, userId }, process.env.JWT_SECRET);
      const response = await fetch((url.startsWith("/appointments") ? base.replace("/doctor-blocked-slots", "") : base) + url, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    }
    const block = { doctor_id: 1, start_datetime: "2026-09-15 10:00:00", end_datetime: "2026-09-15 10:30:00" };
    assert.equal((await request("", "POST", block, "doctor", 1, 1)).status, 403);
    assert.equal((await request("", "POST", { ...block, doctor_id: 3 })).status, 404);
    assert.equal((await request("", "POST", { ...block, end_datetime: block.start_datetime })).status, 400);
    const created = await request("", "POST", block);
    assert.equal(created.status, 201);
    assert.equal((await request("", "POST", block)).status, 409);
    assert.equal(await hasBlockedSlot(connection, 1, 1, "2026-09-15 10:15:00", "2026-09-15 10:45:00"), true);
    assert.equal(await hasBlockedSlot(connection, 1, 1, "2026-09-15 09:30:00", "2026-09-15 10:00:00"), false);
    assert.equal(await hasBlockedSlot(connection, 1, 1, "2026-09-15 10:30:00", "2026-09-15 11:00:00"), false);
    assert.equal(await hasBlockedSlot(connection, 1, 2, block.start_datetime, block.end_datetime), false);
    assert.equal(await hasBlockedSlot(connection, 2, 1, block.start_datetime, block.end_datetime), false);
    assert.equal((await getBlockedSlots(connection, 1, "2026-09-16")).length, 0);
    assert.equal((await request("?date=2026-09-15")).data.length, 1);
    assert.equal((await request("?date_from=2026-09-01&date_to=2026-09-30")).data.length, 1);
    assert.equal((await request("?date_from=2026-09-30&date_to=2026-09-01")).status, 400);
    assert.equal((await request("?date=2026-09-15&doctor_id=1", "GET", undefined, "doctor", 1, 2)).data.length, 0);
    assert.equal((await request(`/${created.data.id}`, "DELETE", undefined, "admin", 2)).status, 404);
    assert.equal((await request(`/${created.data.id}`, "DELETE")).status, 200);
    assert.equal(await hasBlockedSlot(connection, 1, 1, block.start_datetime, block.end_datetime), false);
    await connection.query("INSERT INTO appointments (id, clinic_id, doctor_id, start_datetime, end_datetime, status_id) VALUES (1,1,1,'2026-09-15 10:15:00','2026-09-15 10:45:00',1)");
    assert.equal((await request("", "POST", block)).status, 409);
    await connection.query("UPDATE appointments SET status_id=3 WHERE id=1");
    assert.equal((await request("", "POST", block)).status, 201);
    const reservation = { ...block, patient_id: 1 };
    for (const [url, method, payload] of [
      ["/appointments", "POST", reservation],
      ["/appointments", "POST", { ...reservation, is_overbook: true }],
      ["/appointments/1", "PUT", reservation],
      ["/appointments/1/status", "PATCH", { status: "scheduled" }],
    ]) {
      const response = await request(url, method, payload);
      assert.equal(response.status, 409, `${method} ${url}`);
      assert.equal(response.data.code, "DOCTOR_BLOCKED_SLOT");
    }
    const available = await request("/appointments/available-slots?date=2026-09-15&doctor_id=1");
    assert.equal(available.status, 200);
    assert.deepEqual(available.data.map((slot) => slot.start_time), ["09:30:00", "10:30:00", "11:00:00"]);
    assert.deepEqual(audit.map((row) => row.action), ["create", "delete", "create"]);
    console.log("OK: horarios inválidos, permisos, clínica/doctor/fecha, solapamientos, límites, reservas existentes, desbloqueo, auditoría, creación, edición, sobreturnos, estados y disponibilidad.");
  } finally {
    db.query = originalQuery;
    if (server) await new Promise((resolve) => server.close(resolve));
    if (connection) connection.destroy();
    await db.end();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
