const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const db = require("../config/db");

const router = express.Router();

router.post("/register", async (req, res) => {
  const { clinicName, cuit, adminName, email, password } = req.body;

  const connection = await db.getConnection();
  await connection.beginTransaction();

  try {
    const hashedPassword = await bcrypt.hash(password, 10);

    const [clinicResult] = await connection.query(
      "INSERT INTO clinics (name, cuit) VALUES (?, ?)",
      [clinicName, cuit]
    );

    const clinicId = clinicResult.insertId;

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
  [
    clinicId,
    adminName,
    email,
    hashedPassword,
    adminRoleId,
    phone || null,
  ]
);

    await connection.commit();

    res.json({ token });

  } catch (error) {
    await connection.rollback();
    res.status(500).json({ message: "Error creating clinic" });
  } finally {
    connection.release();
  }
});

module.exports = router;