const { isRequestEnabled } = require("./moduleAccessService");
const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";

const tools = [
  {
    type: "function", name: "list_doctors",
    description: "Busca profesionales activos por nombre.", strict: true,
    parameters: { type: "object", properties: { query: { type: ["string", "null"] } }, required: ["query"], additionalProperties: false },
  },
  {
    type: "function", name: "search_patients",
    description: "Busca pacientes activos por nombre, apellido o DNI.", strict: true,
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
  },
  {
    type: "function", name: "get_available_slots",
    description: "Obtiene horarios disponibles de un profesional para una fecha YYYY-MM-DD.", strict: true,
    parameters: { type: "object", properties: { doctor_id: { type: "integer" }, date: { type: "string" } }, required: ["doctor_id", "date"], additionalProperties: false },
  },
  {
    type: "function", name: "prepare_appointment",
    description: "Prepara un turno para confirmación humana. No crea el turno.", strict: true,
    parameters: {
      type: "object",
      properties: {
        patient_id: { type: "integer" }, doctor_id: { type: "integer" },
        consultory_id: { type: ["integer", "null"] }, start_datetime: { type: "string" },
        end_datetime: { type: "string" }, reason: { type: ["string", "null"] }, notes: { type: ["string", "null"] },
      },
      required: ["patient_id", "doctor_id", "consultory_id", "start_datetime", "end_datetime", "reason", "notes"],
      additionalProperties: false,
    },
  },
];

async function runTechAssistant({ db, clinicId, userId, role, authorization, messages }) {
  if (!process.env.OPENAI_API_KEY) {
    const error = new Error("El asistente IA no está configurado");
    error.code = "TECH_AI_NOT_CONFIGURED";
    throw error;
  }

  let input = (messages || []).slice(-12).map((message) => ({
    role: message.author === "tech" ? "assistant" : "user",
    content: String(message.text || "").slice(0, 2000),
  }));
  let pendingAction = null;

  for (let iteration = 0; iteration < 6; iteration += 1) {
    const response = await callOpenAI(input, buildInstructions(role));
    const calls = (response.output || []).filter((item) => item.type === "function_call");

    if (!calls.length) {
      return { text: getOutputText(response) || "No pude completar la consulta.", pending_action: pendingAction };
    }

    const outputs = [];
    for (const call of calls) {
      const args = JSON.parse(call.arguments || "{}");
      const result = await executeTool(call.name, args, { db, clinicId, userId, role, authorization });
      if (call.name === "prepare_appointment" && result.pending_action) pendingAction = result.pending_action;
      outputs.push({ type: "function_call_output", call_id: call.call_id, output: JSON.stringify(result) });
    }
    input = [...input, ...(response.output || []), ...outputs];
  }

  return { text: "La consulta requirió demasiados pasos. Indicá profesional y fecha.", pending_action: null };
}

async function callOpenAI(input, instructions) {
  const response = await fetch(OPENAI_RESPONSES_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-5.6-terra", instructions, input, tools,
      reasoning: { effort: "low" }, max_output_tokens: 1200, store: false,
    }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || "Error consultando OpenAI");
  return data;
}

function buildInstructions(role) {
  return `Sos Tech, asistente de agenda de una clínica argentina. Fecha actual: ${new Date().toISOString().slice(0, 10)}. Respondé siempre en español claro y breve.
Rol del usuario: ${role}. Consultá herramientas y nunca inventes IDs ni disponibilidad. Para preparar un turno necesitás un único paciente, profesional y horario devueltos por herramientas; ante ambigüedad preguntá.
Solo admin y secretary pueden preparar turnos. prepare_appointment no guarda: indicá que debe confirmarse con el botón. No afirmes que fue creado antes de confirmarlo. No solicites ni muestres información clínica sensible.`;
}

async function executeTool(name, args, context) {
    const paths = { list_doctors: ["GET", "/doctors"], search_patients: ["GET", "/patients"], get_available_slots: ["GET", "/appointments/available-slots"], prepare_appointment: ["POST", "/appointments"] };
    const operation = paths[name];
    if (operation && !await isRequestEnabled(context.db, context, ...operation)) return { error: "El administrador deshabilitó este módulo para tu rol." };
  if (name === "list_doctors") {
    const term = `%${String(args.query || "").trim()}%`;
    const [rows] = await context.db.query(
      `SELECT u.id, u.name FROM users u INNER JOIN roles r ON r.id = u.role_id
       WHERE u.clinic_id = ? AND u.active = 1 AND r.name = 'doctor'
         AND (? IS NULL OR u.id = ?) AND (? = '%%' OR u.name LIKE ?)
       ORDER BY u.name LIMIT 12`, [
        context.clinicId,
        context.role === "doctor" ? context.userId : null,
        context.role === "doctor" ? context.userId : null,
        term,
        term,
      ]
    );
    return { doctors: rows };
  }
  if (name === "search_patients") {
    const term = `%${String(args.query || "").trim()}%`;
    const [rows] = await context.db.query(
      `SELECT id, first_name, last_name, dni FROM patients WHERE clinic_id = ? AND active = 1
       AND (first_name LIKE ? OR last_name LIKE ? OR dni LIKE ?) ORDER BY last_name, first_name LIMIT 10`,
      [context.clinicId, term, term, term]
    );
    return { patients: rows };
  }
  if (name === "get_available_slots") {
    const query = new URLSearchParams({ doctor_id: String(args.doctor_id), date: String(args.date) });
    const response = await fetch(`http://127.0.0.1:${process.env.PORT || 4001}/appointments/available-slots?${query}`, {
      headers: { Authorization: context.authorization || "" },
    });
    const data = await response.json();
    return response.ok ? { slots: data } : { error: data.message || "No se pudo consultar" };
  }
  if (name === "prepare_appointment") {
    if (!["admin", "secretary"].includes(context.role)) return { error: "El rol no tiene permiso para crear turnos" };
    return { requires_confirmation: true, pending_action: { ...args, reason: args.reason || "", notes: args.notes || "", is_overbook: false } };
  }
  return { error: "Herramienta desconocida" };
}

function getOutputText(response) {
  return (response.output || []).filter((item) => item.type === "message")
    .flatMap((item) => item.content || []).filter((item) => item.type === "output_text")
    .map((item) => item.text).join("\n").trim();
}

module.exports = { runTechAssistant };
