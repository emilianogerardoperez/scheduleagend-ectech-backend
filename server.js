const { normalizeDoctorObservation } = require("./services/doctorObservation");
const { getBlockedSlots, hasBlockedSlot } = require("./services/doctorBlockedSlots");

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
require("dotenv").config();
const path = require("path");
const uploadClinicAssets = require("./middlewares/uploadClinicAssets");
const db = require("./config/db");
const authMiddleware = require("./middlewares/authMiddleware");
const roleMiddleware = require("./middlewares/roleMiddleware");
const { createClinicBackup } = require("./services/systemBackupService");
const { runTechAssistant } = require("./services/techAssistantService");
const {
  startAppointmentReminderProcessor,
} = require("./processors/appointmentReminderProcessor");

const app = express();
const techAssistantLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { message: "Se alcanzó el límite temporal de consultas a Tech" },
});

const APPOINTMENT_ALLOWED_STATUSES = [
  "scheduled",
  "confirmed",
  "waiting",
  "cancelled",
  "completed",
  "no_show",
];
const APPOINTMENT_BLOCKING_STATUSES = ["scheduled", "waiting"];

const PORT = process.env.PORT || 4001;
const NODE_ENV = process.env.NODE_ENV || "development";
const JWT_SECRET = process.env.JWT_SECRET;
const allowedOrigins = [
  process.env.FRONTEND_URL,
  ...(process.env.CORS_ORIGINS || "").split(","),
]
  .map((origin) => origin && origin.trim())
  .filter(Boolean);
const isDevelopment = NODE_ENV !== "production";
const localOriginPattern =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d+)?$/;

function isOriginAllowed(origin) {
  if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
    return true;
  }

  return isDevelopment && localOriginPattern.test(origin);
}

if (NODE_ENV === "production" && !JWT_SECRET) {
  throw new Error("JWT_SECRET es obligatorio en producción");
}

app.set("trust proxy", 1);
app.use(
  helmet({
    crossOriginResourcePolicy: false,
  })
);
app.use(
  cors({
    origin(origin, callback) {
      if (isOriginAllowed(origin)) {
        return callback(null, true);
      }

      return callback(new Error("Origen no permitido por CORS"));
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "2mb" }));
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

app.get("/health", async (req, res) => {
  try {
    await db.query("SELECT 1");
    res.json({ status: "ok", environment: NODE_ENV });
  } catch (error) {
    res.status(503).json({ status: "error", message: "DB no disponible" });
  }
});

app.post(
  "/tech-assistant/chat",
  techAssistantLimiter,
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const result = await runTechAssistant({
        db, clinicId: req.user.clinicId, userId: req.user.userId, role: req.user.role,
        authorization: req.headers.authorization, messages: req.body.messages,
      });
      return res.json(result);
    } catch (error) {
      console.error("ERROR POST /tech-assistant/chat =>", error);
      if (error.code === "TECH_AI_NOT_CONFIGURED") {
        return res.status(503).json({ code: error.code, message: error.message });
      }
      return res.status(502).json({ message: "Tech no pudo procesar la consulta en este momento" });
    }
  }
);

app.post(
  "/system/backup",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const userId = req.user.userId;
      const { buffer, generatedAt } = await createClinicBackup(db, {
        clinicId,
        requestedBy: userId,
      });
      const timestamp = generatedAt.replace(/[:.]/g, "-");
      const filename = `ectech-backup-clinic-${clinicId}-${timestamp}.json`;

      await writeAuditLog(db, {
        clinicId,
        userId,
        module: "system",
        action: "create",
        recordId: clinicId,
        newData: {
          event: "system_backup",
          filename,
          size: buffer.length,
        },
        req,
      });

      res.set({
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(buffer.length),
        "Cache-Control": "no-store, private",
        Pragma: "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      return res.send(buffer);
    } catch (error) {
      console.error("ERROR POST /system/backup =>", error);
      return res.status(500).json({
        message: "No se pudo generar el respaldo del sistema",
      });
    }
  }
);

async function getShiftStatusIdByName(name) {
  const [rows] = await db.query(
    "SELECT id FROM shift_status WHERE name = ? LIMIT 1",
    [name]
  );

  if (!rows.length) {
    throw new Error(`Estado de turno no encontrado: ${name}`);
  }

  return rows[0].id;
}

async function getShiftStatusIdsByNames(names) {
  const placeholders = names.map(() => "?").join(", ");
  const [rows] = await db.query(
    `SELECT id, name FROM shift_status WHERE name IN (${placeholders})`,
    names
  );
  const idsByName = new Map(rows.map((row) => [row.name, row.id]));
  const missingStatuses = names.filter((name) => !idsByName.has(name));

  if (missingStatuses.length) {
    throw new Error(
      `Estados de turno no encontrados: ${missingStatuses.join(", ")}`
    );
  }

  return names.map((name) => idsByName.get(name));
}

async function getBlockingAppointments(
  executor,
  {
    clinicId,
    doctorId,
    startDatetime,
    endDatetime,
    excludeAppointmentId = null,
    lock = false,
  }
) {
  const blockingStatusIds = await getShiftStatusIdsByNames(
    APPOINTMENT_BLOCKING_STATUSES
  );
  let sql = `
    SELECT
      a.id, a.patient_id, a.doctor_id, a.consultory_id,
      a.start_datetime, a.end_datetime, a.created_at,
      ss.name AS status,
      CONCAT(p.first_name, ' ', p.last_name) AS patient_name
    FROM appointments a
    INNER JOIN shift_status ss ON ss.id = a.status_id
    INNER JOIN patients p ON p.id = a.patient_id
    WHERE a.clinic_id = ?
      AND a.doctor_id = ?
      AND a.status_id IN (${getSqlPlaceholders(blockingStatusIds)})
      AND a.start_datetime < ?
      AND a.end_datetime > ?`;
  const params = [
    clinicId,
    doctorId,
    ...blockingStatusIds,
    endDatetime,
    startDatetime,
  ];

  if (excludeAppointmentId) {
    sql += " AND a.id <> ?";
    params.push(excludeAppointmentId);
  }

  sql += ` ORDER BY a.start_datetime ASC${lock ? " FOR UPDATE" : ""}`;
  const [rows] = await executor.query(sql, params);
  return rows;
}

function getSqlPlaceholders(values) {
  return values.map(() => "?").join(", ");
}

