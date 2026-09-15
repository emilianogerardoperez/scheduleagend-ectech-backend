const express = require("express");
const auth = require("../middlewares/authMiddleware");
const roles = require("../middlewares/roleMiddleware");
const { getConfiguration, validatePermissions } = require("../services/moduleAccessService");
module.exports = ({ db, writeAuditLog }) => {
  const router = express.Router();
  router.use(auth);
  const handle = (fn) => async (req, res) => {
    try { await fn(req, res); }
    catch (error) { console.error("Module access:", error); res.status(error.status || 500).json({ message: error.status ? error.message : "No se pudo consultar o guardar la configuración de módulos." }); }
  };
  router.get("/me", handle(async (req, res) => {
    const config = await getConfiguration(db, req.user.clinicId);
    res.set("Cache-Control", "no-store").json({ revision: config.revision, permissions: config.permissions[req.user.role] || {} });
  }));
  router.get("/", roles(["admin"]), handle(async (req, res) => {
    res.set("Cache-Control", "no-store").json(await getConfiguration(db, req.user.clinicId));
  }));
  router.put("/", roles(["admin"]), handle(async (req, res) => {
    const permissions = validatePermissions(req.body.permissions);
    if (!Number.isSafeInteger(req.body.revision) || req.body.revision < 0) return res.status(400).json({ message: "Revisión inválida." });
    const cx = await db.getConnection();
    try {
      await cx.beginTransaction();
      await cx.query("SELECT id FROM clinics WHERE id = ? FOR UPDATE", [req.user.clinicId]);
      const current = await getConfiguration(cx, req.user.clinicId);
      if (current.revision !== req.body.revision) {
        await cx.rollback();
        return res.status(409).json({ message: "Otro administrador cambió la configuración. Recargá antes de guardar." });
      }
      await cx.query(`INSERT INTO clinic_module_access (clinic_id, revision, permissions, updated_by)
        VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE revision = VALUES(revision), permissions = VALUES(permissions), updated_by = VALUES(updated_by)`,
        [req.user.clinicId, current.revision + 1, JSON.stringify(permissions), req.user.userId]);
      await writeAuditLog(cx, { clinicId: req.user.clinicId, userId: req.user.userId, module: "module_access", action: "update", recordId: req.user.clinicId, oldData: current.permissions, newData: permissions, req });
      await cx.commit();
      res.json({ ...current, revision: current.revision + 1, permissions });
    } catch (error) { await cx.rollback(); throw error; }
    finally { cx.release(); }
  }));
  return router;
};
