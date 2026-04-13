const multer = require("multer");
const path = require("path");
const fs = require("fs");

// Esta ruta apunta exactamente a: schedule_ectech\backend\uploads
const uploadsRoot = path.resolve(__dirname, "..", "uploads");
const logosDir = path.join(uploadsRoot, "logos");
const faviconsDir = path.join(uploadsRoot, "favicons");

[uploadsRoot, logosDir, faviconsDir].forEach((dir) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (file.fieldname === "logo") {
      return cb(null, logosDir);
    }

    if (file.fieldname === "favicon") {
      return cb(null, faviconsDir);
    }

    return cb(new Error("Campo de archivo no soportado"));
  },

  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeName = `${file.fieldname}-${Date.now()}-${Math.round(
      Math.random() * 1e9
    )}${ext}`;
    cb(null, safeName);
  },
});

const allowedMimeTypes = [
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
];

const fileFilter = (req, file, cb) => {
  if (!allowedMimeTypes.includes(file.mimetype)) {
    return cb(new Error(`Tipo de archivo no permitido: ${file.mimetype}`));
  }

  cb(null, true);
};

module.exports = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: 2 * 1024 * 1024,
  },
});