async function writeAuditLog(
  executor,
  { clinicId, userId, module, action, recordId, oldData = null, newData = null, req }
) {
  await executor.query(
    `
    INSERT INTO audit_logs (
      clinic_id,
      user_id,
      module,
      action,
      record_id,
      old_data,
      new_data,
      ip_address,
      user_agent
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    [
      clinicId,
      userId,
      module,
      action,
      String(recordId),
      oldData ? JSON.stringify(oldData) : null,
      newData ? JSON.stringify(newData) : null,
      req.ip || null,
      req.headers["user-agent"] || null,
    ]
  );
}

async function getAppointmentSnapshot(executor, appointmentId, clinicId) {
  const [rows] = await executor.query(
    `
    SELECT
      id,
      clinic_id,
      patient_id,
      doctor_id,
      consultory_id,
      start_datetime,
      DATE_FORMAT(start_datetime, '%Y-%m-%d') AS appointment_date,
      end_datetime,
      status_id,
      is_overbook,
      reason,
      notes,
      created_by,
      updated_by,
      cancelled_by,
      cancelled_at,
      created_at,
      updated_at
    FROM appointments
    WHERE id = ? AND clinic_id = ?
    LIMIT 1
    `,
    [appointmentId, clinicId]
  );

  return rows[0] || null;
}

function isValidTimeString(value) {
  return /^([01]\d|2[0-3]):([0-5]\d)(:([0-5]\d))?$/.test(value);
}

function normalizeTimeString(value) {
  if (!value) return value;
  return value.length === 5 ? `${value}:00` : value;
}

function getWeekdayFromDateString(dateString) {
  const date = new Date(`${dateString}T00:00:00`);
  if (Number.isNaN(date.getTime())) return null;
  return date.getDay(); // 0 domingo - 6 sábado
}

function timeToMinutes(timeString) {
  const [hours, minutes] = String(timeString).split(":").map(Number);
  return hours * 60 + minutes;
}

function minutesToTime(totalMinutes) {
  const hours = Math.floor(totalMinutes / 60)
    .toString()
    .padStart(2, "0");

  const minutes = (totalMinutes % 60).toString().padStart(2, "0");

  return `${hours}:${minutes}:00`;
}

async function getOrCreateMedicalChart(connection, clinicId, patientId, actorUserId) {
  const [existingCharts] = await connection.query(
    `
    SELECT id
    FROM medical_charts
    WHERE clinic_id = ? AND patient_id = ?
    LIMIT 1
    `,
    [clinicId, patientId]
  );

  if (existingCharts.length) {
    return existingCharts[0].id;
  }

  const [patientRows] = await connection.query(
    `
    SELECT
      id,
      clinic_id,
      first_name,
      last_name,
      dni,
      birth_date,
      gender,
      insurance_number
    FROM patients
    WHERE id = ? AND clinic_id = ?
    LIMIT 1
    `,
    [patientId, clinicId]
  );

  if (!patientRows.length) {
    throw new Error("Paciente no encontrado para crear historia clínica");
  }

  const patient = patientRows[0];

  const chartCode = `HC-${clinicId}-${patientId}`;

  const [result] = await connection.query(
    `
    INSERT INTO medical_charts (
      clinic_id,
      patient_id,
      chart_code,
      opened_at,
      patient_full_name,
      patient_dni,
      patient_birth_date,
      patient_gender,
      insurance_number,
      active,
      created_by,
      updated_by,
      created_at,
      updated_at
    )
    VALUES (?, ?, ?, NOW(), ?, ?, ?, ?, ?, 1, ?, ?, NOW(), NOW())
    `,
    [
      clinicId,
      patientId,
      chartCode,
      `${patient.first_name || ""} ${patient.last_name || ""}`.trim(),
      patient.dni || null,
      patient.birth_date || null,
      patient.gender || null,
      patient.insurance_number || null,
      actorUserId,
      actorUserId,
    ]
  );
  return result.insertId;
}

// Crea clínica + admin inicial

app.post(
  "/auth/register",
  uploadClinicAssets.fields([
    { name: "logo", maxCount: 1 },
    { name: "favicon", maxCount: 1 },
  ]),
  async (req, res) => {
    const {
      clinicName,
      subdomain,
      cuit,
      adminName,
      phone,
      email,
      address,
      password,
    } = req.body;

    console.log("BODY REGISTER =>", req.body);
    console.log("FILES REGISTER =>", req.files);

    if (!clinicName || !subdomain || !adminName || !email || !password) {
      return res.status(400).json({
        message: "Faltan campos obligatorios",
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        message: "La contraseña debe tener al menos 8 caracteres",
      });
    }

    const cleanSubdomain = subdomain
      .toLowerCase()
      .trim()
      .replace(/\s+/g, "")
      .replace(/[^a-z0-9-]/g, "");

    const reservedSubdomains = ["www", "api", "admin", "root"];

    if (!cleanSubdomain) {
      return res.status(400).json({
        message: "Subdominio inválido",
      });
    }

    if (reservedSubdomains.includes(cleanSubdomain)) {
      return res.status(400).json({
        message: "Ese subdominio no está disponible",
      });
    }

    let connection;

    try {
      connection = await db.getConnection();
      await connection.beginTransaction();

      const [existingClinic] = await connection.query(
        "SELECT id FROM clinics WHERE subdomain = ?",
        [cleanSubdomain]
      );

      if (existingClinic.length > 0) {
        await connection.rollback();
        return res.status(400).json({
          message: "El subdominio ya está en uso",
        });
      }

      const [roles] = await connection.query(
        "SELECT id FROM roles WHERE name = 'admin' LIMIT 1"
      );

      if (!roles.length) {
        await connection.rollback();
        return res.status(500).json({
          message: "El rol admin no existe en la base de datos",
        });
      }

      const adminRoleId = roles[0].id;
      const hashedPassword = await bcrypt.hash(password, 10);

      const logoFile = req.files?.logo?.[0] || null;
      const faviconFile = req.files?.favicon?.[0] || null;

      const logoUrl = logoFile ? `/uploads/logos/${logoFile.filename}` : null;
      const faviconUrl = faviconFile
        ? `/uploads/favicons/${faviconFile.filename}`
        : null;

      const [clinicResult] = await connection.query(
        `
        INSERT INTO clinics (
          name,
          subdomain,
          cuit,
          adminName,
          phone,
          email,
          address,
          logo_url,
          favicon_url,
          active
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        `,
        [
          clinicName,
          cleanSubdomain,
          cuit || null,
          adminName,
          phone || null,
          email,
          address || null,
          logoUrl,
          faviconUrl,
        ]
      );

      const clinicId = clinicResult.insertId;

      const [userResult] = await connection.query(
        `
        INSERT INTO users (
          clinic_id,
          name,
          email,
          password,
          role_id,
          phone,
          active
        )
        VALUES (?, ?, ?, ?, ?, ?, 1)
        `,
        [clinicId, adminName, email, hashedPassword, adminRoleId, phone || null]
      );

      await connection.commit();

      return res.status(201).json({
        message: "Clínica creada correctamente",
        clinic: {
          id: clinicId,
          name: clinicName,
          subdomain: cleanSubdomain,
          logo_url: logoUrl,
          favicon_url: faviconUrl,
        },
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error("ERROR REGISTER =>", error);

      return res.status(500).json({
        message: "Error al crear la clínica",
        error: error.message,
      });
    } finally {
      if (connection) connection.release();
    }
  }
);
/**
 * LOGIN REAL
 */
app.post("/auth/login", async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({
      message: "Email y contraseña son obligatorios",
    });
  }

  try {
    const [users] = await db.query(
  `
  SELECT 
    u.id,
    u.clinic_id,
    u.name,
    u.email,
    u.password,
    u.role_id,
    r.name AS role,
    u.active,
    c.name AS clinic_name,
    c.subdomain,
    c.logo_url,
    c.favicon_url,
    c.active AS clinic_active
  FROM users u
  INNER JOIN clinics c ON c.id = u.clinic_id
  INNER JOIN roles r ON r.id = u.role_id
  WHERE u.email = ?
  LIMIT 1
  `,
  [email]
);

    if (users.length === 0) {
      return res.status(401).json({
        message: "Credenciales inválidas",
      });
    }

    const user = users[0];

    if (!user.active) {
      return res.status(403).json({
        message: "Usuario inactivo",
      });
    }

    if (!user.clinic_active) {
      return res.status(403).json({
        message: "La clínica está inactiva",
      });
    }

    const passwordOk = await bcrypt.compare(password, user.password);

    if (!passwordOk) {
      return res.status(401).json({
        message: "Credenciales inválidas",
      });
    }

    const token = jwt.sign(
      {
        userId: user.id,
        clinicId: user.clinic_id,
        role: user.role,
        subdomain: user.subdomain,
        name: user.name,
        email: user.email,
      },
      JWT_SECRET,
      { expiresIn: "8h" }
    );

    await db.query(
      `
      UPDATE users
      SET last_login = NOW()
      WHERE id = ?
      `,
      [user.id]
    );

    await db.query(
      `
      INSERT INTO audit_logs (
        clinic_id,
        user_id,
        module,
        action,
        record_id,
        new_data,
        ip_address,
        user_agent
      )
      VALUES (?, ?, 'auth', 'login', ?, ?, ?, ?)
      `,
      [
        user.clinic_id,
        user.id,
        String(user.id),
        JSON.stringify({
          email: user.email,
          role: user.role,
          login_at: new Date().toISOString(),
        }),
        req.ip || null,
        req.headers["user-agent"] || null,
      ]
    );

    return res.json({
  message: "Login correcto",
  token,
  user: {
    id: user.id,
    clinicId: user.clinic_id,
    name: user.name,
    email: user.email,
    role: user.role,
  },
  clinic: {
    id: user.clinic_id,
    name: user.clinic_name,
    subdomain: user.subdomain,
    logo_url: user.logo_url,
    favicon_url: user.favicon_url,
  },
});
  } catch (error) {
    console.error("Error en login:", error);
    return res.status(500).json({
      message: "Error al iniciar sesión",
      error: error.message,
    });
  }
});

/**
 * RUTAS PROTEGIDAS DE PRUEBA
 */
app.get("/me", authMiddleware, async (req, res) => {
  return res.json({
    message: "Usuario autenticado",
    user: req.user,
  });
});

app.get(
  "/admin-only",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    return res.json({
      message: "Bienvenido admin",
      user: req.user,
    });
  }
);

app.get(
  "/staff",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    return res.json({
      message: "Ruta permitida para personal",
      user: req.user,
    });
  }
);

const DOCTOR_CONTRACT_TYPES = [
  "none",
  "location_contract",
  "employment_relationship",
  "service_contract",
  "other",
];

// Endpoints de Users //


async function userManagementAccess(req, res, next) {
  if (req.user.role === "admin") return next();
  const permittedRoles = ["doctor", "secretary"];
  if (req.body?.role !== undefined && !permittedRoles.includes(req.body.role)) {
    return res.status(403).json({ message: "Secretaría solo puede asignar los roles de médico o secretaría" });
  }
  if (req.params.id) {
    try {
      const [rows] = await db.query(
        "SELECT r.name AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ? AND u.clinic_id = ?",
        [req.params.id, req.user.clinicId]
      );
      if (!rows.length) return res.status(404).json({ message: "Usuario no encontrado" });
      if (!permittedRoles.includes(rows[0].role)) return res.status(403).json({ message: "Secretaría no puede administrar este usuario" });
    } catch (error) {
      console.error("Error verificando permisos de usuarios:", error);
      return res.status(500).json({ message: "No se pudieron verificar los permisos" });
    }
  }
  next();
}

app.patch(
  "/users/:id/status",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  userManagementAccess,
  async (req, res) => {
    const userId = Number(req.params.id);
    const { active } = req.body;
    if (!Number.isSafeInteger(userId) || userId <= 0 || typeof active !== "boolean") {
      return res.status(400).json({ message: "Usuario o estado inválido" });
    }
    try {
      const [result] = await db.query(
        "UPDATE users SET active = ? WHERE id = ? AND clinic_id = ?",
        [active ? 1 : 0, userId, req.user.clinicId]
      );
      if (!result.affectedRows) return res.status(404).json({ message: "Usuario no encontrado" });
      res.json({ message: active ? "Usuario activado" : "Usuario desactivado" });
    } catch (error) {
      console.error("Error actualizando estado de usuario:", error);
      res.status(500).json({ message: "No se pudo actualizar el estado del usuario" });
    }
  }
);

app.get(
  "/users",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  userManagementAccess,
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;

      const [users] = await db.query(
        `
        SELECT 
          u.id,
          u.name,
          u.email,
          u.phone,
          u.contract_type,
          u.observation_title,
          u.observation_text,
          u.active,
          r.name AS role
        FROM users u
        INNER JOIN roles r ON r.id = u.role_id
        WHERE u.clinic_id = ? AND (? = 'admin' OR r.name IN ('doctor', 'secretary'))
        ORDER BY u.created_at DESC
        `,
        [clinicId, req.user.role]
      );

      res.json(users);
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error obteniendo usuarios",
      });
    }
  }
);
app.post(
  "/users",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  userManagementAccess,
  async (req, res) => {
    const { name, email, password, role, phone, contract_type, observation_title, observation_text } = req.body;

    if (!name || !email || !password || !role) {
      return res.status(400).json({
        message: "Faltan campos obligatorios",
      });
    }

    let observation;
    try {
      observation = normalizeDoctorObservation(role, observation_title, observation_text);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }

    if (
      role === "doctor" &&
      contract_type &&
      !DOCTOR_CONTRACT_TYPES.includes(contract_type)
    ) {
      return res.status(400).json({ message: "Tipo de contrato inválido" });
    }

    try {
      const clinicId = req.user.clinicId;

      const [roleRow] = await db.query(
        "SELECT id FROM roles WHERE name = ? LIMIT 1",
        [role]
      );

      if (!roleRow.length) {
        return res.status(400).json({
          message: "Rol inválido",
        });
      }

      const roleId = roleRow[0].id;

      const hashedPassword = await bcrypt.hash(password, 10);

      const [result] = await db.query(
        `
        INSERT INTO users (
          clinic_id,
          name,
          email,
          password,
          role_id,
          phone,
          contract_type,
          observation_title,
          observation_text,
          active
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        `,
        [
          clinicId,
          name,
          email,
          hashedPassword,
          roleId,
          phone || null,
          role === "doctor" ? contract_type || "none" : null,
          observation.title,
          observation.text,
        ]
      );

      res.status(201).json({
        message: "Usuario creado",
        id: result.insertId,
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error creando usuario",
      });
    }
  }
);

app.delete(
  "/users/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  userManagementAccess,
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const userId = req.params.id;

      await db.query(
        `
        UPDATE users
        SET active = 0
        WHERE id = ? AND clinic_id = ?
        `,
        [userId, clinicId]
      );

      res.json({ message: "Usuario desactivado" });
    } catch (error) {
      res.status(500).json({
        message: "Error eliminando usuario",
      });
    }
  }
);

app.get(
  "/users/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  userManagementAccess,
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const userId = req.params.id;

      const [rows] = await db.query(
        `
        SELECT 
          u.id,
          u.name,
          u.email,
          u.phone,
          u.contract_type,
          u.observation_title,
          u.observation_text,
          u.active,
          r.name AS role
        FROM users u
        INNER JOIN roles r ON r.id = u.role_id
        WHERE u.id = ? AND u.clinic_id = ?
        LIMIT 1
        `,
        [userId, clinicId]
      );

      if (!rows.length) {
        return res.status(404).json({
          message: "Usuario no encontrado",
        });
      }

      res.json(rows[0]);
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error obteniendo usuario",
      });
    }
  }
);

app.put(
  "/users/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  userManagementAccess,
  async (req, res) => {
    const { name, email, password, role, phone, contract_type, active, observation_title, observation_text } = req.body;

    if (!name || !email || !role) {
      return res.status(400).json({
        message: "Faltan campos obligatorios",
      });
    }

    let observation;
    try {
      observation = normalizeDoctorObservation(role, observation_title, observation_text);
    } catch (error) {
      return res.status(400).json({ message: error.message });
    }

    if (
      role === "doctor" &&
      contract_type &&
      !DOCTOR_CONTRACT_TYPES.includes(contract_type)
    ) {
      return res.status(400).json({ message: "Tipo de contrato inválido" });
    }

    try {
      const clinicId = req.user.clinicId;
      const userId = req.params.id;

      const [roleRows] = await db.query(
        "SELECT id FROM roles WHERE name = ? LIMIT 1",
        [role]
      );

      if (!roleRows.length) {
        return res.status(400).json({
          message: "Rol inválido",
        });
      }

      const roleId = roleRows[0].id;

      const [existing] = await db.query(
        "SELECT id FROM users WHERE id = ? AND clinic_id = ? LIMIT 1",
        [userId, clinicId]
      );

      if (!existing.length) {
        return res.status(404).json({
          message: "Usuario no encontrado",
        });
      }

      const [emailConflict] = await db.query(
        `
        SELECT id
        FROM users
        WHERE clinic_id = ? AND email = ? AND id <> ?
        LIMIT 1
        `,
        [clinicId, email, userId]
      );

      if (emailConflict.length) {
        return res.status(400).json({
          message: "Ya existe otro usuario con ese email en la clínica",
        });
      }

      if (password && password.trim()) {
        if (password.trim().length < 8) {
          return res.status(400).json({
            message: "La contraseña debe tener al menos 8 caracteres",
          });
        }

        const hashedPassword = await bcrypt.hash(password.trim(), 10);

        await db.query(
          `
          UPDATE users
          SET
            name = ?,
            email = ?,
            password = ?,
            role_id = ?,
            phone = ?,
            contract_type = ?,
            observation_title = ?,
            observation_text = ?,
            active = ?
          WHERE id = ? AND clinic_id = ?
          `,
          [
            name,
            email,
            hashedPassword,
            roleId,
            phone || null,
            role === "doctor" ? contract_type || "none" : null,
          observation.title,
          observation.text,
            active ? 1 : 0,
            userId,
            clinicId,
          ]
        );
      } else {
        await db.query(
          `
          UPDATE users
          SET
            name = ?,
            email = ?,
            role_id = ?,
            phone = ?,
            contract_type = ?,
            observation_title = ?,
            observation_text = ?,
            active = ?
          WHERE id = ? AND clinic_id = ?
          `,
          [
            name,
            email,
            roleId,
            phone || null,
            role === "doctor" ? contract_type || "none" : null,
          observation.title,
          observation.text,
            active ? 1 : 0,
            userId,
            clinicId,
          ]
        );
      }

      res.json({
        message: "Usuario actualizado correctamente",
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error actualizando usuario",
      });
    }
  }
);


// pacientes //

app.get(
  "/patients",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;

      const [patients] = await db.query(
  `
  SELECT
    p.id,
    p.first_name,
    p.last_name,
    p.dni,
    p.birth_date,
    p.gender,
    p.phone,
    p.landline_phone,
    p.is_center_affiliate,
    p.email,
    p.city,
    p.province,
    p.social_work_id,
    p.art_id,
    sw.name AS social_work_name,
    a.name AS art_name,
    p.insurance_number,
    p.active,
    p.created_at
  FROM patients p
  LEFT JOIN social_works sw ON p.social_work_id = sw.id
  LEFT JOIN arts a ON p.art_id = a.id
  WHERE p.clinic_id = ?
  ORDER BY p.created_at DESC
  `,
  [clinicId]
);

      res.json(patients);
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error obteniendo pacientes",
      });
    }
  }
);

app.get(
  "/patients/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const patientId = req.params.id;

      const [rows] = await db.query(
  `
  SELECT
    p.id,
    p.first_name,
    p.last_name,
    p.dni,
    p.birth_date,
    p.gender,
    p.phone,
    p.landline_phone,
    p.is_center_affiliate,
    p.email,
    p.address,
    p.city,
    p.province,
    p.social_work_id,
    p.art_id,
    sw.name AS social_work_name,
    a.name AS art_name,
    p.insurance_number,
    p.emergency_contact_name,
    p.emergency_contact_phone,
    p.notes,
    p.active,
    p.created_at,
    p.updated_at
  FROM patients p
  LEFT JOIN social_works sw ON p.social_work_id = sw.id
  LEFT JOIN arts a ON p.art_id = a.id
  WHERE p.id = ? AND p.clinic_id = ?
  LIMIT 1
  `,
  [patientId, clinicId]
);

      if (!rows.length) {
        return res.status(404).json({
          message: "Paciente no encontrado",
        });
      }

      res.json(rows[0]);
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error obteniendo paciente",
      });
    }
  }
);

app.post(
  "/patients",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  require("./middlewares/patientDniMiddleware"),
  async (req, res) => {
    const {
  first_name,
  last_name,
  dni,
  birth_date,
  gender,
  phone,
  landline_phone,
  is_center_affiliate,
  email,
  address,
  city,
  province,
  social_work_id,
  art_id,
  insurance_number,
  emergency_contact_name,
  emergency_contact_phone,
  notes,
} = req.body;

    if (!first_name || !last_name) {
      return res.status(400).json({
        message: "Nombre y apellido son obligatorios",
      });
    }

    try {
      const clinicId = req.user.clinicId;

      if (dni) {
        const [existing] = await db.query(
          `
          SELECT id
          FROM patients
          WHERE clinic_id = ? AND dni = ?
          LIMIT 1
          `,
          [clinicId, dni]
        );

        if (existing.length) {
          return res.status(400).json({
            message: "Ya existe un paciente con ese DNI en la clínica",
          });
        }
      }

      const [result] = await db.query(
  `
  INSERT INTO patients (
    clinic_id,
    first_name,
    last_name,
    dni,
    birth_date,
    gender,
    phone,
    landline_phone,
    is_center_affiliate,
    email,
    address,
    city,
    province,
    social_work_id,
    art_id,
    insurance_number,
    emergency_contact_name,
    emergency_contact_phone,
    notes,
    active
  )
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `,
  [
    clinicId,
    first_name,
    last_name,
    dni || null,
    birth_date || null,
    gender || null,
    phone || null,
    landline_phone || null,
    is_center_affiliate ? 1 : 0,
    email || null,
    address || null,
    city || null,
    province || null,
    social_work_id || null,
    art_id || null,
    insurance_number || null,
    emergency_contact_name || null,
    emergency_contact_phone || null,
    notes || null,
  ]
);

      res.status(201).json({
        message: "Paciente creado correctamente",
        id: result.insertId,
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error creando paciente",
      });
    }
  }
);

app.put(
  "/patients/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  require("./middlewares/patientDniMiddleware"),
  async (req, res) => {
    const {
  first_name,
  last_name,
  dni,
  birth_date,
  gender,
  phone,
  landline_phone,
  is_center_affiliate,
  email,
  address,
  city,
  province,
  social_work_id,
  art_id,
  insurance_number,
  emergency_contact_name,
  emergency_contact_phone,
  notes,
  active,
} = req.body;

    if (!first_name || !last_name) {
      return res.status(400).json({
        message: "Nombre y apellido son obligatorios",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const patientId = req.params.id;

      const [existingPatient] = await db.query(
        `
        SELECT id
        FROM patients
        WHERE id = ? AND clinic_id = ?
        LIMIT 1
        `,
        [patientId, clinicId]
      );

      if (!existingPatient.length) {
        return res.status(404).json({
          message: "Paciente no encontrado",
        });
      }

      if (dni) {
        const [dniConflict] = await db.query(
          `
          SELECT id
          FROM patients
          WHERE clinic_id = ? AND dni = ? AND id <> ?
          LIMIT 1
          `,
          [clinicId, dni, patientId]
        );

        if (dniConflict.length) {
          return res.status(400).json({
            message: "Ya existe otro paciente con ese DNI en la clínica",
          });
        }
      }

     await db.query(
  `
  UPDATE patients
  SET
    first_name = ?,
    last_name = ?,
    dni = ?,
    birth_date = ?,
    gender = ?,
    phone = ?,
    landline_phone = ?,
    is_center_affiliate = ?,
    email = ?,
    address = ?,
    city = ?,
    province = ?,
    social_work_id = ?,
    art_id = ?,
    insurance_number = ?,
    emergency_contact_name = ?,
    emergency_contact_phone = ?,
    notes = ?,
    active = ?
  WHERE id = ? AND clinic_id = ?
  `,
  [
    first_name,
    last_name,
    dni || null,
    birth_date || null,
    gender || null,
    phone || null,
    landline_phone || null,
    is_center_affiliate ? 1 : 0,
    email || null,
    address || null,
    city || null,
    province || null,
    social_work_id || null,
    art_id || null,
    insurance_number || null,
    emergency_contact_name || null,
    emergency_contact_phone || null,
    notes || null,
    active ? 1 : 0,
    patientId,
    clinicId,
  ]
);

      res.json({
        message: "Paciente actualizado correctamente",
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error actualizando paciente",
      });
    }
  }
);

app.patch(
  "/patients/:id/status",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  async (req, res) => {
    const { active } = req.body;

    if (typeof active !== "boolean") {
      return res.status(400).json({
        message: "El estado active es obligatorio y debe ser booleano",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const patientId = req.params.id;

      const [existingPatient] = await db.query(
        `
        SELECT id
        FROM patients
        WHERE id = ? AND clinic_id = ?
        LIMIT 1
        `,
        [patientId, clinicId]
      );

      if (!existingPatient.length) {
        return res.status(404).json({
          message: "Paciente no encontrado",
        });
      }

      await db.query(
        `
        UPDATE patients
        SET active = ?
        WHERE id = ? AND clinic_id = ?
        `,
        [active ? 1 : 0, patientId, clinicId]
      );

      res.json({
        message: active
          ? "Paciente activado correctamente"
          : "Paciente desactivado correctamente",
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error actualizando estado del paciente",
      });
    }
  }
);

//historias clinicas //

app.get(
  "/medical-records",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const role = req.user.role;
      const userId = req.user.userId;

      const {
        patient_id,
        doctor_id,
        appointment_id,
        date_from,
        date_to,
      } = req.query;

      let sql = `
        SELECT
          mre.id,
          mre.medical_chart_id,
          mre.patient_id,
          mre.doctor_id,
          mre.appointment_id,
          mre.entry_datetime,
          mre.entry_type,
          mre.chief_complaint,
          mre.diagnosis,
          mre.treatment_plan AS treatment,
          mre.treatment_plan,
          mre.observations,
          mre.created_at,
          mre.updated_at,
          u.name AS doctor_name,
          p.first_name,
          p.last_name,
          CONCAT(p.first_name, ' ', p.last_name) AS patient_name,
          a.start_datetime AS appointment_start,
          a.end_datetime AS appointment_end,
          ss.name AS appointment_status
        FROM medical_record_entries mre
        INNER JOIN users u ON u.id = mre.doctor_id
        INNER JOIN patients p ON p.id = mre.patient_id
        LEFT JOIN appointments a ON a.id = mre.appointment_id
        LEFT JOIN shift_status ss ON ss.id = a.status_id
        WHERE mre.clinic_id = ?
          AND mre.deleted_at IS NULL
      `;

      const params = [clinicId];

      if (role === "doctor") {
        sql += ` AND mre.doctor_id = ?`;
        params.push(userId);
      } else if (doctor_id) {
        sql += ` AND mre.doctor_id = ?`;
        params.push(Number(doctor_id));
      }

      if (patient_id) {
        sql += ` AND mre.patient_id = ?`;
        params.push(Number(patient_id));
      }

      if (appointment_id) {
        sql += ` AND mre.appointment_id = ?`;
        params.push(Number(appointment_id));
      }

      if (date_from) {
        sql += ` AND DATE(COALESCE(mre.entry_datetime, mre.created_at)) >= ?`;
        params.push(date_from);
      }

      if (date_to) {
        sql += ` AND DATE(COALESCE(mre.entry_datetime, mre.created_at)) <= ?`;
        params.push(date_to);
      }

      sql += ` ORDER BY COALESCE(mre.entry_datetime, mre.created_at) DESC`;

      const [rows] = await db.query(sql, params);

      res.json(rows);
    } catch (error) {
      console.error("Error GET /medical-records =>", error);
      res.status(500).json({
        message: "Error obteniendo historias clínicas",
        error: error.message,
      });
    }
  }
);

app.get(
  "/medical-records/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const recordId = req.params.id;

      const [rows] = await db.query(
        `
        SELECT
          mre.id,
          mre.medical_chart_id,
          mre.patient_id,
          mre.doctor_id,
          mre.appointment_id,
          mre.entry_datetime,
          mre.entry_type,
          mre.specialty_snapshot,
          mre.chief_complaint,
          mre.anamnesis,
          mre.current_illness,
          mre.physical_exam,
          mre.diagnosis,
          mre.prognosis,
          mre.treatment_plan AS treatment,
          mre.treatment_plan,
          mre.prescriptions,
          mre.studies_requested,
          mre.study_results,
          mre.procedures_performed,
          mre.interconsultations,
          mre.evolution,
          mre.observations,
          mre.admission_notes,
          mre.discharge_notes,
          mre.informed_consent_required,
          mre.informed_consent_signed,
          mre.informed_consent_notes,
          mre.signed_at,
          mre.signature_type,
          mre.integrity_hash,
          mre.created_at,
          mre.updated_at,
          u.name AS doctor_name,
          p.first_name,
          p.last_name,
          a.start_datetime AS appointment_start,
          a.end_datetime AS appointment_end,
          ss.name AS appointment_status
        FROM medical_record_entries mre
        INNER JOIN users u ON u.id = mre.doctor_id
        INNER JOIN patients p ON p.id = mre.patient_id
        LEFT JOIN appointments a ON a.id = mre.appointment_id
        LEFT JOIN shift_status ss ON ss.id = a.status_id
        WHERE mre.id = ?
          AND mre.clinic_id = ?
          AND mre.deleted_at IS NULL
        LIMIT 1
        `,
        [recordId, clinicId]
      );

      if (!rows.length) {
        return res.status(404).json({
          message: "Registro clínico no encontrado",
        });
      }

      res.json(rows[0]);
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error obteniendo el registro clínico",
        error: error.message,
      });
    }
  }
);

app.post(
  "/patients/:id/medical-records",
  authMiddleware,
  roleMiddleware(["doctor", "admin"]),
  async (req, res) => {
    const {
      appointment_id,
      doctor_id,
      entry_datetime,
      entry_type,
      specialty_snapshot,
      chief_complaint,
      anamnesis,
      current_illness,
      physical_exam,
      diagnosis,
      prognosis,
      treatment,
      treatment_plan,
      prescriptions,
      studies_requested,
      study_results,
      procedures_performed,
      interconsultations,
      evolution,
      observations,
      admission_notes,
      discharge_notes,
      informed_consent_required,
      informed_consent_signed,
      informed_consent_notes,
    } = req.body;

    let connection;

    try {
      const clinicId = req.user.clinicId;
      const actorUserId = req.user.userId;
      const actorRole = req.user.role;
      const patientId = Number(req.params.id);

      connection = await db.getConnection();
      await connection.beginTransaction();

      const [patientRows] = await connection.query(
        `
        SELECT id
        FROM patients
        WHERE id = ? AND clinic_id = ?
        LIMIT 1
        `,
        [patientId, clinicId]
      );

      if (!patientRows.length) {
        await connection.rollback();
        return res.status(404).json({
          message: "Paciente no encontrado",
        });
      }

      let recordDoctorId = null;

      if (appointment_id) {
        const [appointmentRows] = await connection.query(
          `
          SELECT id, patient_id, doctor_id
          FROM appointments
          WHERE id = ? AND clinic_id = ?
          LIMIT 1
          `,
          [appointment_id, clinicId]
        );

        if (!appointmentRows.length) {
          await connection.rollback();
          return res.status(404).json({
            message: "Turno no encontrado",
          });
        }

        const appointment = appointmentRows[0];

        if (Number(appointment.patient_id) !== Number(patientId)) {
          await connection.rollback();
          return res.status(400).json({
            message: "El turno no pertenece al paciente seleccionado",
          });
        }

        if (
          actorRole === "doctor" &&
          Number(appointment.doctor_id) !== Number(actorUserId)
        ) {
          await connection.rollback();
          return res.status(403).json({
            message: "No podés crear una historia clínica sobre un turno asignado a otro doctor",
          });
        }

        recordDoctorId = appointment.doctor_id;
      } else {
        if (actorRole === "doctor") {
          recordDoctorId = actorUserId;
        } else {
          if (!doctor_id) {
            await connection.rollback();
            return res.status(400).json({
              message: "doctor_id es obligatorio para el administrador",
            });
          }

          recordDoctorId = Number(doctor_id);
        }
      }

      const [doctorRows] = await connection.query(
        `
        SELECT u.id
        FROM users u
        INNER JOIN roles r ON r.id = u.role_id
        WHERE u.id = ?
          AND u.clinic_id = ?
          AND u.active = 1
          AND r.name = 'doctor'
        LIMIT 1
        `,
        [recordDoctorId, clinicId]
      );

      if (!doctorRows.length) {
        await connection.rollback();
        return res.status(404).json({
          message: "Doctor no encontrado o inactivo",
        });
      }

      const medicalChartId = await getOrCreateMedicalChart(
        connection,
        clinicId,
        patientId,
        actorUserId
      );

      const [result] = await connection.query(
        `
        INSERT INTO medical_record_entries (
          clinic_id,
          medical_chart_id,
          patient_id,
          doctor_id,
          appointment_id,
          entry_datetime,
          entry_type,
          specialty_snapshot,
          chief_complaint,
          anamnesis,
          current_illness,
          physical_exam,
          diagnosis,
          prognosis,
          treatment_plan,
          prescriptions,
          studies_requested,
          study_results,
          procedures_performed,
          interconsultations,
          evolution,
          observations,
          admission_notes,
          discharge_notes,
          informed_consent_required,
          informed_consent_signed,
          informed_consent_notes,
          created_by,
          updated_by,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
        `,
        [
          clinicId,
          medicalChartId,
          patientId,
          recordDoctorId,
          appointment_id || null,
          entry_datetime || new Date(),
          entry_type || "consultation",
          specialty_snapshot || null,
          chief_complaint || null,
          anamnesis || null,
          current_illness || null,
          physical_exam || null,
          diagnosis || null,
          prognosis || null,
          treatment_plan || treatment || null,
          prescriptions || null,
          studies_requested || null,
          study_results || null,
          procedures_performed || null,
          interconsultations || null,
          evolution || null,
          observations || null,
          admission_notes || null,
          discharge_notes || null,
          informed_consent_required ? 1 : 0,
          informed_consent_signed ? 1 : 0,
          informed_consent_notes || null,
          actorUserId,
          actorUserId,
        ]
      );

      if (appointment_id) {
        const completedStatusId = await getShiftStatusIdByName("completed");

        await connection.query(
          `
          UPDATE appointments
          SET
            status_id = ?,
            updated_by = ?
          WHERE id = ? AND clinic_id = ?
          `,
          [completedStatusId, actorUserId, appointment_id, clinicId]
        );
      }

      await connection.commit();

      res.status(201).json({
        message: "Historia clínica creada correctamente",
        id: result.insertId,
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error(error);
      res.status(500).json({
        message: "Error creando historia clínica",
        error: error.message,
      });
    } finally {
      if (connection) connection.release();
    }
  }
);

app.put(
  "/medical-records/:id",
  authMiddleware,
  roleMiddleware(["doctor", "admin"]),
  async (req, res) => {
    const {
      entry_datetime,
      entry_type,
      specialty_snapshot,
      chief_complaint,
      anamnesis,
      current_illness,
      physical_exam,
      diagnosis,
      prognosis,
      treatment,
      treatment_plan,
      prescriptions,
      studies_requested,
      study_results,
      procedures_performed,
      interconsultations,
      evolution,
      observations,
      admission_notes,
      discharge_notes,
      informed_consent_required,
      informed_consent_signed,
      informed_consent_notes,
    } = req.body;

    try {
      const clinicId = req.user.clinicId;
      const actorUserId = req.user.userId;
      const actorRole = req.user.role;
      const recordId = req.params.id;

      const [existingRows] = await db.query(
        `
        SELECT id, doctor_id
        FROM medical_record_entries
        WHERE id = ?
          AND clinic_id = ?
          AND deleted_at IS NULL
        LIMIT 1
        `,
        [recordId, clinicId]
      );

      if (!existingRows.length) {
        return res.status(404).json({
          message: "Registro clínico no encontrado",
        });
      }

      const record = existingRows[0];

      if (
        actorRole === "doctor" &&
        Number(record.doctor_id) !== Number(actorUserId)
      ) {
        return res.status(403).json({
          message: "No tenés permisos para editar esta historia clínica",
        });
      }

      await db.query(
        `
        UPDATE medical_record_entries
        SET
          entry_datetime = ?,
          entry_type = ?,
          specialty_snapshot = ?,
          chief_complaint = ?,
          anamnesis = ?,
          current_illness = ?,
          physical_exam = ?,
          diagnosis = ?,
          prognosis = ?,
          treatment_plan = ?,
          prescriptions = ?,
          studies_requested = ?,
          study_results = ?,
          procedures_performed = ?,
          interconsultations = ?,
          evolution = ?,
          observations = ?,
          admission_notes = ?,
          discharge_notes = ?,
          informed_consent_required = ?,
          informed_consent_signed = ?,
          informed_consent_notes = ?,
          updated_by = ?,
          updated_at = NOW()
        WHERE id = ? AND clinic_id = ?
        `,
        [
          entry_datetime || new Date(),
          entry_type || "consultation",
          specialty_snapshot || null,
          chief_complaint || null,
          anamnesis || null,
          current_illness || null,
          physical_exam || null,
          diagnosis || null,
          prognosis || null,
          treatment_plan || treatment || null,
          prescriptions || null,
          studies_requested || null,
          study_results || null,
          procedures_performed || null,
          interconsultations || null,
          evolution || null,
          observations || null,
          admission_notes || null,
          discharge_notes || null,
          informed_consent_required ? 1 : 0,
          informed_consent_signed ? 1 : 0,
          informed_consent_notes || null,
          actorUserId,
          recordId,
          clinicId,
        ]
      );

      res.json({
        message: "Historia clínica actualizada correctamente",
      });
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error actualizando historia clínica",
        error: error.message,
      });
    }
  }
);

app.get(
  "/appointments/:id/medical-record",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const appointmentId = req.params.id;

      const [rows] = await db.query(
        `
        SELECT
          mre.id,
          mre.patient_id,
          mre.doctor_id,
          mre.appointment_id,
          mre.chief_complaint,
          mre.diagnosis,
          mre.treatment_plan AS treatment,
          mre.observations,
          mre.created_at,
          mre.updated_at
        FROM medical_record_entries mre
        WHERE mre.appointment_id = ?
          AND mre.clinic_id = ?
          AND mre.deleted_at IS NULL
        LIMIT 1
        `,
        [appointmentId, clinicId]
      );

      if (!rows.length) {
        return res.status(404).json({
          message: "El turno no tiene historia clínica asociada",
        });
      }

      res.json(rows[0]);
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error obteniendo historia clínica del turno",
        error: error.message,
      });
    }
  }
);

app.get(
  "/patients/:id/medical-records",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const patientId = req.params.id;

      const [patientRows] = await db.query(
        `
        SELECT id
        FROM patients
        WHERE id = ? AND clinic_id = ?
        LIMIT 1
        `,
        [patientId, clinicId]
      );

      if (!patientRows.length) {
        return res.status(404).json({
          message: "Paciente no encontrado",
        });
      }

      const [records] = await db.query(
        `
        SELECT
          mre.id,
          mre.medical_chart_id,
          mre.patient_id,
          mre.doctor_id,
          mre.appointment_id,
          mre.entry_datetime,
          mre.entry_type,
          mre.chief_complaint,
          mre.anamnesis,
          mre.current_illness,
          mre.physical_exam,
          mre.diagnosis,
          mre.prognosis,
          mre.treatment_plan AS treatment,
          mre.treatment_plan,
          mre.prescriptions,
          mre.studies_requested,
          mre.study_results,
          mre.procedures_performed,
          mre.interconsultations,
          mre.evolution,
          mre.observations,
          mre.informed_consent_required,
          mre.informed_consent_signed,
          mre.created_at,
          mre.updated_at,
          u.name AS doctor_name,
          a.start_datetime AS appointment_start,
          a.end_datetime AS appointment_end
        FROM medical_record_entries mre
        INNER JOIN users u ON u.id = mre.doctor_id
        LEFT JOIN appointments a ON a.id = mre.appointment_id
        WHERE mre.patient_id = ?
          AND mre.clinic_id = ?
          AND mre.deleted_at IS NULL
        ORDER BY COALESCE(mre.entry_datetime, mre.created_at) DESC
        `,
        [patientId, clinicId]
      );

      res.json(records);
    } catch (error) {
      console.error("ERROR GET /patients/:id/medical-records =>", error);
      res.status(500).json({
        message: "Error obteniendo historias clínicas",
        error: error.message,
      });
    }
  }
);

//agenda //
app.get(
  "/doctors",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;

      const [rows] = await db.query(
        `
        SELECT 
          u.id,
          u.name,
          u.email,
          u.phone,
          u.observation_title,
          u.observation_text,
          u.active
        FROM users u
        INNER JOIN roles r ON r.id = u.role_id
        WHERE u.clinic_id = ?
          AND r.name = 'doctor'
          AND u.active = 1
        ORDER BY u.name ASC
        `,
        [clinicId]
      );

      res.json(rows);
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error obteniendo doctores",
      });
    }
  }
);

app.get(
  "/appointments",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const role = req.user.role;
      const userId = req.user.userId;

      const {
        date,
        date_from,
        date_to,
        doctor_id,
        status,
        consultory_id,
        patient_id,
      } = req.query;

      let sql = `
        SELECT
          a.id,
          a.patient_id,
          a.doctor_id,
          a.consultory_id,
          a.start_datetime,
          a.end_datetime,
          a.status_id,
          ss.name AS status,
          a.is_overbook,
          a.reason,
          a.notes,
          a.created_by,
          a.created_at,
          p.first_name,
          p.last_name,
          p.phone AS patient_phone,
          sw.name AS social_work_name,
          CONCAT(p.first_name, ' ', p.last_name) AS patient_name,
          u.name AS doctor_name,
          creator.name AS created_by_name,
          c.name AS consultory_name
        FROM appointments a
        INNER JOIN patients p ON p.id = a.patient_id
        LEFT JOIN social_works sw ON sw.id = p.social_work_id
        INNER JOIN users u ON u.id = a.doctor_id
        LEFT JOIN users creator ON creator.id = a.created_by
        INNER JOIN shift_status ss ON ss.id = a.status_id
        LEFT JOIN consultories c ON c.id = a.consultory_id
        WHERE a.clinic_id = ?
      `;

      const params = [clinicId];

      // Si es doctor, solo puede ver sus propios turnos
      if (role === "doctor") {
        sql += ` AND a.doctor_id = ?`;
        params.push(userId);
      } else if (doctor_id) {
        sql += ` AND a.doctor_id = ?`;
        params.push(Number(doctor_id));
      }

      if (patient_id) {
        sql += ` AND a.patient_id = ?`;
        params.push(Number(patient_id));
      }

      if (consultory_id) {
        sql += ` AND a.consultory_id = ?`;
        params.push(Number(consultory_id));
      }

      if (status) {
        sql += ` AND ss.name = ?`;
        params.push(status);
      }

      // Filtro por fecha exacta
      if (date) {
        sql += ` AND DATE(a.start_datetime) = ?`;
        params.push(date);
      } else {
        // Rango de fechas
        if (date_from) {
          sql += ` AND a.start_datetime >= ?`;
          params.push(`${date_from} 00:00:00`);
        }

        if (date_to) {
          sql += ` AND a.start_datetime <= ?`;
          params.push(`${date_to} 23:59:59`);
        }
      }

      sql += ` ORDER BY a.start_datetime ASC`;

      const [rows] = await db.query(sql, params);

      res.json(rows);
    } catch (error) {
      console.error("ERROR GET /appointments =>", error);
      res.status(500).json({
        message: "Error obteniendo turnos",
        error: error.message,
      });
    }
  }
);

app.get(
  "/system/appointment-diagnostics",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    const { doctor_id, start_datetime, end_datetime } = req.query;
    const doctorId = Number(doctor_id);

    if (
      !Number.isInteger(doctorId) ||
      doctorId <= 0 ||
      !start_datetime ||
      !end_datetime ||
      Number.isNaN(Date.parse(start_datetime)) ||
      Number.isNaN(Date.parse(end_datetime)) ||
      new Date(start_datetime) >= new Date(end_datetime)
    ) {
      return res.status(400).json({
        message: "doctor_id, start_datetime y end_datetime son obligatorios y deben ser válidos",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const conflicts = await getBlockingAppointments(db, {
        clinicId,
        doctorId,
        startDatetime: start_datetime,
        endDatetime: end_datetime,
      });

      return res.json({
        available: conflicts.length === 0,
        requestedSlot: {
          doctor_id: doctorId,
          start_datetime,
          end_datetime,
        },
        conflicts,
        recommendation: conflicts.length
          ? "Revisá el turno bloqueante y cancelalo o reprogramalo sólo si corresponde."
          : "El horario no tiene turnos bloqueantes en este momento.",
      });
    } catch (error) {
      console.error("ERROR GET /system/appointment-diagnostics =>", error);
      return res.status(500).json({
        message: "No se pudo diagnosticar la disponibilidad del turno",
      });
    }
  }
);

app.post(
  "/appointments",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  async (req, res) => {
    const {
      patient_id,
      doctor_id,
      consultory_id,
      start_datetime,
      end_datetime,
      reason,
      notes,
      is_overbook,
    } = req.body;

    if (!patient_id || !doctor_id || !start_datetime || !end_datetime) {
      return res.status(400).json({
        message: "Faltan campos obligatorios",
      });
    }

    if (!isValidAppointmentRange(start_datetime, end_datetime)) {
      return res.status(400).json({
        message: "El inicio y el fin del turno deben ser válidos y pertenecer al mismo día",
        code: "INVALID_APPOINTMENT_RANGE",
      });
    }

    let connection;

    try {
      connection = await db.getConnection();
      await connection.beginTransaction();

      const clinicId = req.user.clinicId;
      const userId = req.user.userId;

      // Serializa el cierre de agenda con la creación de turnos de la clínica.
      await connection.query("SELECT id FROM clinics WHERE id = ? FOR UPDATE", [clinicId]);

      const appointmentDate = String(start_datetime).slice(0, 10);
      if (await hasBlockedSlot(connection, clinicId, doctor_id, start_datetime, end_datetime)) {
        await connection.rollback();
        return res.status(409).json({ message: "El doctor no atiende en este turno", code: "DOCTOR_BLOCKED_SLOT" });
      }
      if (await isNonWorkingDay(connection, clinicId, appointmentDate, doctor_id)) {
        await connection.rollback();
        return res.status(409).json({
          message: "No se pueden crear turnos en un día marcado sin atención",
          code: "NON_WORKING_DAY",
          date: appointmentDate,
        });
      }

      const [statusRows] = await connection.query(
        "SELECT id FROM shift_status WHERE name = ? LIMIT 1",
        ["scheduled"]
      );

      if (!statusRows.length) {
        await connection.rollback();
        return res.status(500).json({
          message: "No existe el estado inicial 'scheduled' en shift_status",
        });
      }

      const statusId = statusRows[0].id;
      const [blockingStatusRows] = await connection.query(
        `SELECT id, name FROM shift_status WHERE name IN (${getSqlPlaceholders(
          APPOINTMENT_BLOCKING_STATUSES
        )})`,
        APPOINTMENT_BLOCKING_STATUSES
      );
      const blockingStatusIds = blockingStatusRows.map((row) => row.id);

      if (blockingStatusIds.length !== APPOINTMENT_BLOCKING_STATUSES.length) {
        await connection.rollback();
        return res.status(500).json({
          message: "No existen todos los estados de agenda requeridos",
        });
      }

      const [patientRows] = await connection.query(
        `
        SELECT id
        FROM patients
        WHERE id = ? AND clinic_id = ? AND active = 1
        LIMIT 1
        `,
        [patient_id, clinicId]
      );

      if (!patientRows.length) {
        await connection.rollback();
        return res.status(404).json({
          message: "Paciente no encontrado",
        });
      }

      const [doctorRows] = await connection.query(
        `
        SELECT u.id
        FROM users u
        INNER JOIN roles r ON r.id = u.role_id
        WHERE u.id = ? AND u.clinic_id = ? AND u.active = 1 AND r.name = 'doctor'
        LIMIT 1
        FOR UPDATE
        `,
        [doctor_id, clinicId]
      );

      if (!doctorRows.length) {
        await connection.rollback();
        return res.status(404).json({
          message: "Doctor no encontrado",
        });
      }

      if (!is_overbook) {
        const overlaps = await getBlockingAppointments(connection, {
          clinicId,
          doctorId: doctor_id,
          startDatetime: start_datetime,
          endDatetime: end_datetime,
          lock: true,
        });

        if (overlaps.length) {
          const recoveredAppointment = overlaps.find(
            (appointment) =>
              Number(appointment.patient_id) === Number(patient_id) &&
              new Date(appointment.start_datetime).getTime() ===
                new Date(start_datetime).getTime() &&
              new Date(appointment.end_datetime).getTime() ===
                new Date(end_datetime).getTime()
          );

          await connection.rollback();

          if (recoveredAppointment) {
            return res.status(200).json({
              message: "El turno ya había sido creado correctamente",
              id: recoveredAppointment.id,
              recovered: true,
            });
          }

          return res.status(409).json({
            message: "El horario dejó de estar disponible porque existe otro turno",
            code: "APPOINTMENT_SLOT_CONFLICT",
            conflict: overlaps[0],
          });
        }
      }

      const [result] = await connection.query(
        `
        INSERT INTO appointments (
          clinic_id,
          patient_id,
          doctor_id,
          consultory_id,
          start_datetime,
          end_datetime,
          status_id,
          is_overbook,
          reason,
          notes,
          created_by
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        [
          clinicId,
          patient_id,
          doctor_id,
          consultory_id || null,
          start_datetime,
          end_datetime,
          statusId,
          is_overbook ? 1 : 0,
          reason || null,
          notes || null,
          userId,
        ]
      );

      const newAppointment = await getAppointmentSnapshot(
        connection,
        result.insertId,
        clinicId
      );

      await writeAuditLog(connection, {
        clinicId,
        userId,
        module: "appointments",
        action: "create",
        recordId: result.insertId,
        newData: newAppointment,
        req,
      });

      await connection.commit();

      res.status(201).json({
        message: "Turno creado correctamente",
        id: result.insertId,
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error("ERROR POST /appointments =>", error);
      res.status(500).json({
        message: "Error creando turno",
        error: error.message,
      });
    } finally {
      if (connection) connection.release();
    }

  }
);

app.put(
  "/appointments/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  async (req, res) => {
    const {
      patient_id,
      doctor_id,
      consultory_id,
      start_datetime,
      end_datetime,
      reason,
      notes,
      is_overbook,
    } = req.body;

    if (!patient_id || !doctor_id || !start_datetime || !end_datetime) {
      return res.status(400).json({
        message: "Faltan campos obligatorios",
      });
    }

    if (!isValidAppointmentRange(start_datetime, end_datetime)) {
      return res.status(400).json({
        message: "El inicio y el fin del turno deben ser válidos y pertenecer al mismo día",
        code: "INVALID_APPOINTMENT_RANGE",
      });
    }

    let connection;

    try {
      connection = await db.getConnection();
      await connection.beginTransaction();

      const clinicId = req.user.clinicId;
      const userId = req.user.userId;
      const appointmentId = req.params.id;
      await connection.query("SELECT id FROM clinics WHERE id = ? FOR UPDATE", [clinicId]);
      if (await hasBlockedSlot(connection, clinicId, doctor_id, start_datetime, end_datetime)) {
        await connection.rollback();
        return res.status(409).json({ message: "El doctor no atiende en este turno", code: "DOCTOR_BLOCKED_SLOT" });
      }
      const [blockingStatusRows] = await connection.query(
        `SELECT id, name FROM shift_status WHERE name IN (${getSqlPlaceholders(
          APPOINTMENT_BLOCKING_STATUSES
        )})`,
        APPOINTMENT_BLOCKING_STATUSES
      );
      const blockingStatusIds = blockingStatusRows.map((row) => row.id);

      if (blockingStatusIds.length !== APPOINTMENT_BLOCKING_STATUSES.length) {
        await connection.rollback();
        return res.status(500).json({
          message: "No existen todos los estados de agenda requeridos",
        });
      }

      const oldAppointment = await getAppointmentSnapshot(
        connection,
        appointmentId,
        clinicId
      );

      if (!oldAppointment) {
        await connection.rollback();
        return res.status(404).json({
          message: "Turno no encontrado",
        });
      }

      const appointmentDate = String(start_datetime).slice(0, 10);
      const changesDoctorOrDate =
        String(oldAppointment.doctor_id) !== String(doctor_id) ||
        oldAppointment.appointment_date !== appointmentDate;

      if (
        changesDoctorOrDate &&
        (await isNonWorkingDay(connection, clinicId, appointmentDate, doctor_id))
      ) {
        await connection.rollback();
        return res.status(409).json({
          message: "No se puede reprogramar el turno en un día sin atención para el profesional",
          code: "NON_WORKING_DAY",
          date: appointmentDate,
          doctor_id,
        });
      }

      const [existingRows] = await connection.query(
        `
        SELECT id
        FROM appointments
        WHERE id = ? AND clinic_id = ?
        LIMIT 1
        `,
        [appointmentId, clinicId]
      );

      if (!existingRows.length) {
        await connection.rollback();
        return res.status(404).json({
          message: "Turno no encontrado",
        });
      }

      if (!is_overbook) {
        const [overlaps] = await connection.query(
          `
          SELECT id
          FROM appointments
          WHERE clinic_id = ?
            AND doctor_id = ?
            AND status_id IN (${getSqlPlaceholders(blockingStatusIds)})
            AND id <> ?
            AND (
              start_datetime < ?
              AND end_datetime > ?
            )
          LIMIT 1
          `,
          [
            clinicId,
            doctor_id,
            ...blockingStatusIds,
            appointmentId,
            end_datetime,
            start_datetime,
          ]
        );

        if (overlaps.length) {
          await connection.rollback();
          return res.status(400).json({
            message: "Ya existe un turno en ese horario para el doctor",
          });
        }
      }

      await connection.query(
        `
        UPDATE appointments
        SET
          patient_id = ?,
          doctor_id = ?,
          consultory_id = ?,
          start_datetime = ?,
          end_datetime = ?,
          is_overbook = ?,
          reason = ?,
          notes = ?,
          updated_by = ?
        WHERE id = ? AND clinic_id = ?
        `,
        [
          patient_id,
          doctor_id,
          consultory_id || null,
          start_datetime,
          end_datetime,
          is_overbook ? 1 : 0,
          reason || null,
          notes || null,
          userId,
          appointmentId,
          clinicId,
        ]
      );

      const newAppointment = await getAppointmentSnapshot(
        connection,
        appointmentId,
        clinicId
      );

      await writeAuditLog(connection, {
        clinicId,
        userId,
        module: "appointments",
        action: "update",
        recordId: appointmentId,
        oldData: oldAppointment,
        newData: newAppointment,
        req,
      });

      await connection.commit();

      res.json({
        message: "Turno actualizado correctamente",
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error(error);
      res.status(500).json({
        message: "Error actualizando turno",
      });
    } finally {
      if (connection) connection.release();
    }
  }
);

app.delete(
  "/appointments/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  async (req, res) => {
    let connection;

    try {
      connection = await db.getConnection();
      await connection.beginTransaction();

      const clinicId = req.user.clinicId;
      const userId = req.user.userId;
      const appointmentId = req.params.id;

      const oldAppointment = await getAppointmentSnapshot(
        connection,
        appointmentId,
        clinicId
      );

      if (!oldAppointment) {
        await connection.rollback();
        return res.status(404).json({
          message: "Turno no encontrado",
        });
      }

      await writeAuditLog(connection, {
        clinicId,
        userId,
        module: "appointments",
        action: "delete",
        recordId: appointmentId,
        oldData: oldAppointment,
        req,
      });

      await connection.query(
        `
        DELETE FROM appointments
        WHERE id = ? AND clinic_id = ?
        `,
        [appointmentId, clinicId]
      );

      await connection.commit();

      res.json({
        message: "Turno eliminado correctamente",
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error("ERROR DELETE /appointments/:id =>", error);

      if (error.code === "ER_ROW_IS_REFERENCED_2") {
        return res.status(409).json({
          message:
            "No se puede eliminar el turno porque tiene registros asociados",
        });
      }

      res.status(500).json({
        message: "Error eliminando turno",
        error: error.message,
      });
    } finally {
      if (connection) connection.release();
    }
  }
);

app.patch(
  "/appointments/:id/status",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    const { status } = req.body;

    if (!status || !APPOINTMENT_ALLOWED_STATUSES.includes(status)) {
      return res.status(400).json({
        message: "Estado inválido",
      });
    }

    let connection;
    let committed = false;
    try {
      connection = await db.getConnection();
      await connection.beginTransaction();
      const clinicId = req.user.clinicId;
      const userId = req.user.userId;
      const role = req.user.role;
      const appointmentId = req.params.id;
      await connection.query("SELECT id FROM clinics WHERE id = ? FOR UPDATE", [clinicId]);

      const [statusRows] = await connection.query(
        "SELECT id FROM shift_status WHERE name = ? LIMIT 1",
        [status]
      );

      if (!statusRows.length) {
        return res.status(404).json({
          message: `No existe el estado '${status}' en shift_status`,
        });
      }

      const statusId = statusRows[0].id;

      const [appointmentRows] = await connection.query(
        `
        SELECT id, doctor_id, start_datetime, end_datetime
        FROM appointments
        WHERE id = ? AND clinic_id = ?
        LIMIT 1
        `,
        [appointmentId, clinicId]
      );

      if (!appointmentRows.length) {
        return res.status(404).json({
          message: "Turno no encontrado",
        });
      }

      const appointment = appointmentRows[0];

      if (role === "doctor" && appointment.doctor_id !== userId) {
        return res.status(403).json({
          message: "No tenés permisos para modificar este turno",
        });
      }

      if (!["cancelled", "no_show"].includes(status) &&
          await hasBlockedSlot(connection, clinicId, appointment.doctor_id, appointment.start_datetime, appointment.end_datetime)) {
        return res.status(409).json({ message: "El doctor no atiende en este turno", code: "DOCTOR_BLOCKED_SLOT" });
      }

      const oldAppointment = await getAppointmentSnapshot(connection, appointmentId, clinicId);

      await connection.query(
        `
        UPDATE appointments
        SET
          status_id = ?,
          updated_by = ?,
          cancelled_by = ?,
          cancelled_at = ?
        WHERE id = ? AND clinic_id = ?
        `,
        [
          statusId,
          userId,
          status === "cancelled" ? userId : null,
          status === "cancelled" ? new Date() : null,
          appointmentId,
          clinicId,
        ]
      );

      const newAppointment = await getAppointmentSnapshot(connection, appointmentId, clinicId);

      await writeAuditLog(connection, {
        clinicId,
        userId,
        module: "appointments",
        action: "update",
        recordId: appointmentId,
        oldData: oldAppointment,
        newData: newAppointment,
        req,
      });

      await connection.commit();
      committed = true;
      res.json({
        message: "Estado del turno actualizado correctamente",
      });
    } catch (error) {
      console.error("ERROR PATCH /appointments/:id/status =>", error);
      res.status(500).json({
        message: "Error actualizando estado del turno",
        error: error.message,
      });
    } finally {
      if (connection) {
        try { if (!committed) await connection.rollback(); }
        finally { connection.release(); }
      }
    }
  }
);


//estados de turnos //
app.get(
  "/shift-status",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const [rows] = await db.query(
        "SELECT id, name FROM shift_status ORDER BY id ASC"
      );
      res.json(rows);
    } catch (error) {
      console.error(error);
      res.status(500).json({
        message: "Error obteniendo estados de turno",
      });
    }
  }
);


app.get(
  "/roles",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  userManagementAccess,
  async (req, res) => {
    try {
      const [roles] = await db.query(
        "SELECT id, name FROM roles WHERE ? = 'admin' OR name IN ('doctor', 'secretary') ORDER BY name ASC", [req.user.role]
      );
      res.json(roles);
    } catch (error) {
      res.status(500).json({
        message: "Error obteniendo roles",
      });
    }
  }
);


// social works //

app.get(
  "/social-works",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;

      const [rows] = await db.query(
        `
        SELECT
          id,
          clinic_id,
          name,
          active,
          created_at,
          updated_at
        FROM social_works
        WHERE clinic_id = ?
        ORDER BY name ASC
        `,
        [clinicId]
      );

      res.json(rows);
    } catch (error) {
      console.error("Error GET /social-works =>", error);
      res.status(500).json({
        message: "Error obteniendo obras sociales",
        error: error.message,
      });
    }
  }
);

app.get(
  "/social-works/active",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;

      const [rows] = await db.query(
        `
        SELECT
          id,
          name
        FROM social_works
        WHERE clinic_id = ?
          AND active = 1
        ORDER BY name ASC
        `,
        [clinicId]
      );

      res.json(rows);
    } catch (error) {
      console.error("Error GET /social-works/active =>", error);
      res.status(500).json({
        message: "Error obteniendo obras sociales activas",
        error: error.message,
      });
    }
  }
);

