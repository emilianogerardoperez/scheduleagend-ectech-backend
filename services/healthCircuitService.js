const { getBlockedSlots } = require("./doctorBlockedSlots");

const DEFAULT_CIRCUITS = [
  ["woman", "Circuito de la mujer"],
  ["man", "Circuito del hombre"],
  ["child", "Circuito del niño"],
];

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  throw error;
}

function positiveId(value) {
  return (typeof value === "number" || typeof value === "string") &&
    /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function validateCircuit(body) {
  const { name, description = "", doctor_ids } = body;
  if (typeof name !== "string" || !name.trim() || name.trim().length > 150) fail(400, "Ingresá un nombre de hasta 150 caracteres.");
  if (typeof description !== "string" || description.length > 10000) fail(400, "La descripción admite hasta 10.000 caracteres.");
  if (!Array.isArray(doctor_ids) || doctor_ids.length < 2 || doctor_ids.length > 30 ||
      doctor_ids.some((id) => !positiveId(id)) || new Set(doctor_ids.map(Number)).size !== doctor_ids.length) {
    fail(400, "Seleccioná entre 2 y 30 doctores distintos en el orden de atención.");
  }
  return { name: name.trim(), description: description.trim(), doctorIds: doctor_ids.map(Number) };
}

async function ensureDefaultCircuits(db, clinicId) {
  for (const [key, name] of DEFAULT_CIRCUITS) {
    await db.query("INSERT IGNORE INTO health_circuits (clinic_id, name, seed_key) VALUES (?, ?, ?)", [clinicId, name, key]);
  }
}

async function getCircuit(db, clinicId, id, lock = false) {
  if (!positiveId(id)) fail(400, "Circuito inválido.");
  const [rows] = await db.query(`SELECT * FROM health_circuits WHERE id = ? AND clinic_id = ? AND active = 1${lock ? " FOR UPDATE" : ""}`, [id, clinicId]);
  if (!rows.length) fail(404, "Circuito no encontrado.");
  const [doctors] = await db.query(`SELECT u.id, u.name, u.active, r.name AS role,
      u.observation_title, u.observation_text, cd.position
    FROM health_circuit_doctors cd JOIN users u ON u.id = cd.doctor_id AND u.clinic_id = cd.clinic_id
    JOIN roles r ON r.id = u.role_id
    WHERE cd.circuit_id = ? AND cd.clinic_id = ? ORDER BY cd.position`, [id, clinicId]);
  return { ...rows[0], doctors };
}

function minutes(time) {
  const [h, m] = String(time).split(":").map(Number);
  return h * 60 + m;
}
function datetime(date, minute) {
  return `${date} ${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00`;
}

// Each next consultation starts exactly when the preceding one ends.
function consecutiveItineraries(slotsByDoctor) {
  if (!slotsByDoctor.length || slotsByDoctor.some((slots) => !slots.length)) return [];
  const indexes = slotsByDoctor.map((slots) => {
    const map = new Map();
    for (const slot of slots) {
      const list = map.get(slot.start_datetime) || [];
      list.push(slot);
      map.set(slot.start_datetime, list);
    }
    return map;
  });
  function continueFrom(slot, index) {
    if (index === indexes.length - 1) return [slot];
    for (const next of indexes[index + 1].get(slot.end_datetime) || []) {
      const tail = continueFrom(next, index + 1);
      if (tail) return [slot, ...tail];
    }
    return null;
  }
  const seen = new Set();
  const result = [];
  for (const slot of slotsByDoctor[0]) {
    if (seen.has(slot.start_datetime)) continue;
    const appointments = continueFrom(slot, 0);
    if (appointments) {
      seen.add(slot.start_datetime);
      result.push({ start_datetime: slot.start_datetime, end_datetime: appointments.at(-1).end_datetime, appointments });
    }
  }
  return result.sort((a, b) => a.start_datetime.localeCompare(b.start_datetime));
}

async function availableItineraries(db, clinicId, circuit, date, { isValidDateOnly, isNonWorkingDay, blockingStatuses }) {
  if (!isValidDateOnly(date)) fail(400, "La fecha debe ser válida y tener formato YYYY-MM-DD.");
  if (circuit.doctors.length < 2) fail(409, "Configurá al menos dos doctores en el circuito antes de reservar.");
  if (circuit.doctors.some((doctor) => !doctor.active || doctor.role !== "doctor")) fail(409, "El circuito tiene doctores inactivos o con otro rol. Modificá sus participantes.");
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  const [appointments] = await db.query(`SELECT a.doctor_id, a.consultory_id, a.start_datetime, a.end_datetime FROM appointments a
    JOIN shift_status ss ON ss.id = a.status_id
    WHERE a.clinic_id = ? AND DATE(a.start_datetime) = ?
      AND ss.name IN (${blockingStatuses.map(() => "?").join(",")})`, [clinicId, date, ...blockingStatuses]);
  const slotsByDoctor = [];
  const blockedSlots = await getBlockedSlots(db, clinicId, date);
  for (const doctor of circuit.doctors) {
    if (await isNonWorkingDay(db, clinicId, date, doctor.id)) return [];
    const [availability] = await db.query(`SELECT da.*, c.name AS consultory_name FROM doctor_availability da
      LEFT JOIN consultories c ON c.id = da.consultory_id AND c.clinic_id = da.clinic_id
      WHERE da.clinic_id = ? AND da.doctor_id = ? AND da.weekday = ? AND da.active = 1
        AND (da.consultory_id IS NULL OR c.active = 1) ORDER BY da.start_time, da.id`, [clinicId, doctor.id, weekday]);
    const slots = [];
    for (const item of availability) {
      const step = Number(item.slot_minutes);
      if (!Number.isInteger(step) || step <= 0) continue;
      for (let start = minutes(item.start_time); start + step <= minutes(item.end_time); start += step) {
        const end = start + step;
        if (blockedSlots.some((block) => Number(block.doctor_id) === Number(doctor.id) &&
          minutes(String(block.start_datetime).slice(11)) < end &&
          minutes(String(block.end_datetime).slice(11)) > start)) continue;
        if (appointments.some((a) =>
          (Number(a.doctor_id) === Number(doctor.id) ||
            (item.consultory_id != null && Number(a.consultory_id) === Number(item.consultory_id))) &&
          minutes(String(a.start_datetime).slice(11)) < end && minutes(String(a.end_datetime).slice(11)) > start
        )) continue;
        slots.push({ doctor_id: doctor.id, doctor_name: doctor.name, consultory_id: item.consultory_id,
          consultory_name: item.consultory_name, start_datetime: datetime(date, start), end_datetime: datetime(date, end) });
      }
    }
    slotsByDoctor.push(slots);
  }
  return consecutiveItineraries(slotsByDoctor);
}

module.exports = { fail, positiveId, validateCircuit, ensureDefaultCircuits, getCircuit, availableItineraries, consecutiveItineraries };
