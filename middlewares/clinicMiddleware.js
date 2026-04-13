const db = require("../config/db");

module.exports = async (req, res, next) => {
  const host = req.headers.host;

  if (!host.includes(".")) {
    return res.status(400).json({ message: "Invalid domain" });
  }

  const subdomain = host.split(".")[0];

  try {
    const [rows] = await db.query(
      "SELECT id FROM clinics WHERE subdomain = ? AND active = 1",
      [subdomain]
    );

    if (!rows.length) {
      return res.status(404).json({ message: "Clinic not found" });
    }

    req.clinicId = rows[0].id;
    next();
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
};