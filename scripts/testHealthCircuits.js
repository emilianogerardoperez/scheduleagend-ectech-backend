// Integration tests use connection-local TEMPORARY tables, never patient data.
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const jwt = require("jsonwebtoken");
const db = require("../config/db");
process.env.JWT_SECRET = "health-circuit-isolated-test-secret";
const routes = require("../routes/healthCircuits");
const { validateCircuit, consecutiveItineraries } = require("../services/healthCircuitService");

async function main() {
  let connection, server;
  try {
    assert.throws(() => validateCircuit({ name: "Test", doctor_ids: [1, 1] }));
    assert.throws(() => validateCircuit({ name: "Test", doctor_ids: [1] }));
    assert.throws(() => validateCircuit({ name: " ", doctor_ids: [1, 2] }));
    const slot = (start, end) => ({ start_datetime: start, end_datetime: end });
    assert.equal(consecutiveItineraries([[slot("09:00", "09:15")], [slot("09:20", "09:40")]]).length, 0);
    assert.equal(consecutiveItineraries([[slot("09:00", "09:15")], [slot("09:15", "09:35")], [slot("09:35", "10:00")]])[0].appointments.length, 3);

    connection = await db.getConnection();
    const definitions = {
      doctor_blocked_slots: "id BIGINT PRIMARY KEY AUTO_INCREMENT, clinic_id INT, doctor_id INT, start_datetime DATETIME, end_datetime DATETIME",
      clinics: "id INT PRIMARY KEY",
      roles: "id INT PRIMARY KEY, name VARCHAR(30)",
      users: "id INT PRIMARY KEY, clinic_id INT, role_id INT, name VARCHAR(100), active INT, observation_title VARCHAR(255), observation_text MEDIUMTEXT",
      patients: "id INT PRIMARY KEY, clinic_id INT, active INT",
      consultories: "id INT PRIMARY KEY, clinic_id INT, name VARCHAR(100), active INT",
      doctor_availability: "id INT PRIMARY KEY, clinic_id INT, doctor_id INT, consultory_id INT, weekday INT, start_time TIME, end_time TIME, slot_minutes INT, active INT",
      shift_status: "id INT PRIMARY KEY, name VARCHAR(30)",
      health_circuits: "id BIGINT PRIMARY KEY AUTO_INCREMENT, clinic_id INT, name VARCHAR(150), description TEXT, seed_key VARCHAR(30), revision INT DEFAULT 1, active INT DEFAULT 1, UNIQUE KEY (clinic_id, seed_key)",
      health_circuit_doctors: "clinic_id INT, circuit_id BIGINT, doctor_id INT, position INT, PRIMARY KEY (circuit_id, doctor_id), UNIQUE KEY (circuit_id, position)",
      health_circuit_bookings: "id BIGINT PRIMARY KEY AUTO_INCREMENT, clinic_id INT, circuit_id BIGINT, circuit_name VARCHAR(150), circuit_revision INT, patient_id INT, request_key VARCHAR(64), created_by INT, UNIQUE KEY (clinic_id, request_key)",
      appointments: "id BIGINT PRIMARY KEY AUTO_INCREMENT, clinic_id INT, patient_id INT, doctor_id INT, consultory_id INT, start_datetime DATETIME, end_datetime DATETIME, status_id INT, is_overbook INT, reason VARCHAR(255), notes TEXT, created_by INT, health_circuit_booking_id BIGINT",
    };
    for (const [name, columns] of Object.entries(definitions)) {
      await connection.query(`CREATE TEMPORARY TABLE ${name} (${columns}) ENGINE=InnoDB`);
    }
    await connection.query("INSERT INTO clinics VALUES (1), (2)");
    await connection.query("INSERT INTO roles VALUES (1, 'doctor'), (2, 'secretary')");
    await connection.query("INSERT INTO users (id, clinic_id, role_id, name, active) VALUES (1, 1, 1, 'Doctor Uno', 1), (2, 1, 1, 'Doctor Dos', 1), (3, 2, 1, 'Doctor Otra Clinica', 1), (4, 1, 2, 'Secretaria', 1)");
    await connection.query("INSERT INTO patients VALUES (1, 1, 1), (2, 2, 1), (3, 1, 1)");
    await connection.query("INSERT INTO consultories VALUES (1, 1, 'Sala 1', 1), (2, 1, 'Sala 2', 1)");
    await connection.query("INSERT INTO doctor_availability VALUES (1, 1, 1, 1, 1, '09:00', '11:00', 15, 1), (2, 1, 2, 2, 1, '09:00', '11:00', 15, 1)");
    await connection.query("INSERT INTO shift_status VALUES (1, 'scheduled'), (2, 'waiting'), (3, 'cancelled')");
    let closedDoctor = null;
    let failSnapshotDoctor = null;
    const executor = {
      query: (...args) => connection.query(...args),
      getConnection: async () => ({
        query: (...args) => connection.query(...args),
        beginTransaction: () => connection.beginTransaction(),
        commit: () => connection.commit(), rollback: () => connection.rollback(), release() {},
      }),
    };
    const app = express();
    app.use(express.json());
    app.use("/health-circuits", routes({
      db: executor,
      isValidDateOnly: (date) => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(date)),
      isNonWorkingDay: async (_db, _clinic, _date, doctor) => Number(doctor) === closedDoctor,
      blockingStatuses: ["scheduled", "waiting"],
      getAppointmentSnapshot: async (cx, id, clinic) => {
        const [[appointment]] = await cx.query("SELECT * FROM appointments WHERE id = ? AND clinic_id = ?", [id, clinic]);
        if (Number(appointment.doctor_id) === failSnapshotDoctor) {
          const error = new Error("Fallo simulado en segundo turno"); error.status = 500; throw error;
        }
        return appointment;
      },
      writeAuditLog: async () => {},
    }));
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${server.address().port}/health-circuits`;
    async function request(path = "", method = "GET", body, role = "admin", clinicId = 1) {
      const token = jwt.sign({ role, clinicId, userId: 4 }, process.env.JWT_SECRET);
      const response = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    }
    const count = async (table) => Number((await connection.query(`SELECT COUNT(*) AS total FROM ${table}`))[0][0].total);
    assert.equal((await request("", "GET", undefined, "doctor")).status, 403);
    const initial = await request();
    assert.equal(initial.data.length, 3);
    assert.deepEqual(initial.data.map((c) => c.name).sort(), ["Circuito de la mujer", "Circuito del hombre", "Circuito del niño"].sort());
    assert.equal((await request()).data.length, 3);
    assert.equal((await request("", "POST", { name: "Mal", doctor_ids: [1, 3] })).status, 400);
    assert.equal((await request("", "POST", { name: "Mal", doctor_ids: [1, 4] })).status, 400);
    const created = await request("", "POST", { name: "Circuito prueba", doctor_ids: [1, 2] });
    assert.equal(created.status, 201);
    const id = created.data.id;
    assert.equal((await request(`/${id}/available-slots?date=2026-09-07`, "GET", undefined, "admin", 2)).status, 404);
    let slots = await request(`/${id}/available-slots?date=2026-09-07`);
    assert.equal(slots.data.slots.length, 7);
    assert.deepEqual(slots.data.slots[0].appointments.map((a) => a.start_datetime), ["2026-09-07 09:00:00", "2026-09-07 09:15:00"]);
    await connection.query("INSERT INTO doctor_blocked_slots (clinic_id, doctor_id, start_datetime, end_datetime) VALUES (1, 2, '2026-09-07 09:15:00', '2026-09-07 09:30:00')");
    const blockedItineraries = await request(`/${id}/available-slots?date=2026-09-07`);
    assert.equal(blockedItineraries.data.slots.length, 6);
    assert.equal(blockedItineraries.data.slots.some((slot) => slot.appointments.some((a) => Number(a.doctor_id) === 2 && a.start_datetime === '2026-09-07 09:15:00')), false);
    await connection.query("DELETE FROM doctor_blocked_slots");
    const payload = { patient_id: 1, date: "2026-09-07", start_datetime: "2026-09-07 09:00:00", revision: 1, request_key: "test-reservation-0001" };
    closedDoctor = 2;
    assert.equal((await request(`/${id}/available-slots?date=2026-09-07`)).data.slots.length, 0);
    assert.equal((await request(`/${id}/bookings`, "POST", payload)).status, 409);
    assert.equal(await count("appointments"), 0);
    closedDoctor = null;
    await connection.query("INSERT INTO appointments (clinic_id, patient_id, doctor_id, consultory_id, start_datetime, end_datetime, status_id) VALUES (1, 3, 99, 2, '2026-09-07 09:15:00', '2026-09-07 09:30:00', 1)");
    assert.equal((await request(`/${id}/bookings`, "POST", payload)).status, 409, "Shared room conflict must block the whole circuit");
    assert.equal(await count("health_circuit_bookings"), 0);
    await connection.query("DELETE FROM appointments");
    assert.equal((await request(`/${id}/bookings`, "POST", { ...payload, patient_id: 2 })).status, 404);
    failSnapshotDoctor = 2;
    assert.equal((await request(`/${id}/bookings`, "POST", payload)).status, 500);
    assert.equal(await count("appointments"), 0, "Failure on second insert must roll back first appointment");
    assert.equal(await count("health_circuit_bookings"), 0);
    failSnapshotDoctor = null;
    const booked = await request(`/${id}/bookings`, "POST", payload);
    assert.equal(booked.status, 201);
    assert.equal(booked.data.appointments.length, 2);
    assert.equal(await count("appointments"), 2);
    const retry = await request(`/${id}/bookings`, "POST", payload);
    assert.equal(retry.status, 200); assert.equal(retry.data.recovered, true);
    assert.equal(await count("appointments"), 2, "Retry must not duplicate appointments");
    assert.equal((await request(`/${id}/bookings`, "POST", { ...payload, start_datetime: "2026-09-07 09:30:00" })).status, 409);
    assert.equal((await request(`/${id}/bookings`, "POST", { ...payload, request_key: "test-reservation-0002" })).status, 409);
    await connection.query("INSERT INTO appointments (clinic_id, patient_id, doctor_id, start_datetime, end_datetime, status_id) VALUES (1, 1, 99, '2026-09-07 10:00:00', '2026-09-07 10:15:00', 1)");
    assert.equal((await request(`/${id}/bookings`, "POST", { ...payload, start_datetime: "2026-09-07 10:00:00", request_key: "test-reservation-0003" })).status, 409);
    const updated = await request(`/${id}`, "PUT", { name: "Circuito modificado", doctor_ids: [2, 1], revision: 1 });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.data.doctors.map((d) => d.id), [2, 1]);
    assert.equal(updated.data.revision, 2);
    assert.equal((await request(`/${id}`, "PUT", { name: "Viejo", doctor_ids: [1, 2], revision: 1 })).status, 409);
    assert.equal((await request(`/${id}/bookings`, "POST", { ...payload, start_datetime: "2026-09-07 10:30:00", request_key: "test-reservation-0004" })).status, 409);
    const beforeDelete = await count("appointments");
    assert.equal((await request(`/${id}`, "DELETE")).status, 200);
    assert.equal(await count("appointments"), beforeDelete, "Deleting circuit must preserve existing appointments");
    assert.equal((await request(`/${id}/available-slots?date=2026-09-07`)).status, 404);
    await request(`/${initial.data[0].id}`, "DELETE");
    assert.equal((await request()).data.length, 2, "Deleted default circuit must not be recreated");
    console.log("Circuitos: CRUD, permisos, aislamiento de clínica, horarios consecutivos, cierres, consultorios, conflictos, revisión, rollback e idempotencia: OK");
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    // Destroy the connection so its temporary tables cannot enter the pool.
    if (connection) connection.destroy();
    await db.end();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