app.get(
  "/social-works/:id",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const socialWorkId = req.params.id;

      const [rows] = await db.query(
        `
        SELECT
          id,
          clinic_id,
          name,
          active,
          created_at,
          updated_at
        FROM social_works
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [socialWorkId, clinicId]
      );

      if (!rows.length) {
        return res.status(404).json({
          message: "Obra social no encontrada",
        });
      }

      res.json(rows[0]);
    } catch (error) {
      console.error("Error GET /social-works/:id =>", error);
      res.status(500).json({
        message: "Error obteniendo obra social",
        error: error.message,
      });
    }
  }
);

app.post(
  "/social-works",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    const { name } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({
        message: "El nombre es obligatorio",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const cleanName = name.trim();

      const [existing] = await db.query(
        `
        SELECT id
        FROM social_works
        WHERE clinic_id = ?
          AND LOWER(name) = LOWER(?)
        LIMIT 1
        `,
        [clinicId, cleanName]
      );

      if (existing.length) {
        return res.status(400).json({
          message: "Ya existe una obra social con ese nombre",
        });
      }

      const [result] = await db.query(
        `
        INSERT INTO social_works (
          clinic_id,
          name,
          active
        )
        VALUES (?, ?, 1)
        `,
        [clinicId, cleanName]
      );

      res.status(201).json({
        message: "Obra social creada correctamente",
        id: result.insertId,
      });
    } catch (error) {
      console.error("Error POST /social-works =>", error);
      res.status(500).json({
        message: "Error creando obra social",
        error: error.message,
      });
    }
  }
);

app.put(
  "/social-works/:id",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    const { name, active } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({
        message: "El nombre es obligatorio",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const socialWorkId = req.params.id;
      const cleanName = name.trim();

      const [existing] = await db.query(
        `
        SELECT id
        FROM social_works
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [socialWorkId, clinicId]
      );

      if (!existing.length) {
        return res.status(404).json({
          message: "Obra social no encontrada",
        });
      }

      const [nameConflict] = await db.query(
        `
        SELECT id
        FROM social_works
        WHERE clinic_id = ?
          AND LOWER(name) = LOWER(?)
          AND id <> ?
        LIMIT 1
        `,
        [clinicId, cleanName, socialWorkId]
      );

      if (nameConflict.length) {
        return res.status(400).json({
          message: "Ya existe otra obra social con ese nombre",
        });
      }

      await db.query(
        `
        UPDATE social_works
        SET
          name = ?,
          active = ?
        WHERE id = ?
          AND clinic_id = ?
        `,
        [cleanName, active ? 1 : 0, socialWorkId, clinicId]
      );

      res.json({
        message: "Obra social actualizada correctamente",
      });
    } catch (error) {
      console.error("Error PUT /social-works/:id =>", error);
      res.status(500).json({
        message: "Error actualizando obra social",
        error: error.message,
      });
    }
  }
);

