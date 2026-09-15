const express = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const roleMiddleware = require("../middlewares/roleMiddleware");
const { fail, positiveId, validateCircuit, ensureDefaultCircuits, getCircuit, availableItineraries } = require("../services/healthCircuitService");

module.exports = function healthCircuitRoutes({ db, isValidDateOnly, isNonWorkingDay, blockingStatuses, getAppointmentSnapshot, writeAuditLog }) {
  const router = express.Router();
  const availabilityHelpers = { isValidDateOnly, isNonWorkingDay, blockingStatuses };
  router.use(authMiddleware, roleMiddleware(["admin", "secretary"]));
  const handle = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (error) {
      if (!error.status) console.error("Health circuits:", error);
      res.status(error.status || 500).json({ message: error.status ? error.message : "No se pudo completar la operación del circuito." });
    }
  };
  async function transaction(clinicId, callback) {
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      // Use the same clinic lock as individual bookings and non-working days.
      await connection.query("SELECT id FROM clinics WHERE id = ? FOR UPDATE", [clinicId]);
      const result = await callback(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally { connection.release(); }
  }

  router.get("/", handle(async (req, res) => {
    const clinicId = req.user.clinicId;
    await ensureDefaultCircuits(db, clinicId);
    const [rows] = await db.query("SELECT * FROM health_circuits WHERE clinic_id = ? AND active = 1 ORDER BY name", [clinicId]);
    const [members] = await db.query(`SELECT cd.circuit_id, cd.position, u.id, u.name, u.active, r.name AS role,
      u.observation_title, u.observation_text FROM health_circuit_doctors cd
      JOIN users u ON u.id = cd.doctor_id AND u.clinic_id = cd.clinic_id JOIN roles r ON r.id = u.role_id
      WHERE cd.clinic_id = ? ORDER BY cd.position`, [clinicId]);
    res.json(rows.map((row) => ({ ...row, doctors: members.filter((m) => String(m.circuit_id) === String(row.id)) })));
  }));

  async function save(req, res) {
    const data = validateCircuit(req.body);
    const clinicId = req.user.clinicId;
    const result = await transaction(clinicId, async (connection) => {
      const oldCircuit = req.params.id ? await getCircuit(connection, clinicId, req.params.id, true) : null;
      if (oldCircuit && Number(req.body.revision) !== oldCircuit.revision) fail(409, "El circuito cambió. Recargá la página antes de editarlo.");
      const [doctors] = await connection.query(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
        WHERE u.clinic_id = ? AND u.active = 1 AND r.name = 'doctor' AND u.id IN (${data.doctorIds.map(() => "?").join(",")}) FOR UPDATE`, [clinicId, ...data.doctorIds]);
      if (doctors.length !== data.doctorIds.length) fail(400, "Todos los participantes deben ser doctores activos de esta clínica.");
      let id = oldCircuit?.id;
      if (id) {
        await connection.query("UPDATE health_circuits SET name = ?, description = ?, revision = revision + 1 WHERE id = ? AND clinic_id = ?", [data.name, data.description || null, id, clinicId]);
        await connection.query("DELETE FROM health_circuit_doctors WHERE circuit_id = ? AND clinic_id = ?", [id, clinicId]);
      } else {
        const [insert] = await connection.query("INSERT INTO health_circuits (clinic_id, name, description) VALUES (?, ?, ?)", [clinicId, data.name, data.description || null]);
        id = insert.insertId;
      }
      for (const [position, doctorId] of data.doctorIds.entries()) {
        await connection.query("INSERT INTO health_circuit_doctors (clinic_id, circuit_id, doctor_id, position) VALUES (?, ?, ?, ?)", [clinicId, id, doctorId, position + 1]);
      }
      const updated = await getCircuit(connection, clinicId, id);
      await writeAuditLog(connection, { clinicId, userId: req.user.userId, module: "health_circuits", action: oldCircuit ? "update" : "create", recordId: id, oldData: oldCircuit, newData: updated, req });
      return updated;
    });
    res.status(req.params.id ? 200 : 201).json(result);
  }
  router.post("/", handle(save));
  router.put("/:id", handle(save));
  router.delete("/:id", handle(async (req, res) => {
    await transaction(req.user.clinicId, async (connection) => {
      const oldCircuit = await getCircuit(connection, req.user.clinicId, req.params.id, true);
      await connection.query("UPDATE health_circuits SET active = 0, revision = revision + 1 WHERE id = ? AND clinic_id = ?", [oldCircuit.id, req.user.clinicId]);
      await writeAuditLog(connection, { clinicId: req.user.clinicId, userId: req.user.userId, module: "health_circuits", action: "delete", recordId: oldCircuit.id, oldData: oldCircuit, req });
    });
    res.json({ message: "Circuito eliminado. Los turnos ya reservados se conservan." });
  }));

  router.get("/:id/available-slots", handle(async (req, res) => {
    const circuit = await getCircuit(db, req.user.clinicId, req.params.id);
    const slots = await availableItineraries(db, req.user.clinicId, circuit, req.query.date, availabilityHelpers);
    res.json({ circuit, slots });
  }));

  router.post("/:id/bookings", handle(async (req, res) => {
    const { patient_id, date, start_datetime, request_key, revision, notes = "" } = req.body;
    if (!positiveId(patient_id) || !positiveId(req.params.id) || !isValidDateOnly(date) ||
        typeof start_datetime !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/.test(start_datetime) ||
        start_datetime.slice(0, 10) !== date || typeof request_key !== "string" || !/^[a-zA-Z0-9-]{16,64}$/.test(request_key) ||
        typeof notes !== "string" || notes.length > 10000) fail(400, "Revisá el paciente, la fecha, el horario y las notas del circuito.");
    const clinicId = req.user.clinicId;
    const result = await transaction(clinicId, async (connection) => {
      const [previous] = await connection.query("SELECT * FROM health_circuit_bookings WHERE clinic_id = ? AND request_key = ?", [clinicId, request_key]);
      if (previous.length) {
        if (Number(previous[0].patient_id) !== Number(patient_id) || Number(previous[0].circuit_id) !== Number(req.params.id)) fail(409, "La solicitud ya fue utilizada para otra reserva.");
        const [appointments] = await connection.query("SELECT id, doctor_id, start_datetime, end_datetime, notes FROM appointments WHERE clinic_id = ? AND health_circuit_booking_id = ? ORDER BY start_datetime", [clinicId, previous[0].id]);
        if (appointments[0]?.start_datetime !== start_datetime || Number(previous[0].circuit_revision) !== Number(revision) ||
          appointments.some((appointment) => (appointment.notes || "") !== notes.trim())) fail(409, "La solicitud ya fue utilizada con otros datos.");
        return { id: previous[0].id, circuit_name: previous[0].circuit_name, appointments, recovered: true };
      }
      const circuit = await getCircuit(connection, clinicId, req.params.id, true);
      if (Number(revision) !== circuit.revision) fail(409, "El circuito cambió. Volvé a consultar los horarios.");
      const [patient] = await connection.query("SELECT id FROM patients WHERE id = ? AND clinic_id = ? AND active = 1 FOR UPDATE", [patient_id, clinicId]);
      if (!patient.length) fail(404, "Paciente no encontrado o inactivo.");
      const [lockedDoctors] = await connection.query(`SELECT u.id, u.active, r.name AS role FROM users u JOIN roles r ON r.id = u.role_id
        WHERE u.clinic_id = ? AND u.id IN (${circuit.doctors.map(() => "?").join(",") || "NULL"}) ORDER BY u.id FOR UPDATE`, [clinicId, ...circuit.doctors.map((d) => d.id)]);
      if (lockedDoctors.length !== circuit.doctors.length || lockedDoctors.some((doctor) => !doctor.active || doctor.role !== "doctor")) fail(409, "Los participantes cambiaron. Revisá los doctores del circuito.");
      const slots = await availableItineraries(connection, clinicId, circuit, date, availabilityHelpers);
      const itinerary = slots.find((slot) => slot.start_datetime === start_datetime);
      if (!itinerary) fail(409, "Ya no hay disponibilidad para completar el circuito en ese horario. Consultá nuevamente.");
      const [patientConflicts] = await connection.query(`SELECT a.id FROM appointments a JOIN shift_status ss ON ss.id = a.status_id
        WHERE a.clinic_id = ? AND a.patient_id = ? AND ss.name IN (${blockingStatuses.map(() => "?").join(",")})
        AND a.start_datetime < ? AND a.end_datetime > ? LIMIT 1`, [clinicId, patient_id, ...blockingStatuses, itinerary.end_datetime, itinerary.start_datetime]);
      if (patientConflicts.length) fail(409, "El paciente ya tiene un turno durante ese circuito.");
      const [statuses] = await connection.query("SELECT id FROM shift_status WHERE name = 'scheduled' LIMIT 1");
      if (!statuses.length) fail(500, "No existe el estado inicial de los turnos.");
      const [booking] = await connection.query(`INSERT INTO health_circuit_bookings
        (clinic_id, circuit_id, circuit_name, circuit_revision, patient_id, request_key, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [clinicId, circuit.id, circuit.name, circuit.revision, patient_id, request_key, req.user.userId]);
      const appointments = [];
      for (const slot of itinerary.appointments) {
        const [insert] = await connection.query(`INSERT INTO appointments
          (clinic_id, patient_id, doctor_id, consultory_id, start_datetime, end_datetime, status_id, is_overbook, reason, notes, created_by, health_circuit_booking_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        [clinicId, patient_id, slot.doctor_id, slot.consultory_id, slot.start_datetime, slot.end_datetime, statuses[0].id, circuit.name, notes.trim() || null, req.user.userId, booking.insertId]);
        const snapshot = await getAppointmentSnapshot(connection, insert.insertId, clinicId);
        await writeAuditLog(connection, { clinicId, userId: req.user.userId, module: "appointments", action: "create", recordId: insert.insertId, newData: { ...snapshot, health_circuit_booking_id: booking.insertId }, req });
        appointments.push({ ...slot, id: insert.insertId });
      }
      return { id: booking.insertId, circuit_name: circuit.name, appointments };
    });
    res.status(result.recovered ? 200 : 201).json(result);
  }));
  return router;
};
