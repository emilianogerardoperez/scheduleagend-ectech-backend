import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import axios from "../../api/axios";
import DashboardLayout from "../../layouts/DashboardLayout";
import { formatPersonName, sortPeopleByLastName } from "../../utils/formatNames";
import CircuitBookingModal from "../../components/appointments/CircuitBookingModal";

const emptyForm = () => ({ name: "", description: "", doctor_ids: [] });
const fieldClass = "mt-2 w-full rounded-xl border border-slate-300 bg-white p-3";
const buttonClass = "rounded-xl border border-slate-300 px-4 py-2 text-sm font-semibold disabled:opacity-50";

export default function HealthCircuits() {
  const [circuits, setCircuits] = useState([]);
  const [doctors, setDoctors] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [booking, setBooking] = useState(null);
  const [deleting, setDeleting] = useState(null);

  async function load() {
    setLoading(true);
    try {
      const [c, d] = await Promise.all([axios.get("/health-circuits"), axios.get("/doctors")]);
      setCircuits(c.data);
      setDoctors(sortPeopleByLastName(d.data));
    } catch (err) { setError(err.response?.data?.message || "No se pudieron cargar los circuitos."); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  function edit(circuit = null) {
    setError(""); setMessage("");
    setEditing(circuit || { id: null });
    setForm(circuit ? { name: circuit.name, description: circuit.description || "", doctor_ids: circuit.doctors.map((d) => String(d.id)), revision: circuit.revision } : emptyForm());
  }
  function move(index, direction) {
    setForm((previous) => {
      const ids = [...previous.doctor_ids];
      [ids[index], ids[index + direction]] = [ids[index + direction], ids[index]];
      return { ...previous, doctor_ids: ids };
    });
  }
  async function save(event) {
    event.preventDefault(); setError(""); setSaving(true);
    try {
      if (editing.id) await axios.put(`/health-circuits/${editing.id}`, form);
      else await axios.post("/health-circuits", form);
      setEditing(null); setMessage("Circuito guardado."); await load();
    } catch (err) { setError(err.response?.data?.message || "No se pudo guardar el circuito."); }
    finally { setSaving(false); }
  }
  async function remove() {
    setSaving(true); setError("");
    try {
      await axios.delete(`/health-circuits/${deleting.id}`);
      setDeleting(null); setMessage("Circuito eliminado. Se conservan los turnos ya reservados."); await load();
    } catch (err) { setError(err.response?.data?.message || "No se pudo eliminar el circuito."); }
    finally { setSaving(false); }
  }

  return <DashboardLayout>
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div><Link to="/agenda" className="text-sm text-slate-500">Volver a la agenda</Link>
          <h1 className="mt-2 text-3xl font-bold text-slate-950">Circuitos de salud</h1>
          <p className="mt-2 text-sm text-slate-600">Una reserva para el paciente, con consultas consecutivas para todos los doctores del circuito.</p></div>
        <button className={`${buttonClass} bg-slate-950 text-white`} onClick={() => edit()} disabled={saving}>Crear circuito</button>
      </div>
      {error && <p role="alert" className="rounded-xl bg-red-50 p-4 text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-xl bg-emerald-50 p-4 text-emerald-800">{message}</p>}
      {editing && <form onSubmit={save} className="space-y-5 rounded-2xl border bg-white p-6">
        <h2 className="text-xl font-semibold">{editing.id ? "Modificar circuito" : "Nuevo circuito"}</h2>
        <fieldset disabled={saving} className="space-y-4">
          <label className="block text-sm font-medium">Nombre<input className={fieldClass} required maxLength={150} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label className="block text-sm font-medium">Descripción<textarea className={fieldClass} rows={3} maxLength={10000} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
          <div><h3 className="font-semibold">Doctores y orden de atención</h3><p className="mt-1 text-sm text-slate-500">Agregá al menos dos doctores. Cada consulta utiliza la duración configurada en su disponibilidad.</p>
            <ol className="mt-3 space-y-2">{form.doctor_ids.map((id, index) => {
              const doctor = doctors.find((d) => String(d.id) === id) || editing.doctors?.find((d) => String(d.id) === id);
              return <li key={id} className="flex flex-wrap items-center gap-2 rounded-xl bg-slate-50 p-3">
                <span className="mr-auto">{index + 1}. {formatPersonName(doctor)}{!doctors.some((d) => String(d.id) === id) && " (inactivo: reemplazar)"}</span>
                <button type="button" className={buttonClass} disabled={index === 0} onClick={() => move(index, -1)} aria-label={`Subir a ${formatPersonName(doctor)}`}>↑</button>
                <button type="button" className={buttonClass} disabled={index === form.doctor_ids.length - 1} onClick={() => move(index, 1)} aria-label={`Bajar a ${formatPersonName(doctor)}`}>↓</button>
                <button type="button" className={buttonClass} onClick={() => setForm({ ...form, doctor_ids: form.doctor_ids.filter((value) => value !== id) })}>Quitar</button>
              </li>;
            })}</ol>
            <label className="mt-4 block text-sm font-medium">Agregar doctor<select className={fieldClass} value="" disabled={form.doctor_ids.length >= 30} onChange={(e) => e.target.value && setForm({ ...form, doctor_ids: [...form.doctor_ids, e.target.value] })}>
              <option value="">Seleccionar doctor</option>{doctors.filter((d) => !form.doctor_ids.includes(String(d.id))).map((d) => <option key={d.id} value={d.id}>{formatPersonName(d)}</option>)}
            </select></label>
          </div>
          <div className="flex gap-3"><button className={`${buttonClass} bg-slate-950 text-white`} disabled={form.doctor_ids.length < 2}>{saving ? "Guardando…" : "Guardar circuito"}</button><button type="button" className={buttonClass} onClick={() => setEditing(null)}>Cancelar</button></div>
        </fieldset>
      </form>}
      {deleting && <div role="alertdialog" aria-label="Eliminar circuito" className="space-y-3 rounded-2xl border border-red-200 bg-red-50 p-5">
        <p>¿Eliminar <strong>{deleting.name}</strong>? Dejará de estar disponible para nuevas reservas. Los turnos existentes se conservan.</p>
        <div className="flex gap-3"><button className={buttonClass} disabled={saving} onClick={remove}>Eliminar circuito</button><button className={buttonClass} disabled={saving} onClick={() => setDeleting(null)}>Cancelar</button></div>
      </div>}
      {loading ? <p>Cargando circuitos…</p> : <div className="grid gap-5 xl:grid-cols-3">{circuits.map((circuit) => {
        const ready = circuit.doctors.length >= 2 && circuit.doctors.every((d) => d.active && d.role === "doctor");
        return <article key={circuit.id} className="flex flex-col rounded-2xl border bg-white p-6 shadow-sm">
          <h2 className="text-xl font-semibold">{circuit.name}</h2>
          {circuit.description && <p className="mt-2 whitespace-pre-wrap break-words text-sm text-slate-500">{circuit.description}</p>}
          <ol className="my-4 flex-1 space-y-2 text-sm">{circuit.doctors.map((doctor, i) => <li key={doctor.id}>{i + 1}. {formatPersonName(doctor)}{(!doctor.active || doctor.role !== "doctor") && " (no disponible)"}</li>)}</ol>
          {!ready && <p className="mb-3 text-sm text-amber-700">Configurá al menos dos doctores activos para reservar.</p>}
          <div className="flex flex-wrap gap-2"><button className={`${buttonClass} bg-slate-950 text-white`} disabled={!ready || saving} onClick={() => setBooking(circuit.id)}>Agendar circuito</button><button className={buttonClass} disabled={saving} onClick={() => edit(circuit)}>Modificar</button><button className={buttonClass} disabled={saving} onClick={() => { setDeleting(circuit); setEditing(null); }}>Eliminar</button></div>
        </article>;
      })}{!circuits.length && <p>No hay circuitos. Creá uno para comenzar.</p>}</div>}
    </div>
    {booking && <CircuitBookingModal initialCircuitId={booking} onClose={() => setBooking(null)} />}
  </DashboardLayout>;
}
