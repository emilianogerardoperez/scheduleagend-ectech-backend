function normalizeDoctorObservation(role, title, text) {
  if (role !== "doctor") return { title: null, text: null };
  if ((title != null && typeof title !== "string") ||
      (text != null && typeof text !== "string")) {
    throw new Error("Las observaciones deben ser texto.");
  }
  title = title?.trim() || null;
  text = text?.trim() || null;
  if (title && title.length > 255) throw new Error("El título admite hasta 255 caracteres.");
  if (text && text.length > 100000) throw new Error("La observación admite hasta 100.000 caracteres.");
  if (Boolean(title) !== Boolean(text)) throw new Error("Completá el título y el texto de la observación.");
  return { title, text };
}

module.exports = { normalizeDoctorObservation };
