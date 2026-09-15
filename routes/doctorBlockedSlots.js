const express = require("express");
const authMiddleware = require("../middlewares/authMiddleware");
const roleMiddleware = require("../middlewares/roleMiddleware");
const { getBlockedSlots, hasBlockedSlot, validSlotRange } = require("../services/doctorBlockedSlots");

module.exports = function doctorBlockedSlotRoutes({ db, writeAuditLog, isValidDateOnly }) {
  const router = express.Router();
  router.use(authMiddleware);
  const handle = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (error) {
      console.error("Doctor blocked slots:", error);
      res.status(500).json({ message: "No se pudo completar la operación del horario sin atención." });
    }
  };
  router.get("/", roleMiddleware(["admin", "secretary", "doctor"]), handle(async (req, res) => {
    const date = req.query.date || req.query.date_from;
    const endDate = req.query.date || req.query.date_to || date;
    const doctorId = req.user.role === "doctor" ? Number(req.user.userId) : req.query.doctor_id ? Number(req.query.doctor_id) : null;
    if (!isValidDateOnly(date) || !isValidDateOnly(endDate) || date > endDate || (doctorId !== null && (!Number.isInteger(doctorId) || doctorId <= 0))) {
      return res.status(400).json({ message: "Fecha o doctor inválido." });
    }
    res.json(await getBlockedSlots(db, req.user.clinicId, date, doctorId, endDate));
  }));

  async function mutate(req, res, remove) {
    const { clinicId, userId } = req.user;
    const { start_datetime: start, end_datetime: end, doctor_id } = req.body || {};
    const doctorId = Number(doctor_id);
    const id = Number(req.params.id);
    if (remove ? !Number.isSafeInteger(id) || id <= 0 : !Number.isInteger(doctorId) || doctorId <= 0 || !validSlotRange(start, end)) {
      return res.status(400).json({ message: "Indicá un doctor y un horario válido de una misma fecha." });
    }
    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();
      await connection.query("SELECT id FROM clinics WHERE id = ? FOR UPDATE", [clinicId]);
      let record;
      if (remove) {
        const [[existing]] = await connection.query("SELECT * FROM doctor_blocked_slots WHERE id = ? AND clinic_id = ? FOR UPDATE", [id, clinicId]);
        if (!existing) {
          await connection.rollback();
          return res.status(404).json({ message: "El horario ya estaba habilitado." });
        }
        record = existing;
        await connection.query("DELETE FROM doctor_blocked_slots WHERE id = ? AND clinic_id = ?", [id, clinicId]);
      } else {
        const [[doctor]] = await connection.query(`SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id
          WHERE u.id = ? AND u.clinic_id = ? AND u.active = 1 AND r.name = 'doctor'`, [doctorId, clinicId]);
        if (!doctor) {
          await connection.rollback();
          return res.status(404).json({ message: "Doctor no encontrado o inactivo." });
        }
        const [[appointment]] = await connection.query(`SELECT a.id FROM appointments a JOIN shift_status ss ON ss.id = a.status_id
          WHERE a.clinic_id = ? AND a.doctor_id = ? AND a.start_datetime < ? AND a.end_datetime > ?
            AND ss.name NOT IN ('cancelled', 'no_show') LIMIT 1`, [clinicId, doctorId, end, start]);
        if (appointment || await hasBlockedSlot(connection, clinicId, doctorId, start, end)) {
          await connection.rollback();
          return res.status(409).json({ message: appointment
            ? "Hay un turno en ese horario. Reprogramalo o cancelalo antes de marcar que el doctor no atiende."
            : "El doctor ya tiene un bloqueo en ese horario." });
        }
        const [result] = await connection.query(`INSERT INTO doctor_blocked_slots
          (clinic_id, doctor_id, start_datetime, end_datetime, created_by) VALUES (?, ?, ?, ?, ?)`, [clinicId, doctorId, start, end, userId]);
        record = { id: result.insertId, doctor_id: doctorId, start_datetime: start, end_datetime: end };
      }
      await writeAuditLog(connection, { clinicId, userId, module: "doctor_blocked_slots", action: remove ? "delete" : "create",
        recordId: record.id, ...(remove ? { oldData: record } : { newData: record }), req });
      await connection.commit();
      res.status(remove ? 200 : 201).json(record);
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally { connection.release(); }
  }
  router.post("/", roleMiddleware(["admin", "secretary"]), handle((req, res) => mutate(req, res, false)));
  router.delete("/:id", roleMiddleware(["admin", "secretary"]), handle((req, res) => mutate(req, res, true)));
  return router;
};