app.patch(
  "/social-works/:id/status",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    const { active } = req.body;

    if (typeof active !== "boolean") {
      return res.status(400).json({
        message: "El campo active debe ser booleano",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const socialWorkId = req.params.id;

      const [existing] = await db.query(
        `
        SELECT id
        FROM social_works
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [socialWorkId, clinicId]
      );

      if (!existing.length) {
        return res.status(404).json({
          message: "Obra social no encontrada",
        });
      }

      await db.query(
        `
        UPDATE social_works
        SET active = ?
        WHERE id = ?
          AND clinic_id = ?
        `,
        [active ? 1 : 0, socialWorkId, clinicId]
      );

      res.json({
        message: active
          ? "Obra social activada correctamente"
          : "Obra social desactivada correctamente",
      });
    } catch (error) {
      console.error("Error PATCH /social-works/:id/status =>", error);
      res.status(500).json({
        message: "Error actualizando estado de la obra social",
        error: error.message,
      });
    }
  }
);


// arts //

app.get(
  "/arts",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;

      const [rows] = await db.query(
        `
        SELECT
          id,
          clinic_id,
          name,
          active,
          created_at,
          updated_at
        FROM arts
        WHERE clinic_id = ?
        ORDER BY name ASC
        `,
        [clinicId]
      );

      res.json(rows);
    } catch (error) {
      console.error("Error GET /arts =>", error);
      res.status(500).json({
        message: "Error obteniendo ARTs",
        error: error.message,
      });
    }
  }
);

app.get(
  "/arts/active",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;

      const [rows] = await db.query(
        `
        SELECT
          id,
          name
        FROM arts
        WHERE clinic_id = ?
          AND active = 1
        ORDER BY name ASC
        `,
        [clinicId]
      );

      res.json(rows);
    } catch (error) {
      console.error("Error GET /arts/active =>", error);
      res.status(500).json({
        message: "Error obteniendo ARTs activas",
        error: error.message,
      });
    }
  }
);

app.get(
  "/arts/:id",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const artId = req.params.id;

      const [rows] = await db.query(
        `
        SELECT
          id,
          clinic_id,
          name,
          active,
          created_at,
          updated_at
        FROM arts
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [artId, clinicId]
      );

      if (!rows.length) {
        return res.status(404).json({
          message: "ART no encontrada",
        });
      }

      res.json(rows[0]);
    } catch (error) {
      console.error("Error GET /arts/:id =>", error);
      res.status(500).json({
        message: "Error obteniendo ART",
        error: error.message,
      });
    }
  }
);

app.post(
  "/arts",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    const { name } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({
        message: "El nombre es obligatorio",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const cleanName = name.trim();

      const [existing] = await db.query(
        `
        SELECT id
        FROM arts
        WHERE clinic_id = ?
          AND LOWER(name) = LOWER(?)
        LIMIT 1
        `,
        [clinicId, cleanName]
      );

      if (existing.length) {
        return res.status(400).json({
          message: "Ya existe una ART con ese nombre",
        });
      }

      const [result] = await db.query(
        `
        INSERT INTO arts (
          clinic_id,
          name,
          active
        )
        VALUES (?, ?, 1)
        `,
        [clinicId, cleanName]
      );

      res.status(201).json({
        message: "ART creada correctamente",
        id: result.insertId,
      });
    } catch (error) {
      console.error("Error POST /arts =>", error);
      res.status(500).json({
        message: "Error creando ART",
        error: error.message,
      });
    }
  }
);

app.put(
  "/arts/:id",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    const { name, active } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({
        message: "El nombre es obligatorio",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const artId = req.params.id;
      const cleanName = name.trim();

      const [existing] = await db.query(
        `
        SELECT id
        FROM arts
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [artId, clinicId]
      );

      if (!existing.length) {
        return res.status(404).json({
          message: "ART no encontrada",
        });
      }

      const [nameConflict] = await db.query(
        `
        SELECT id
        FROM arts
        WHERE clinic_id = ?
          AND LOWER(name) = LOWER(?)
          AND id <> ?
        LIMIT 1
        `,
        [clinicId, cleanName, artId]
      );

      if (nameConflict.length) {
        return res.status(400).json({
          message: "Ya existe otra ART con ese nombre",
        });
      }

      await db.query(
        `
        UPDATE arts
        SET
          name = ?,
          active = ?
        WHERE id = ?
          AND clinic_id = ?
        `,
        [cleanName, active ? 1 : 0, artId, clinicId]
      );

      res.json({
        message: "ART actualizada correctamente",
      });
    } catch (error) {
      console.error("Error PUT /arts/:id =>", error);
      res.status(500).json({
        message: "Error actualizando ART",
        error: error.message,
      });
    }
  }
);

app.patch(
  "/arts/:id/status",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    const { active } = req.body;

    if (typeof active !== "boolean") {
      return res.status(400).json({
        message: "El campo active debe ser booleano",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const artId = req.params.id;

      const [existing] = await db.query(
        `
        SELECT id
        FROM arts
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [artId, clinicId]
      );

      if (!existing.length) {
        return res.status(404).json({
          message: "ART no encontrada",
        });
      }

      await db.query(
        `
        UPDATE arts
        SET active = ?
        WHERE id = ?
          AND clinic_id = ?
        `,
        [active ? 1 : 0, artId, clinicId]
      );

      res.json({
        message: active
          ? "ART activada correctamente"
          : "ART desactivada correctamente",
      });
    } catch (error) {
      console.error("Error PATCH /arts/:id/status =>", error);
      res.status(500).json({
        message: "Error actualizando estado de la ART",
        error: error.message,
      });
    }
  }
);

// consultories //

app.get(
  "/consultories",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;

      const [rows] = await db.query(
        `
        SELECT
          id,
          clinic_id,
          name,
          floor,
          notes,
          active,
          created_at,
          updated_at
        FROM consultories
        WHERE clinic_id = ?
        ORDER BY name ASC
        `,
        [clinicId]
      );

      res.json(rows);
    } catch (error) {
      console.error("Error GET /consultories =>", error);
      res.status(500).json({
        message: "Error obteniendo consultorios",
        error: error.message,
      });
    }
  }
);

