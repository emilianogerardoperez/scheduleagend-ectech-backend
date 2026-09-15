const ROLES = ["admin", "secretary", "doctor"];
const MODULES = [
  { key: "users", name: "Usuarios", roles: ["admin", "secretary"] },
  { key: "agenda", name: "Agenda", roles: ROLES },
  { key: "patients", name: "Pacientes", roles: ROLES },
  { key: "medical_records", name: "Historias clínicas", roles: ROLES },
  { key: "health_circuits", name: "Circuitos de salud", roles: ["admin", "secretary"] },
  { key: "social_works", name: "Obras sociales", roles: ["admin", "secretary"] },
  { key: "arts", name: "ART", roles: ["admin", "secretary"] },
  { key: "consultories", name: "Consultorios", roles: ["admin", "secretary"] },
  { key: "availability", name: "Disponibilidad de médicos", roles: ["admin", "secretary"] },
  { key: "cash_register", name: "Caja diaria", roles: ["secretary"] },
  { key: "backup", name: "Backup del sistema", roles: ["admin"] },
  { key: "assistant", name: "Asistente Tech", roles: ROLES },
];

function defaults() {
  return Object.fromEntries(ROLES.map((role) => [role, Object.fromEntries(MODULES.map((m) => [m.key, m.roles.includes(role)]))]));
}
function validatePermissions(value) {
  const bad = () => { const e = new Error("La configuración de módulos o roles no es válida."); e.status = 400; throw e; };
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== ROLES.length) bad();
  for (const role of ROLES) {
    if (!value[role] || Object.keys(value[role]).length !== MODULES.length) bad();
    for (const m of MODULES) {
      if (typeof value[role][m.key] !== "boolean" || (value[role][m.key] && !m.roles.includes(role))) bad();
    }
  }
  return value;
}
async function getConfiguration(db, clinicId) {
  const [rows] = await db.query("SELECT revision, permissions FROM clinic_module_access WHERE clinic_id = ?", [clinicId]);
  const permissions = defaults();
  if (rows.length) {
    const stored = typeof rows[0].permissions === "string" ? JSON.parse(rows[0].permissions) : rows[0].permissions;
    for (const role of ROLES) for (const m of MODULES) {
      if (m.roles.includes(role) && typeof stored?.[role]?.[m.key] === "boolean") permissions[role][m.key] = stored[role][m.key];
    }
  }
  return { revision: Number(rows[0]?.revision || 0), permissions, modules: MODULES, roles: ROLES };
}

// Catalog reads serve selectors in other enabled modules. Mutations always
// require their own module, and roleMiddleware still enforces operation rights.
function modulesForRequest(method, rawPath) {
  const path = rawPath.split("?")[0].replace(/\/$/, "");
  const read = method === "GET" || method === "HEAD";
  if (/^\/module-access(?:\/|$)/.test(path)) return [];
  if (/^\/(?:medical-records|patients\/[^/]+\/medical-(?:records|chart)|appointments\/[^/]+\/medical-record)(?:\/|$)/.test(path)) return ["medical_records"];
  if (/^\/health-circuits(?:\/|$)/.test(path)) return ["health_circuits"];
  if (/^\/(?:users|roles)(?:\/|$)/.test(path)) return ["users"];
  if (path === "/doctors") return ["users", "agenda", "health_circuits", "availability", "medical_records", "cash_register"];
  if (/^\/patients(?:\/|$)/.test(path)) return read ? ["patients", "agenda", "health_circuits", "medical_records"] : ["patients"];
  if (/^\/appointments(?:\/|$)/.test(path) || path === "/shift-status" || path === "/system/appointment-diagnostics") return read ? ["agenda", "medical_records", "cash_register"] : ["agenda"];
  if (/^\/(?:non-working-days|doctor-blocked-slots)(?:\/|$)/.test(path)) return ["agenda"];
  if (/^\/doctor-availability(?:\/|$)/.test(path)) return read ? ["availability", "agenda", "health_circuits"] : ["availability"];
  for (const [prefix, key] of [["social-works", "social_works"], ["arts", "arts"], ["consultories", "consultories"]]) {
    if (path === `/${prefix}` || path.startsWith(`/${prefix}/`)) {
      return read ? [key, ...(key === "consultories" ? ["agenda", "availability", "health_circuits"] : ["patients", "agenda", "medical_records"])] : [key];
    }
  }
  if (path.startsWith("/cash-register")) return ["cash_register"];
  if (path === "/system/backup") return ["backup"];
  if (path.startsWith("/tech-assistant")) return ["assistant"];
  return [];
}
async function isRequestEnabled(db, user, method, path) {
  const modules = modulesForRequest(method, path);
  if (!modules.length) return true;
  const config = await getConfiguration(db, user.clinicId);
  return modules.some((key) => config.permissions[user.role]?.[key] === true);
}
module.exports = { MODULES, ROLES, defaults, validatePermissions, getConfiguration, modulesForRequest, isRequestEnabled };
