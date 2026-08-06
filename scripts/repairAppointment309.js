const db = require("../config/db");

const APPOINTMENT_ID = 309;
const BAD_END = "2026-08-30 12:30:00";
const CORRECT_END = "2026-07-30 12:30:00";

async function main() {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.query(
      "SELECT * FROM appointments WHERE id = ? FOR UPDATE",
      [APPOINTMENT_ID]
    );
    if (!rows.length) throw new Error("Turno 309 no encontrado");

    const oldAppointment = rows[0];
    if (String(oldAppointment.end_datetime) !== BAD_END) {
      throw new Error(`El turno cambió; fin actual: ${oldAppointment.end_datetime}`);
    }

    await connection.query(
      "UPDATE appointments SET end_datetime = ? WHERE id = ? AND end_datetime = ?",
      [CORRECT_END, APPOINTMENT_ID, BAD_END]
    );
    const [updatedRows] = await connection.query(
      "SELECT * FROM appointments WHERE id = ?",
      [APPOINTMENT_ID]
    );

    await connection.query(
      `INSERT INTO audit_logs
       (clinic_id, user_id, module, action, record_id, old_data, new_data,
        ip_address, user_agent)
       VALUES (?, ?, 'appointments', 'update', ?, ?, ?, NULL, ?)`,
      [
        oldAppointment.clinic_id,
        oldAppointment.updated_by || oldAppointment.created_by,
        String(APPOINTMENT_ID),
        JSON.stringify(oldAppointment),
        JSON.stringify(updatedRows[0]),
        "Codex database repair requested by administrator",
      ]
    );

    await connection.commit();
    console.log(JSON.stringify({ before: oldAppointment, after: updatedRows[0] }, null, 2));
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
    await db.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