app.get(
  "/consultories/active",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;

      const [rows] = await db.query(
        `
        SELECT
          id,
          name,
          floor,
          notes
        FROM consultories
        WHERE clinic_id = ?
          AND active = 1
        ORDER BY name ASC
        `,
        [clinicId]
      );

      res.json(rows);
    } catch (error) {
      console.error("Error GET /consultories/active =>", error);
      res.status(500).json({
        message: "Error obteniendo consultorios activos",
        error: error.message,
      });
    }
  }
);

app.get(
  "/consultories/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const consultoryId = req.params.id;

      const [rows] = await db.query(
        `
        SELECT
          id,
          clinic_id,
          name,
          floor,
          notes,
          active,
          created_at,
          updated_at
        FROM consultories
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [consultoryId, clinicId]
      );

      if (!rows.length) {
        return res.status(404).json({
          message: "Consultorio no encontrado",
        });
      }

      res.json(rows[0]);
    } catch (error) {
      console.error("Error GET /consultories/:id =>", error);
      res.status(500).json({
        message: "Error obteniendo consultorio",
        error: error.message,
      });
    }
  }
);

app.post(
  "/consultories",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    const { name, floor, notes } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({
        message: "El nombre del consultorio es obligatorio",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const cleanName = name.trim();

      const [existing] = await db.query(
        `
        SELECT id
        FROM consultories
        WHERE clinic_id = ?
          AND LOWER(name) = LOWER(?)
        LIMIT 1
        `,
        [clinicId, cleanName]
      );

      if (existing.length) {
        return res.status(400).json({
          message: "Ya existe un consultorio con ese nombre",
        });
      }

      const [result] = await db.query(
        `
        INSERT INTO consultories (
          clinic_id,
          name,
          floor,
          notes,
          active
        )
        VALUES (?, ?, ?, ?, 1)
        `,
        [
          clinicId,
          cleanName,
          floor?.trim() || null,
          notes?.trim() || null,
        ]
      );

      res.status(201).json({
        message: "Consultorio creado correctamente",
        id: result.insertId,
      });
    } catch (error) {
      console.error("Error POST /consultories =>", error);
      res.status(500).json({
        message: "Error creando consultorio",
        error: error.message,
      });
    }
  }
);

app.put(
  "/consultories/:id",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    const { name, floor, notes, active } = req.body;
    const consultoryId = req.params.id;

    if (!name || !name.trim()) {
      return res.status(400).json({
        message: "El nombre del consultorio es obligatorio",
      });
    }

    try {
      const clinicId = req.user.clinicId;
      const cleanName = name.trim();

      const [existing] = await db.query(
        `
        SELECT id
        FROM consultories
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [consultoryId, clinicId]
      );

      if (!existing.length) {
        return res.status(404).json({
          message: "Consultorio no encontrado",
        });
      }

      const [nameConflict] = await db.query(
        `
        SELECT id
        FROM consultories
        WHERE clinic_id = ?
          AND LOWER(name) = LOWER(?)
          AND id <> ?
        LIMIT 1
        `,
        [clinicId, cleanName, consultoryId]
      );

      if (nameConflict.length) {
        return res.status(400).json({
          message: "Ya existe otro consultorio con ese nombre",
        });
      }

      await db.query(
        `
        UPDATE consultories
        SET
          name = ?,
          floor = ?,
          notes = ?,
          active = ?
        WHERE id = ?
          AND clinic_id = ?
        `,
        [
          cleanName,
          floor?.trim() || null,
          notes?.trim() || null,
          active ? 1 : 0,
          consultoryId,
          clinicId,
        ]
      );

      res.json({
        message: "Consultorio actualizado correctamente",
      });
    } catch (error) {
      console.error("Error PUT /consultories/:id =>", error);
      res.status(500).json({
        message: "Error actualizando consultorio",
        error: error.message,
      });
    }
  }
);

