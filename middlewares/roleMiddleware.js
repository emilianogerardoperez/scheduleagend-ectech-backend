const db = require("../config/db");
const { isRequestEnabled } = require("../services/moduleAccessService");
function roleMiddleware(allowedRoles = []) {
  return async (req, res, next) => {
    if (!req.user) return res.status(401).json({ message: "No autenticado" });
    if (!allowedRoles.includes(req.user.role)) return res.status(403).json({ message: "No tenés permisos para acceder a este recurso" });
    try {
      if (!await isRequestEnabled(db, req.user, req.method, req.originalUrl || req.path)) {
        return res.status(403).json({ code: "MODULE_DISABLED", message: "El administrador deshabilitó este módulo para tu rol." });
      }
      next();
    } catch (error) {
      console.error("Error verificando módulos:", error);
      res.status(503).json({ message: "No se pudieron verificar los permisos de módulos. Intentá nuevamente." });
    }
  };
}
module.exports = roleMiddleware;
