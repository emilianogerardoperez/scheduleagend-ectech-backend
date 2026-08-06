const db = require("../config/db");

async function main() {
  const [, , doctorSearch, date, startTime, endTime] = process.argv;
  if (!doctorSearch || !date || !startTime || !endTime) {
    throw new Error("Uso: node scripts/diagnoseAppointmentSlot.js <doctor> <YYYY-MM-DD> <HH:mm> <HH:mm>");
  }

  const [doctors] = await db.query(
    `SELECT u.id, u.clinic_id, u.name, u.active
     FROM users u
     INNER JOIN roles r ON r.id = u.role_id
     WHERE r.name = 'doctor' AND u.name LIKE ?`,
    [`%${doctorSearch}%`]
  );

  const results = [];
  for (const doctor of doctors) {
    const [appointments] = await db.query(
      `SELECT a.id, a.patient_id, a.consultory_id, a.start_datetime,
              a.end_datetime, a.is_overbook, a.reason, a.notes,
              a.created_at, a.updated_at, a.created_by, a.updated_by,
              ss.name AS status,
              CONCAT(p.first_name, ' ', p.last_name) AS patient_name
       FROM appointments a
       INNER JOIN shift_status ss ON ss.id = a.status_id
       INNER JOIN patients p ON p.id = a.patient_id
       WHERE a.clinic_id = ? AND a.doctor_id = ?
         AND a.start_datetime < ? AND a.end_datetime > ?
       ORDER BY a.start_datetime`,
      [doctor.clinic_id, doctor.id, `${date} ${endTime}:00`, `${date} ${startTime}:00`]
    );
    const [availability] = await db.query(
      `SELECT da.id, da.weekday, da.start_time, da.end_time, da.slot_minutes,
              da.consultory_id, da.active
       FROM doctor_availability da
       WHERE da.clinic_id = ? AND da.doctor_id = ?
       ORDER BY da.weekday, da.start_time`,
      [doctor.clinic_id, doctor.id]
    );
    const appointmentIds = appointments.map((appointment) => appointment.id);
    let audit = [];
    if (appointmentIds.length) {
      const placeholders = appointmentIds.map(() => "?").join(", ");
      [audit] = await db.query(
        `SELECT id, action, record_id, old_data, new_data, created_at
         FROM audit_logs
         WHERE clinic_id = ? AND module = 'appointments'
           AND record_id IN (${placeholders})
         ORDER BY created_at`,
        [doctor.clinic_id, ...appointmentIds]
      );
    }
    results.push({ doctor, appointments, availability, audit });
  }

  console.log(JSON.stringify(results, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.end());