app.patch(
  "/consultories/:id/status",
  authMiddleware,
  roleMiddleware(["admin"]),
  async (req, res) => {
    const { active } = req.body;
    const consultoryId = req.params.id;

    if (typeof active !== "boolean") {
      return res.status(400).json({
        message: "El campo active debe ser booleano",
      });
    }

    try {
      const clinicId = req.user.clinicId;

      const [existing] = await db.query(
        `
        SELECT id
        FROM consultories
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [consultoryId, clinicId]
      );

      if (!existing.length) {
        return res.status(404).json({
          message: "Consultorio no encontrado",
        });
      }

      await db.query(
        `
        UPDATE consultories
        SET active = ?
        WHERE id = ?
          AND clinic_id = ?
        `,
        [active ? 1 : 0, consultoryId, clinicId]
      );

      res.json({
        message: active
          ? "Consultorio activado correctamente"
          : "Consultorio desactivado correctamente",
      });
    } catch (error) {
      console.error("Error PATCH /consultories/:id/status =>", error);
      res.status(500).json({
        message: "Error actualizando estado del consultorio",
        error: error.message,
      });
    }
  }
);

// doctor available hours //
// doctor availability //

app.get(
  "/doctor-availability",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const role = req.user.role;
      const userId = req.user.userId;
      const { doctor_id, active, weekday } = req.query;

      let sql = `
        SELECT
          da.id,
          da.clinic_id,
          da.doctor_id,
          da.consultory_id,
          da.weekday,
          da.start_time,
          da.end_time,
          da.slot_minutes,
          da.notes,
          da.active,
          da.created_at,
          da.updated_at,
          u.name AS doctor_name,
          c.name AS consultory_name
        FROM doctor_availability da
        INNER JOIN users u ON u.id = da.doctor_id
        LEFT JOIN consultories c ON c.id = da.consultory_id
        WHERE da.clinic_id = ?
      `;

      const params = [clinicId];

      if (role === "doctor") {
        sql += ` AND da.doctor_id = ?`;
        params.push(userId);
      } else if (doctor_id) {
        sql += ` AND da.doctor_id = ?`;
        params.push(Number(doctor_id));
      }

      if (active !== undefined) {
        sql += ` AND da.active = ?`;
        params.push(active === "true" || active === "1" ? 1 : 0);
      }

      if (weekday !== undefined && weekday !== "") {
        sql += ` AND da.weekday = ?`;
        params.push(Number(weekday));
      }

      sql += ` ORDER BY da.doctor_id ASC, da.weekday ASC, da.start_time ASC`;

      const [rows] = await db.query(sql, params);

      res.json(rows);
    } catch (error) {
      console.error("Error GET /doctor-availability =>", error);
      res.status(500).json({
        message: "Error obteniendo disponibilidad médica",
        error: error.message,
      });
    }
  }
);

app.get(
  "/doctor-availability/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const role = req.user.role;
      const userId = req.user.userId;
      const availabilityId = req.params.id;

      const [rows] = await db.query(
        `
        SELECT
          da.id,
          da.clinic_id,
          da.doctor_id,
          da.consultory_id,
          da.weekday,
          da.start_time,
          da.end_time,
          da.slot_minutes,
          da.notes,
          da.active,
          da.created_at,
          da.updated_at,
          u.name AS doctor_name,
          c.name AS consultory_name
        FROM doctor_availability da
        INNER JOIN users u ON u.id = da.doctor_id
        LEFT JOIN consultories c ON c.id = da.consultory_id
        WHERE da.id = ?
          AND da.clinic_id = ?
        LIMIT 1
        `,
        [availabilityId, clinicId]
      );

      if (!rows.length) {
        return res.status(404).json({
          message: "Disponibilidad no encontrada",
        });
      }

      if (role === "doctor" && rows[0].doctor_id !== userId) {
        return res.status(403).json({
          message: "No tenés permisos para ver esta disponibilidad",
        });
      }

      res.json(rows[0]);
    } catch (error) {
      console.error("Error GET /doctor-availability/:id =>", error);
      res.status(500).json({
        message: "Error obteniendo disponibilidad",
        error: error.message,
      });
    }
  }
);

app.post(
  "/doctor-availability",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  async (req, res) => {
    const {
      doctor_id,
      consultory_id,
      weekday,
      start_time,
      end_time,
      slot_minutes,
      notes,
    } = req.body;

    if (
      !doctor_id ||
      weekday === undefined ||
      weekday === null ||
      !start_time ||
      !end_time ||
      !slot_minutes
    ) {
      return res.status(400).json({
        message: "Faltan campos obligatorios",
      });
    }

    const clinicId = req.user.clinicId;
    const weekdayNumber = Number(weekday);
    const slotMinutesNumber = Number(slot_minutes);
    const normalizedStartTime = normalizeTimeString(start_time);
    const normalizedEndTime = normalizeTimeString(end_time);

    if (!Number.isInteger(weekdayNumber) || weekdayNumber < 0 || weekdayNumber > 6) {
      return res.status(400).json({
        message: "weekday debe ser un número entre 0 y 6",
      });
    }

    if (!isValidTimeString(normalizedStartTime) || !isValidTimeString(normalizedEndTime)) {
      return res.status(400).json({
        message: "Los horarios deben tener formato HH:mm o HH:mm:ss",
      });
    }

    if (normalizedStartTime >= normalizedEndTime) {
      return res.status(400).json({
        message: "La hora de inicio debe ser menor a la hora de fin",
      });
    }

    if (!Number.isInteger(slotMinutesNumber) || slotMinutesNumber <= 0) {
      return res.status(400).json({
        message: "slot_minutes debe ser un número entero mayor a 0",
      });
    }

    try {
      const [doctorRows] = await db.query(
        `
        SELECT u.id
        FROM users u
        INNER JOIN roles r ON r.id = u.role_id
        WHERE u.id = ?
          AND u.clinic_id = ?
          AND u.active = 1
          AND r.name = 'doctor'
        LIMIT 1
        `,
        [doctor_id, clinicId]
      );

      if (!doctorRows.length) {
        return res.status(404).json({
          message: "Doctor no encontrado o inactivo",
        });
      }

      if (consultory_id) {
        const [consultoryRows] = await db.query(
          `
          SELECT id
          FROM consultories
          WHERE id = ?
            AND clinic_id = ?
            AND active = 1
          LIMIT 1
          `,
          [consultory_id, clinicId]
        );

        if (!consultoryRows.length) {
          return res.status(404).json({
            message: "Consultorio no encontrado o inactivo",
          });
        }
      }

      const [doctorOverlap] = await db.query(
        `
        SELECT id
        FROM doctor_availability
        WHERE clinic_id = ?
          AND doctor_id = ?
          AND weekday = ?
          AND active = 1
          AND (
            start_time < ?
            AND end_time > ?
          )
        LIMIT 1
        `,
        [
          clinicId,
          doctor_id,
          weekdayNumber,
          normalizedEndTime,
          normalizedStartTime,
        ]
      );

      if (doctorOverlap.length) {
        return res.status(400).json({
          message: "Ese médico ya tiene disponibilidad cargada en ese rango horario",
        });
      }

      if (consultory_id) {
        const [consultoryOverlap] = await db.query(
          `
          SELECT id
          FROM doctor_availability
          WHERE clinic_id = ?
            AND consultory_id = ?
            AND weekday = ?
            AND active = 1
            AND (
              start_time < ?
              AND end_time > ?
            )
          LIMIT 1
          `,
          [
            clinicId,
            consultory_id,
            weekdayNumber,
            normalizedEndTime,
            normalizedStartTime,
          ]
        );

        if (consultoryOverlap.length) {
          return res.status(400).json({
            message: "Ese consultorio ya está asignado en ese rango horario",
          });
        }
      }

      const [result] = await db.query(
        `
        INSERT INTO doctor_availability (
          clinic_id,
          doctor_id,
          consultory_id,
          weekday,
          start_time,
          end_time,
          slot_minutes,
          notes,
          active
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
        `,
        [
          clinicId,
          doctor_id,
          consultory_id || null,
          weekdayNumber,
          normalizedStartTime,
          normalizedEndTime,
          slotMinutesNumber,
          notes?.trim() || null,
        ]
      );

      res.status(201).json({
        message: "Disponibilidad creada correctamente",
        id: result.insertId,
      });
    } catch (error) {
      console.error("Error POST /doctor-availability =>", error);
      res.status(500).json({
        message: "Error creando disponibilidad",
        error: error.message,
      });
    }
  }
);

app.put(
  "/doctor-availability/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  async (req, res) => {
    const availabilityId = req.params.id;
    const {
      doctor_id,
      consultory_id,
      weekday,
      start_time,
      end_time,
      slot_minutes,
      notes,
      active,
    } = req.body;

    if (
      !doctor_id ||
      weekday === undefined ||
      weekday === null ||
      !start_time ||
      !end_time ||
      !slot_minutes
    ) {
      return res.status(400).json({
        message: "Faltan campos obligatorios",
      });
    }

    const clinicId = req.user.clinicId;
    const weekdayNumber = Number(weekday);
    const slotMinutesNumber = Number(slot_minutes);
    const normalizedStartTime = normalizeTimeString(start_time);
    const normalizedEndTime = normalizeTimeString(end_time);
    const activeValue = active ? 1 : 0;

    if (!Number.isInteger(weekdayNumber) || weekdayNumber < 0 || weekdayNumber > 6) {
      return res.status(400).json({
        message: "weekday debe ser un número entre 0 y 6",
      });
    }

    if (!isValidTimeString(normalizedStartTime) || !isValidTimeString(normalizedEndTime)) {
      return res.status(400).json({
        message: "Los horarios deben tener formato HH:mm o HH:mm:ss",
      });
    }

    if (normalizedStartTime >= normalizedEndTime) {
      return res.status(400).json({
        message: "La hora de inicio debe ser menor a la hora de fin",
      });
    }

    if (!Number.isInteger(slotMinutesNumber) || slotMinutesNumber <= 0) {
      return res.status(400).json({
        message: "slot_minutes debe ser un número entero mayor a 0",
      });
    }

    try {
      const [existingRows] = await db.query(
        `
        SELECT id
        FROM doctor_availability
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [availabilityId, clinicId]
      );

      if (!existingRows.length) {
        return res.status(404).json({
          message: "Disponibilidad no encontrada",
        });
      }

      const [doctorRows] = await db.query(
        `
        SELECT u.id
        FROM users u
        INNER JOIN roles r ON r.id = u.role_id
        WHERE u.id = ?
          AND u.clinic_id = ?
          AND u.active = 1
          AND r.name = 'doctor'
        LIMIT 1
        `,
        [doctor_id, clinicId]
      );

      if (!doctorRows.length) {
        return res.status(404).json({
          message: "Doctor no encontrado o inactivo",
        });
      }

      if (consultory_id) {
        const [consultoryRows] = await db.query(
          `
          SELECT id
          FROM consultories
          WHERE id = ?
            AND clinic_id = ?
            AND active = 1
          LIMIT 1
          `,
          [consultory_id, clinicId]
        );

        if (!consultoryRows.length) {
          return res.status(404).json({
            message: "Consultorio no encontrado o inactivo",
          });
        }
      }

      if (activeValue === 1) {
        const [doctorOverlap] = await db.query(
          `
          SELECT id
          FROM doctor_availability
          WHERE clinic_id = ?
            AND doctor_id = ?
            AND weekday = ?
            AND active = 1
            AND id <> ?
            AND (
              start_time < ?
              AND end_time > ?
            )
          LIMIT 1
          `,
          [
            clinicId,
            doctor_id,
            weekdayNumber,
            availabilityId,
            normalizedEndTime,
            normalizedStartTime,
          ]
        );

        if (doctorOverlap.length) {
          return res.status(400).json({
            message: "Ese médico ya tiene otra disponibilidad en ese rango horario",
          });
        }

        if (consultory_id) {
          const [consultoryOverlap] = await db.query(
            `
            SELECT id
            FROM doctor_availability
            WHERE clinic_id = ?
              AND consultory_id = ?
              AND weekday = ?
              AND active = 1
              AND id <> ?
              AND (
                start_time < ?
                AND end_time > ?
              )
            LIMIT 1
            `,
            [
              clinicId,
              consultory_id,
              weekdayNumber,
              availabilityId,
              normalizedEndTime,
              normalizedStartTime,
            ]
          );

          if (consultoryOverlap.length) {
            return res.status(400).json({
              message: "Ese consultorio ya está asignado en ese rango horario",
            });
          }
        }
      }

      await db.query(
        `
        UPDATE doctor_availability
        SET
          doctor_id = ?,
          consultory_id = ?,
          weekday = ?,
          start_time = ?,
          end_time = ?,
          slot_minutes = ?,
          notes = ?,
          active = ?
        WHERE id = ?
          AND clinic_id = ?
        `,
        [
          doctor_id,
          consultory_id || null,
          weekdayNumber,
          normalizedStartTime,
          normalizedEndTime,
          slotMinutesNumber,
          notes?.trim() || null,
          activeValue,
          availabilityId,
          clinicId,
        ]
      );

      res.json({
        message: "Disponibilidad actualizada correctamente",
      });
    } catch (error) {
      console.error("Error PUT /doctor-availability/:id =>", error);
      res.status(500).json({
        message: "Error actualizando disponibilidad",
        error: error.message,
      });
    }
  }
);

app.patch(
  "/doctor-availability/:id/status",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  async (req, res) => {
    const { active } = req.body;
    const availabilityId = req.params.id;

    if (typeof active !== "boolean") {
      return res.status(400).json({
        message: "El campo active debe ser booleano",
      });
    }

    try {
      const clinicId = req.user.clinicId;

      const [rows] = await db.query(
        `
        SELECT
          id,
          doctor_id,
          consultory_id,
          weekday,
          start_time,
          end_time
        FROM doctor_availability
        WHERE id = ?
          AND clinic_id = ?
        LIMIT 1
        `,
        [availabilityId, clinicId]
      );

      if (!rows.length) {
        return res.status(404).json({
          message: "Disponibilidad no encontrada",
        });
      }

      const item = rows[0];

      if (active) {
        const [doctorOverlap] = await db.query(
          `
          SELECT id
          FROM doctor_availability
          WHERE clinic_id = ?
            AND doctor_id = ?
            AND weekday = ?
            AND active = 1
            AND id <> ?
            AND (
              start_time < ?
              AND end_time > ?
            )
          LIMIT 1
          `,
          [
            clinicId,
            item.doctor_id,
            item.weekday,
            availabilityId,
            item.end_time,
            item.start_time,
          ]
        );

        if (doctorOverlap.length) {
          return res.status(400).json({
            message: "No se puede activar porque el médico ya tiene otra disponibilidad superpuesta",
          });
        }

        if (item.consultory_id) {
          const [consultoryOverlap] = await db.query(
            `
            SELECT id
            FROM doctor_availability
            WHERE clinic_id = ?
              AND consultory_id = ?
              AND weekday = ?
              AND active = 1
              AND id <> ?
              AND (
                start_time < ?
                AND end_time > ?
              )
            LIMIT 1
            `,
            [
              clinicId,
              item.consultory_id,
              item.weekday,
              availabilityId,
              item.end_time,
              item.start_time,
            ]
          );

          if (consultoryOverlap.length) {
            return res.status(400).json({
              message: "No se puede activar porque el consultorio ya está asignado en ese horario",
            });
          }
        }
      }

      await db.query(
        `
        UPDATE doctor_availability
        SET active = ?
        WHERE id = ?
          AND clinic_id = ?
        `,
        [active ? 1 : 0, availabilityId, clinicId]
      );

      res.json({
        message: active
          ? "Disponibilidad activada correctamente"
          : "Disponibilidad desactivada correctamente",
      });
    } catch (error) {
      console.error("Error PATCH /doctor-availability/:id/status =>", error);
      res.status(500).json({
        message: "Error actualizando estado de la disponibilidad",
        error: error.message,
      });
    }
  }
);

app.delete(
  "/doctor-availability/:id",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const availabilityId = Number(req.params.id);

      if (!Number.isInteger(availabilityId) || availabilityId <= 0) {
        return res.status(400).json({
          message: "ID de disponibilidad inválido",
        });
      }

      const [result] = await db.query(
        `
        DELETE FROM doctor_availability
        WHERE id = ?
          AND clinic_id = ?
        `,
        [availabilityId, clinicId]
      );

      if (!result.affectedRows) {
        return res.status(404).json({
          message: "Disponibilidad no encontrada",
        });
      }

      res.json({
        message: "Disponibilidad eliminada correctamente",
      });
    } catch (error) {
      console.error("Error DELETE /doctor-availability/:id =>", error);
      res.status(500).json({
        message: "Error eliminando disponibilidad",
        error: error.message,
      });
    }
  }
);


