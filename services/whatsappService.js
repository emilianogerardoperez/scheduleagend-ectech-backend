const WHATSAPP_API_VERSION = process.env.WHATSAPP_API_VERSION || "v23.0";

function normalizePhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return null;
  const defaultCountryCode = process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || "549";

  // En Argentina, WhatsApp requiere 549 + código de área + número.
  if (digits.startsWith("54") && !digits.startsWith("549")) {
    return `549${digits.slice(2).replace(/^0/, "")}`;
  }

  if (digits.startsWith("0")) {
    return `${defaultCountryCode}${digits.slice(1).replace(/^15/, "")}`;
  }

  return digits.startsWith("54") ? digits : `${defaultCountryCode}${digits}`;
}

function isConfigured() {
  return Boolean(
    process.env.WHATSAPP_ACCESS_TOKEN &&
      process.env.WHATSAPP_PHONE_NUMBER_ID &&
      process.env.WHATSAPP_REMINDER_TEMPLATE
  );
}

async function sendAppointmentReminder({ phone, patientName, date, time, doctorName, clinicName }) {
  if (!isConfigured()) {
    throw new Error("WhatsApp Cloud API no está configurada");
  }

  const to = normalizePhone(phone);
  if (!to) throw new Error("El paciente no tiene un teléfono válido");

  const response = await fetch(
    `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "template",
        template: {
          name: process.env.WHATSAPP_REMINDER_TEMPLATE,
          language: { code: process.env.WHATSAPP_TEMPLATE_LANGUAGE || "es_AR" },
          components: [
            {
              type: "body",
              parameters: [patientName, date, time, doctorName, clinicName].map((text) => ({
                type: "text",
                text: String(text || "-"),
              })),
            },
          ],
        },
      }),
    }
  );

  const result = await response.json();
  if (!response.ok) {
    throw new Error(result?.error?.message || `WhatsApp respondió HTTP ${response.status}`);
  }

  return { messageId: result.messages?.[0]?.id || null, phone: to };
}

module.exports = { isConfigured, normalizePhone, sendAppointmentReminder };
