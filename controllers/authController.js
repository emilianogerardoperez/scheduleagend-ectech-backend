const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const db = require("../config/db");

exports.register = async (req, res) => {
  const { clinicName, subdomain, cuit, adminName, email, password } = req.body;

  const connection = await db.getConnection();
  await connection.beginTransaction();

  try {
    const [existing] = await connection.query(
      "SELECT id FROM clinics WHERE subdomain = ?",
      [subdomain]
    );

    if (existing.length) {
      return res.status(400).json({ message: "Subdomain already taken" });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const [clinicResult] = await connection.query(
      "INSERT INTO clinics (name, subdomain, cuit) VALUES (?, ?, ?)",
      [clinicName, subdomain, cuit]
    );

    const clinicId = clinicResult.insertId;

    const [userResult] = await connection.query(
      "INSERT INTO users (clinic_id, name, email, password, role) VALUES (?, ?, ?, ?, 'admin')",
      [clinicId, adminName, email, hashedPassword]
    );

    const token = jwt.sign(
      {
        userId: userResult.insertId,
        clinicId,
        role: "admin",
      },
      process.env.JWT_SECRET,
      { expiresIn: "8h" }
    );

    await connection.commit();

    res.json({ token, subdomain });

  } catch (error) {
    await connection.rollback();
    res.status(500).json({ message: "Registration error" });
  } finally {
    connection.release();
  }
};