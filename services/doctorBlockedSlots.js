async function getBlockedSlots(db, clinicId, date, doctorId = null, endDate = date) {
  const [rows] = await db.query(
    `SELECT id, doctor_id, start_datetime, end_datetime FROM doctor_blocked_slots
     WHERE clinic_id = ? AND start_datetime >= ? AND start_datetime < DATE_ADD(?, INTERVAL 1 DAY)
       AND (? IS NULL OR doctor_id = ?) ORDER BY start_datetime`,
    [clinicId, `${date} 00:00:00`, endDate, doctorId, doctorId]
  );
  return rows;
}

async function hasBlockedSlot(db, clinicId, doctorId, start, end) {
  const [rows] = await db.query(
    `SELECT id FROM doctor_blocked_slots WHERE clinic_id = ? AND doctor_id = ?
       AND start_datetime < ? AND end_datetime > ? LIMIT 1`,
    [clinicId, doctorId, end, start]
  );
  return rows.length > 0;
}

function validSlotRange(start, end) {
  const valid = (value) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/.test(value)) return false;
    const parsed = new Date(value.replace(" ", "T") + "Z");
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 19).replace("T", " ") === value;
  };
  return valid(start) && valid(end) && start.slice(0, 10) === end.slice(0, 10) && start < end;
}

module.exports = { getBlockedSlots, hasBlockedSlot, validSlotRange };