// lugares disponibles

app.get(
  "/appointments/available-slots",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const role = req.user.role;
      const userId = req.user.userId;

      const { doctor_id, date, consultory_id, exclude_appointment_id } = req.query;

      if (!date) {
        return res.status(400).json({ message: "La fecha es obligatoria" });
      }

      if (!isValidDateOnly(date)) {
        return res.status(400).json({
          message: "La fecha debe tener formato YYYY-MM-DD",
        });
      }

      const weekday = getWeekdayFromDateString(date);

      if (weekday === null) {
        return res.status(400).json({ message: "Fecha inválida" });
      }

      let doctorId;

      if (role === "doctor") {
        doctorId = userId;
      } else {
        if (!doctor_id) {
          return res.status(400).json({ message: "doctor_id es obligatorio" });
        }

        doctorId = Number(doctor_id);

        if (!Number.isInteger(doctorId) || doctorId <= 0) {
          return res.status(400).json({ message: "doctor_id inválido" });
        }
      }

      if (await isNonWorkingDay(db, clinicId, date, doctorId)) {
        return res.json([]);
      }

      const consultoryId = consultory_id ? Number(consultory_id) : null;

      if (consultory_id && (!Number.isInteger(consultoryId) || consultoryId <= 0)) {
        return res.status(400).json({ message: "consultory_id inválido" });
      }

      const excludeAppointmentId = exclude_appointment_id
        ? Number(exclude_appointment_id)
        : null;

      const [doctorRows] = await db.query(
        `
        SELECT u.id
        FROM users u
        INNER JOIN roles r ON r.id = u.role_id
        WHERE u.id = ?
          AND u.clinic_id = ?
          AND u.active = 1
          AND r.name = 'doctor'
        LIMIT 1
        `,
        [doctorId, clinicId]
      );

      if (!doctorRows.length) {
        return res.status(404).json({
          message: "Doctor no encontrado o inactivo",
        });
      }

      let availabilitySql = `
        SELECT
          da.id,
          da.doctor_id,
          da.consultory_id,
          da.weekday,
          da.start_time,
          da.end_time,
          da.slot_minutes,
          da.notes,
          c.name AS consultory_name
        FROM doctor_availability da
        LEFT JOIN consultories c ON c.id = da.consultory_id
        WHERE da.clinic_id = ?
          AND da.doctor_id = ?
          AND da.weekday = ?
          AND da.active = 1
      `;

      const availabilityParams = [clinicId, doctorId, weekday];

      if (consultoryId) {
        availabilitySql += ` AND da.consultory_id = ?`;
        availabilityParams.push(consultoryId);
      }

      availabilitySql += ` ORDER BY da.start_time ASC`;

      const [availabilities] = await db.query(availabilitySql, availabilityParams);

      if (!availabilities.length) {
        return res.json([]);
      }

      const blockingStatusIds = await getShiftStatusIdsByNames(
        APPOINTMENT_BLOCKING_STATUSES
      );

      let appointmentsSql = `
        SELECT
          id,
          consultory_id,
          start_datetime,
          end_datetime,
          is_overbook
        FROM appointments
        WHERE clinic_id = ?
          AND DATE(start_datetime) = ?
          AND status_id IN (${getSqlPlaceholders(blockingStatusIds)})
          AND (
            doctor_id = ?
            ${consultoryId ? "OR consultory_id = ?" : ""}
          )
      `;

      const appointmentsParams = consultoryId
        ? [clinicId, date, ...blockingStatusIds, doctorId, consultoryId]
        : [clinicId, date, ...blockingStatusIds, doctorId];

      if (excludeAppointmentId) {
        appointmentsSql += ` AND id <> ?`;
        appointmentsParams.push(excludeAppointmentId);
      }

      appointmentsSql += ` ORDER BY start_datetime ASC`;

      const [appointments] = await db.query(appointmentsSql, appointmentsParams);

      const existingAppointments = appointments.map((item) => ({
        ...item,
        start_minutes: timeToMinutes(String(item.start_datetime).slice(11, 16)),
        end_minutes: timeToMinutes(String(item.end_datetime).slice(11, 16)),
      }));

      const slots = [];
      const blockedSlots = await getBlockedSlots(db, clinicId, date, doctorId);

      for (const availability of availabilities) {
        const startMinutes = timeToMinutes(String(availability.start_time).slice(0, 5));
        const endMinutes = timeToMinutes(String(availability.end_time).slice(0, 5));
        const slotMinutes = Number(availability.slot_minutes);

        for (
          let current = startMinutes;
          current + slotMinutes <= endMinutes;
          current += slotMinutes
        ) {
          const slotStartMinutes = current;
          const slotEndMinutes = current + slotMinutes;

          if (blockedSlots.some((block) =>
            timeToMinutes(String(block.start_datetime).slice(11, 16)) < slotEndMinutes &&
            timeToMinutes(String(block.end_datetime).slice(11, 16)) > slotStartMinutes
          )) continue;

          const hasOverlap = existingAppointments.some((appointment) => {
            return (
              appointment.start_minutes < slotEndMinutes &&
              appointment.end_minutes > slotStartMinutes
            );
          });

          if (hasOverlap) continue;

          slots.push({
            availability_id: availability.id,
            doctor_id: availability.doctor_id,
            consultory_id: availability.consultory_id,
            consultory_name: availability.consultory_name,
            date,
            start_time: minutesToTime(slotStartMinutes),
            end_time: minutesToTime(slotEndMinutes),
            start_datetime: `${date} ${minutesToTime(slotStartMinutes)}`,
            end_datetime: `${date} ${minutesToTime(slotEndMinutes)}`,
            slot_minutes: slotMinutes,
          });
        }
      }

      res.json(slots);
    } catch (error) {
      console.error("ERROR GET /appointments/available-slots =>", error);
      res.status(500).json({
        message: "Error obteniendo horarios disponibles",
        error: error.message,
      });
    }
  }
);

app.get(
  "/patients/:id/medical-chart",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    try {
      const clinicId = req.user.clinicId;
      const patientId = Number(req.params.id);

      const [patientRows] = await db.query(
        `
        SELECT
          p.id,
          p.clinic_id,
          p.first_name,
          p.last_name,
          p.dni,
          p.birth_date,
          p.gender,
          p.insurance_number,
          p.social_work_id,
          p.art_id
        FROM patients p
        WHERE p.id = ? AND p.clinic_id = ?
        LIMIT 1
        `,
        [patientId, clinicId]
      );

      if (!patientRows.length) {
        return res.status(404).json({
          message: "Paciente no encontrado",
        });
      }

      const patient = patientRows[0];

      const [chartRows] = await db.query(
        `
        SELECT
          mc.id,
          mc.clinic_id,
          mc.patient_id,
          mc.chart_code,
          mc.opened_at,
          mc.patient_full_name,
          mc.patient_dni,
          mc.patient_birth_date,
          mc.patient_gender,
          mc.family_group_notes,
          mc.genetic_history,
          mc.physiological_history,
          mc.pathological_history,
          mc.allergies,
          mc.chronic_conditions,
          mc.surgeries_history,
          mc.current_medication,
          mc.habits,
          mc.vaccinations,
          mc.social_work_id,
          mc.art_id,
          mc.insurance_number,
          mc.active,
          mc.created_by,
          mc.updated_by,
          mc.created_at,
          mc.updated_at
        FROM medical_charts mc
        WHERE mc.patient_id = ? AND mc.clinic_id = ?
        LIMIT 1
        `,
        [patientId, clinicId]
      );

      if (!chartRows.length) {
        return res.json({
          id: null,
          clinic_id: clinicId,
          patient_id: patient.id,
          chart_code: null,
          opened_at: null,
          patient_full_name: `${patient.first_name || ""} ${patient.last_name || ""}`.trim(),
          patient_dni: patient.dni || null,
          patient_birth_date: patient.birth_date || null,
          patient_gender: patient.gender || null,
          family_group_notes: null,
          genetic_history: null,
          physiological_history: null,
          pathological_history: null,
          allergies: null,
          chronic_conditions: null,
          surgeries_history: null,
          current_medication: null,
          habits: null,
          vaccinations: null,
          social_work_id: patient.social_work_id || null,
          art_id: patient.art_id || null,
          insurance_number: patient.insurance_number || null,
          active: 1,
          created_by: null,
          updated_by: null,
          created_at: null,
          updated_at: null,
        });
      }

      res.json(chartRows[0]);
    } catch (error) {
      console.error("Error GET /patients/:id/medical-chart =>", error);
      res.status(500).json({
        message: "Error obteniendo historia clínica base",
        error: error.message,
      });
    }
  }
);

