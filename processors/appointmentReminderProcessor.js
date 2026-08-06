const db = require("../config/db");
const whatsapp = require("../services/whatsappService");

const TIME_ZONE = process.env.REMINDER_TIME_ZONE || "America/Argentina/Cordoba";
const SEND_HOUR = Number(process.env.REMINDER_SEND_HOUR || 18);
const CHECK_INTERVAL_MS = 60 * 1000;
let running = false;

function partsFor(date) {
  return Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );
}

function addDays(dateString, days) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function displayDate(dateString) {
  const [year, month, day] = dateString.split("-");
  return `${day}/${month}/${year}`;
}

async function processAppointmentReminders(targetDate) {
  if (!whatsapp.isConfigured()) {
    console.warn("Recordatorios WhatsApp omitidos: faltan variables de configuración");
    return { processed: 0, sent: 0, failed: 0 };
  }

  const [appointments] = await db.query(
    `
    SELECT a.id, a.start_datetime, p.first_name, p.last_name, p.phone,
           u.name AS doctor_name, c.name AS clinic_name
    FROM appointments a
    INNER JOIN patients p ON p.id = a.patient_id
    INNER JOIN users u ON u.id = a.doctor_id
    INNER JOIN clinics c ON c.id = a.clinic_id
    INNER JOIN shift_status ss ON ss.id = a.status_id
    WHERE DATE(a.start_datetime) = ?
      AND ss.name IN ('scheduled', 'confirmed')
      AND p.active = 1
      AND p.phone IS NOT NULL
      AND TRIM(p.phone) <> ''
    ORDER BY a.start_datetime
    `,
    [targetDate]
  );

  let sent = 0;
  let failed = 0;

  for (const appointment of appointments) {
    let [claim] = await db.query(
      `INSERT IGNORE INTO appointment_notifications
       (appointment_id, channel, notification_type, scheduled_for, status, attempts)
       VALUES (?, 'whatsapp', 'day_before', ?, 'processing', 1)`,
      [appointment.id, targetDate]
    );

    if (!claim.affectedRows) {
      [claim] = await db.query(
        `UPDATE appointment_notifications
         SET status = 'processing', attempts = attempts + 1, error_message = NULL
         WHERE appointment_id = ? AND channel = 'whatsapp'
           AND notification_type = 'day_before' AND scheduled_for = ?
           AND status = 'failed' AND attempts < 3
           AND updated_at < DATE_SUB(NOW(), INTERVAL 5 MINUTE)`,
        [appointment.id, targetDate]
      );
    }

    if (!claim.affectedRows) continue;

    try {
      const result = await whatsapp.sendAppointmentReminder({
        phone: appointment.phone,
        patientName: `${appointment.first_name || ""} ${appointment.last_name || ""}`.trim(),
        date: displayDate(targetDate),
        time: String(appointment.start_datetime).slice(11, 16),
        doctorName: appointment.doctor_name,
        clinicName: appointment.clinic_name,
      });

      await db.query(
        `UPDATE appointment_notifications
         SET status = 'sent', provider_message_id = ?, sent_at = NOW(), error_message = NULL
         WHERE appointment_id = ? AND channel = 'whatsapp'
           AND notification_type = 'day_before' AND scheduled_for = ?`,
        [result.messageId, appointment.id, targetDate]
      );
      sent += 1;
    } catch (error) {
      failed += 1;
      await db.query(
        `UPDATE appointment_notifications
         SET status = 'failed', error_message = ?
         WHERE appointment_id = ? AND channel = 'whatsapp'
           AND notification_type = 'day_before' AND scheduled_for = ?`,
        [String(error.message).slice(0, 1000), appointment.id, targetDate]
      );
      console.error(`Error enviando recordatorio del turno ${appointment.id}:`, error.message);
    }
  }

  return { processed: appointments.length, sent, failed };
}

async function tick() {
  if (running) return;
  const now = partsFor(new Date());
  if (Number(now.hour) !== SEND_HOUR) return;

  running = true;
  try {
    const today = `${now.year}-${now.month}-${now.day}`;
    const targetDate = addDays(today, 1);
    const result = await processAppointmentReminders(targetDate);
    console.log(`Recordatorios WhatsApp ${targetDate}:`, result);
  } catch (error) {
    console.error("Error en el procesador de recordatorios WhatsApp:", error);
  } finally {
    running = false;
  }
}

function startAppointmentReminderProcessor() {
  if (process.env.REMINDER_PROCESSOR_ENABLED === "false") return;
  tick();
  const timer = setInterval(tick, CHECK_INTERVAL_MS);
  timer.unref();
}

module.exports = { processAppointmentReminders, startAppointmentReminderProcessor };
