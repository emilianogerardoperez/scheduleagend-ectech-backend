module.exports = function patientDniMiddleware(req, res, next) {
  const dni = req.body?.dni;
  if (dni != null && dni !== "" &&
      ((typeof dni !== "string" && typeof dni !== "number") || !/^[0-9]+$/.test(String(dni)))) {
    return res.status(400).json({ message: "El DNI debe contener solo números, sin puntos, espacios ni letras." });
  }
  next();
};
