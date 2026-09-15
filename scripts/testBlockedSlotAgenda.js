const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../../frontend/src/pages/agenda/SecretaryAgenda.jsx"), "utf8");
const context = vm.createContext({ AGENDA_START_HOUR: 9 });
for (const name of ["buildCompactDoctorSchedule", "buildCompactGaps", "parseTimeMinutes", "getDayCapacityStatus", "getWeekdayFromDate", "isAvailabilityActive"]) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf("\nfunction ", start + 1);
  assert.ok(start >= 0, name);
  vm.runInContext(source.slice(start, end < 0 ? undefined : end), context);
}
const period = { doctor_id: 1, weekday: 2, active: 1, start_time: "09:30:00", end_time: "11:30:00", slot_minutes: 30 };
const blocked = { id: "blocked-1", blocked_slot_id: 1, doctor_id: 1, start_datetime: "2026-09-15 10:00:00", end_datetime: "2026-09-15 10:30:00" };
const gaps = (schedule) => Array.from(schedule.filter((item) => item.gap), (item) => item.gap.start);
assert.deepEqual(gaps(context.buildCompactDoctorSchedule([blocked], [period])), [570, 630, 660]);
assert.deepEqual(gaps(context.buildCompactDoctorSchedule([], [period])), [570, 600, 630, 660]);
assert.equal(context.buildCompactDoctorSchedule([blocked], []).length, 1);
const shifted = context.buildCompactDoctorSchedule([blocked], [{ ...period, start_time: "10:15:00" }]);
assert.equal(shifted.some((item) => item.gap?.start === 615), false);
const capacity = (blocks, date = "2026-09-15") => context.getDayCapacityStatus({ date, blockedSlots: blocks, appointments: [], availability: [period], nonWorkingDays: [] });
assert.equal(capacity([blocked]).summary, "3 libres");
assert.equal(capacity([]).summary, "4 libres");
assert.equal(capacity([{ ...blocked, doctor_id: 2 }]).summary, "4 libres");
assert.equal(capacity([blocked], "2026-09-22").summary, "4 libres");
console.log("OK: agenda, horario bloqueado, desbloqueo, disponibilidad modificada y capacidad mensual por doctor y fecha.");