app.put(
  "/patients/:id/medical-chart",
  authMiddleware,
  roleMiddleware(["admin", "doctor"]),
  async (req, res) => {
    const {
      family_group_notes,
      genetic_history,
      physiological_history,
      pathological_history,
      allergies,
      chronic_conditions,
      surgeries_history,
      current_medication,
      habits,
      vaccinations,
      social_work_id,
      art_id,
      insurance_number,
      active,
    } = req.body;

    let connection;

    try {
      const clinicId = req.user.clinicId;
      const actorUserId = req.user.userId;
      const patientId = Number(req.params.id);

      connection = await db.getConnection();
      await connection.beginTransaction();

      const [patientRows] = await connection.query(
        `
        SELECT
          p.id,
          p.first_name,
          p.last_name,
          p.dni,
          p.birth_date,
          p.gender
        FROM patients p
        WHERE p.id = ? AND p.clinic_id = ?
        LIMIT 1
        `,
        [patientId, clinicId]
      );

      if (!patientRows.length) {
        await connection.rollback();
        return res.status(404).json({
          message: "Paciente no encontrado",
        });
      }

      const patient = patientRows[0];

      const medicalChartId = await getOrCreateMedicalChart(
        connection,
        clinicId,
        patientId,
        actorUserId
      );

      await connection.query(
        `
        UPDATE medical_charts
        SET
          patient_full_name = ?,
          patient_dni = ?,
          patient_birth_date = ?,
          patient_gender = ?,
          family_group_notes = ?,
          genetic_history = ?,
          physiological_history = ?,
          pathological_history = ?,
          allergies = ?,
          chronic_conditions = ?,
          surgeries_history = ?,
          current_medication = ?,
          habits = ?,
          vaccinations = ?,
          social_work_id = ?,
          art_id = ?,
          insurance_number = ?,
          active = ?,
          updated_by = ?,
          updated_at = NOW()
        WHERE id = ? AND clinic_id = ?
        `,
        [
          `${patient.first_name || ""} ${patient.last_name || ""}`.trim(),
          patient.dni || null,
          patient.birth_date || null,
          patient.gender || null,
          family_group_notes || null,
          genetic_history || null,
          physiological_history || null,
          pathological_history || null,
          allergies || null,
          chronic_conditions || null,
          surgeries_history || null,
          current_medication || null,
          habits || null,
          vaccinations || null,
          social_work_id || null,
          art_id || null,
          insurance_number || null,
          typeof active === "boolean" ? (active ? 1 : 0) : 1,
          actorUserId,
          medicalChartId,
          clinicId,
        ]
      );

      await connection.commit();

      res.json({
        message: "Historia clínica base actualizada correctamente",
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error("Error PUT /patients/:id/medical-chart =>", error);
      res.status(500).json({
        message: "Error actualizando historia clínica base",
        error: error.message,
      });
    } finally {
      if (connection) connection.release();
    }
  }
);



const CASH_PAYMENT_METHODS = [
  "cash",
  "debit_card",
  "credit_card",
  "bank_transfer",
  "other",
];

function isValidDateOnly(value) {
  const normalized = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) return false;

  const [year, month, day] = normalized.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isValidAppointmentRange(startDatetime, endDatetime) {
  const start = new Date(startDatetime);
  const end = new Date(endDatetime);

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    return false;
  }

  return String(startDatetime).slice(0, 10) === String(endDatetime).slice(0, 10);
}

async function isNonWorkingDay(executor, clinicId, date, doctorId = null) {
  const [rows] = await executor.query(
    `SELECT id FROM non_working_days
     WHERE clinic_id = ? AND non_working_date = ?
       AND (doctor_id IS NULL OR doctor_id = ?) LIMIT 1`,
    [clinicId, date, doctorId]
  );

  return rows.length > 0;
}

app.use("/doctor-blocked-slots", require("./routes/doctorBlockedSlots")({ db, writeAuditLog, isValidDateOnly }));

app.get(
  "/non-working-days",
  authMiddleware,
  roleMiddleware(["admin", "secretary", "doctor"]),
  async (req, res) => {
    const { date_from, date_to, doctor_id } = req.query;
    const doctorId =
      req.user.role === "doctor"
        ? req.user.userId
        : doctor_id
          ? Number(doctor_id)
          : null;

    if ((date_from && !isValidDateOnly(date_from)) || (date_to && !isValidDateOnly(date_to))) {
      return res.status(400).json({ message: "Las fechas deben tener formato YYYY-MM-DD" });
    }

    if (date_from && date_to && date_from > date_to) {
      return res.status(400).json({ message: "date_from no puede ser posterior a date_to" });
    }
    if (doctorId && (!Number.isInteger(doctorId) || doctorId <= 0)) {
      return res.status(400).json({ message: "doctor_id inválido" });
    }

    try {
      const clinicId = req.user.clinicId;
      let sql = `
        SELECT nwd.id, nwd.non_working_date AS date, nwd.doctor_id,
               doctor.name AS doctor_name, nwd.reason,
               nwd.created_by, u.name AS created_by_name, nwd.created_at
        FROM non_working_days nwd
        LEFT JOIN users u ON u.id = nwd.created_by
        LEFT JOIN users doctor ON doctor.id = nwd.doctor_id
        WHERE nwd.clinic_id = ?
      `;
      const params = [clinicId];

      if (date_from) {
        sql += " AND nwd.non_working_date >= ?";
        params.push(date_from);
      }
      if (date_to) {
        sql += " AND nwd.non_working_date <= ?";
        params.push(date_to);
      }
      if (doctorId) {
        sql += " AND (nwd.doctor_id IS NULL OR nwd.doctor_id = ?)";
        params.push(doctorId);
      }
      sql += " ORDER BY nwd.non_working_date ASC";

      const [rows] = await db.query(sql, params);
      return res.json(rows);
    } catch (error) {
      console.error("ERROR GET /non-working-days =>", error);
      return res.status(500).json({ message: "Error obteniendo días sin atención" });
    }
  }
);

app.put(
  "/non-working-days/:date",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  async (req, res) => {
    const date = req.params.date;
    const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
    const force = req.body.force === true;
    const doctorId = req.body.doctor_id ? Number(req.body.doctor_id) : null;

    if (!isValidDateOnly(date) || getWeekdayFromDateString(date) === null) {
      return res.status(400).json({ message: "La fecha debe tener formato YYYY-MM-DD y ser válida" });
    }
    if (reason.length > 255) {
      return res.status(400).json({ message: "El motivo no puede superar 255 caracteres" });
    }
    if (req.body.doctor_id && (!Number.isInteger(doctorId) || doctorId <= 0)) {
      return res.status(400).json({ message: "doctor_id inválido" });
    }

    let connection;
    try {
      connection = await db.getConnection();
      await connection.beginTransaction();
      const clinicId = req.user.clinicId;
      const userId = req.user.userId;

      await connection.query("SELECT id FROM clinics WHERE id = ? FOR UPDATE", [clinicId]);

      if (doctorId) {
        const [doctorRows] = await connection.query(
          `SELECT u.id FROM users u
           INNER JOIN roles r ON r.id = u.role_id
           WHERE u.id = ? AND u.clinic_id = ? AND r.name = 'doctor' LIMIT 1`,
          [doctorId, clinicId]
        );
        if (!doctorRows.length) {
          await connection.rollback();
          return res.status(404).json({ message: "Doctor no encontrado" });
        }
      }

      const [existingRows] = await connection.query(
        `SELECT id, non_working_date AS date, doctor_id, reason, created_by, created_at
         FROM non_working_days WHERE clinic_id = ? AND non_working_date = ?
           AND scope_doctor_id = ? LIMIT 1`,
        [clinicId, date, doctorId || 0]
      );
      if (existingRows.length) {
        await connection.commit();
        return res.json({
          message: "El día ya estaba marcado sin atención",
          ...existingRows[0],
        });
      }

      const [appointmentRows] = await connection.query(
        `SELECT COUNT(*) AS appointment_count
         FROM appointments
         WHERE clinic_id = ? AND DATE(start_datetime) = ?
           AND (? IS NULL OR doctor_id = ?)`,
        [clinicId, date, doctorId, doctorId]
      );
      const appointmentCount = Number(appointmentRows[0].appointment_count);

      if (appointmentCount > 0 && !force) {
        await connection.rollback();
        return res.status(409).json({
          message: "La fecha tiene turnos cargados. Confirmá el cierre para continuar.",
          code: "NON_WORKING_DAY_HAS_APPOINTMENTS",
          appointment_count: appointmentCount,
        });
      }

      const [result] = await connection.query(
        `INSERT INTO non_working_days (clinic_id, doctor_id, non_working_date, reason, created_by)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE reason = VALUES(reason), id = LAST_INSERT_ID(id)`,
        [clinicId, doctorId, date, reason || null, userId]
      );

      const [rows] = await connection.query(
        `SELECT id, non_working_date AS date, doctor_id, reason, created_by, created_at
         FROM non_working_days WHERE clinic_id = ? AND non_working_date = ?
           AND scope_doctor_id = ? LIMIT 1`,
        [clinicId, date, doctorId || 0]
      );

      await writeAuditLog(connection, {
        clinicId,
        userId,
        module: "non_working_days",
        action: "create",
        recordId: result.insertId || rows[0].id,
        newData: rows[0],
        req,
      });
      await connection.commit();

      return res.status(result.affectedRows === 1 ? 201 : 200).json({
        message: "Día marcado sin atención correctamente",
        appointment_count: appointmentCount,
        ...rows[0],
      });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error("ERROR PUT /non-working-days/:date =>", error);
      return res.status(500).json({ message: "Error marcando el día sin atención" });
    } finally {
      if (connection) connection.release();
    }
  }
);

app.delete(
  "/non-working-days/:date",
  authMiddleware,
  roleMiddleware(["admin", "secretary"]),
  async (req, res) => {
    const date = req.params.date;
    const doctorId = req.query.doctor_id ? Number(req.query.doctor_id) : null;
    if (!isValidDateOnly(date) || getWeekdayFromDateString(date) === null) {
      return res.status(400).json({ message: "La fecha debe tener formato YYYY-MM-DD y ser válida" });
    }
    if (req.query.doctor_id && (!Number.isInteger(doctorId) || doctorId <= 0)) {
      return res.status(400).json({ message: "doctor_id inválido" });
    }

    let connection;
    try {
      connection = await db.getConnection();
      await connection.beginTransaction();
      const clinicId = req.user.clinicId;
      const userId = req.user.userId;
      const [rows] = await connection.query(
        `SELECT id, non_working_date AS date, doctor_id, reason, created_by, created_at
         FROM non_working_days WHERE clinic_id = ? AND non_working_date = ?
           AND scope_doctor_id = ? LIMIT 1 FOR UPDATE`,
        [clinicId, date, doctorId || 0]
      );

      if (!rows.length) {
        await connection.rollback();
        return res.status(404).json({ message: "El día ya estaba habilitado" });
      }

      await connection.query("DELETE FROM non_working_days WHERE id = ?", [rows[0].id]);
      await writeAuditLog(connection, {
        clinicId,
        userId,
        module: "non_working_days",
        action: "delete",
        recordId: rows[0].id,
        oldData: rows[0],
        req,
      });
      await connection.commit();
      return res.json({ message: "Día habilitado nuevamente", date });
    } catch (error) {
      if (connection) await connection.rollback();
      console.error("ERROR DELETE /non-working-days/:date =>", error);
      return res.status(500).json({ message: "Error habilitando nuevamente el día" });
    } finally {
      if (connection) connection.release();
    }
  }
);

app.get(
  "/cash-register",
  authMiddleware,
  roleMiddleware(["secretary"]),
  async (req, res) => {
    const date = req.query.date;

    if (!isValidDateOnly(date)) {
      return res.status(400).json({ message: "La fecha debe tener formato YYYY-MM-DD" });
    }

    try {
      const clinicId = req.user.clinicId;
      const [rows] = await db.query(
        `
        SELECT
          a.id AS appointment_id,
          a.start_datetime,
          a.reason,
          ss.name AS appointment_status,
          a.doctor_id,
          u.name AS doctor_name,
          a.patient_id,
          p.first_name,
          p.last_name,
          CONCAT(p.first_name, ' ', p.last_name) AS patient_name,
          cm.id AS movement_id,
          cm.payment_method,
          cm.amount,
          cm.notes,
          cs.center_percentage,
          cs.doctor_percentage,
          cs.closed_at
        FROM appointments a
        INNER JOIN users u ON u.id = a.doctor_id
        INNER JOIN patients p ON p.id = a.patient_id
        INNER JOIN shift_status ss ON ss.id = a.status_id
        LEFT JOIN cash_movements cm
          ON cm.appointment_id = a.id AND cm.clinic_id = a.clinic_id
        LEFT JOIN cash_settlements cs
          ON cs.clinic_id = a.clinic_id
          AND cs.doctor_id = a.doctor_id
          AND cs.settlement_date = DATE(a.start_datetime)
        WHERE a.clinic_id = ?
          AND DATE(a.start_datetime) = ?
          AND ss.name <> 'cancelled'
        ORDER BY u.name ASC, a.start_datetime ASC
        `,
        [clinicId, date]
      );

      res.json(rows);
    } catch (error) {
      console.error("ERROR GET /cash-register =>", error);
      res.status(500).json({ message: "Error obteniendo la caja diaria", error: error.message });
    }
  }
);

app.put(
  "/cash-register/appointments/:appointmentId",
  authMiddleware,
  roleMiddleware(["secretary"]),
  async (req, res) => {
    const appointmentId = Number(req.params.appointmentId);
    const { payment_method, amount, notes } = req.body;
    const numericAmount = Number(amount);

    if (!Number.isInteger(appointmentId) || appointmentId <= 0) {
      return res.status(400).json({ message: "Turno inválido" });
    }
    if (!CASH_PAYMENT_METHODS.includes(payment_method)) {
      return res.status(400).json({ message: "Forma de pago inválida" });
    }
    if (!Number.isFinite(numericAmount) || numericAmount < 0) {
      return res.status(400).json({ message: "El importe debe ser un número mayor o igual a cero" });
    }

    try {
      const clinicId = req.user.clinicId;
      const userId = req.user.userId;
      const [appointments] = await db.query(
        `SELECT id, patient_id, doctor_id, DATE(start_datetime) AS movement_date
         FROM appointments WHERE id = ? AND clinic_id = ? LIMIT 1`,
        [appointmentId, clinicId]
      );

      if (!appointments.length) {
        return res.status(404).json({ message: "Turno no encontrado" });
      }

      const appointment = appointments[0];
      const [settlementRows] = await db.query(
        `SELECT center_percentage, doctor_percentage
         FROM cash_settlements
         WHERE clinic_id = ? AND doctor_id = ? AND settlement_date = ? LIMIT 1`,
        [clinicId, appointment.doctor_id, appointment.movement_date]
      );
      const centerPercentage = Number(settlementRows[0]?.center_percentage ?? 30);
      const doctorPercentage = 100 - centerPercentage;
      const centerAmount = Math.round(numericAmount * centerPercentage) / 100;
      const doctorAmount = Math.round((numericAmount - centerAmount) * 100) / 100;
      await db.query(
        `
        INSERT INTO cash_movements (
          clinic_id, appointment_id, doctor_id, patient_id, movement_date,
          payment_method, amount, center_percentage, doctor_percentage,
          center_amount, doctor_amount, notes, created_by, updated_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          doctor_id = VALUES(doctor_id),
          patient_id = VALUES(patient_id),
          movement_date = VALUES(movement_date),
          payment_method = VALUES(payment_method),
          amount = VALUES(amount),
          center_percentage = VALUES(center_percentage),
          doctor_percentage = VALUES(doctor_percentage),
          center_amount = VALUES(center_amount),
          doctor_amount = VALUES(doctor_amount),
          notes = VALUES(notes),
          updated_by = VALUES(updated_by)
        `,
        [
          clinicId,
          appointmentId,
          appointment.doctor_id,
          appointment.patient_id,
          appointment.movement_date,
          payment_method,
          numericAmount.toFixed(2),
          centerPercentage,
          doctorPercentage,
          centerAmount,
          doctorAmount,
          notes?.trim() || null,
          userId,
          userId,
        ]
      );

      res.json({ message: "Movimiento guardado correctamente" });
    } catch (error) {
      console.error("ERROR PUT /cash-register/appointments/:appointmentId =>", error);
      res.status(500).json({ message: "Error guardando el movimiento", error: error.message });
    }
  }
);

app.put(
  "/cash-register/settlements/:doctorId",
  authMiddleware,
  roleMiddleware(["secretary"]),
  async (req, res) => {
    const doctorId = Number(req.params.doctorId);
    const { date, center_percentage, doctor_percentage } = req.body;
    const centerPercentage = Number(center_percentage);
    const doctorPercentage = Number(doctor_percentage);

    if (!Number.isInteger(doctorId) || doctorId <= 0 || !isValidDateOnly(date)) {
      return res.status(400).json({ message: "Médico o fecha inválidos" });
    }
    if (
      !Number.isFinite(centerPercentage) ||
      !Number.isFinite(doctorPercentage) ||
      centerPercentage < 0 ||
      doctorPercentage < 0 ||
      Math.abs(centerPercentage + doctorPercentage - 100) > 0.001
    ) {
      return res.status(400).json({ message: "Los porcentajes deben ser positivos y sumar 100" });
    }

    try {
      const clinicId = req.user.clinicId;
      const userId = req.user.userId;
      const [doctors] = await db.query(
        `SELECT u.id FROM users u
         INNER JOIN roles r ON r.id = u.role_id
         WHERE u.id = ? AND u.clinic_id = ? AND r.name = 'doctor' LIMIT 1`,
        [doctorId, clinicId]
      );

      if (!doctors.length) {
        return res.status(404).json({ message: "Médico no encontrado" });
      }

      await db.query(
        `
        INSERT INTO cash_settlements (
          clinic_id, doctor_id, settlement_date,
          center_percentage, doctor_percentage, closed_by
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          center_percentage = VALUES(center_percentage),
          doctor_percentage = VALUES(doctor_percentage),
          closed_by = VALUES(closed_by),
          closed_at = NOW()
        `,
        [clinicId, doctorId, date, centerPercentage, doctorPercentage, userId]
      );

      await db.query(
        `UPDATE cash_movements
         SET center_percentage = ?, doctor_percentage = ?,
             center_amount = ROUND(amount * ? / 100, 2),
             doctor_amount = ROUND(amount * ? / 100, 2),
             updated_by = ?
         WHERE clinic_id = ? AND doctor_id = ? AND movement_date = ?`,
        [
          centerPercentage,
          doctorPercentage,
          centerPercentage,
          doctorPercentage,
          userId,
          clinicId,
          doctorId,
          date,
        ]
      );

      res.json({ message: "Cierre guardado correctamente" });
    } catch (error) {
      console.error("ERROR PUT /cash-register/settlements/:doctorId =>", error);
      res.status(500).json({ message: "Error guardando el cierre", error: error.message });
    }
  }
);

app.use("/health-circuits", require("./routes/healthCircuits")({
  db, isValidDateOnly, isNonWorkingDay,
  blockingStatuses: APPOINTMENT_BLOCKING_STATUSES,
  getAppointmentSnapshot, writeAuditLog,
}));

app.use("/module-access", require("./routes/moduleAccess")({ db, writeAuditLog }));

app.listen(PORT, () => {
  console.log(`Backend running on port ${PORT} (${NODE_ENV})`);
  startAppointmentReminderProcessor();
});
