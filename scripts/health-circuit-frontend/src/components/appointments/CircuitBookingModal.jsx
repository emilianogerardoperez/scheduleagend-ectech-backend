import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import axios from "../../api/axios";
import { formatPersonName, sortPeopleByLastName } from "../../utils/formatNames";
import DoctorObservationNotice from "./DoctorObservationNotice";

const inputClass = "mt-2 w-full rounded-xl border border-slate-300 bg-white p-3 disabled:bg-slate-100";
const time = (value) => String(value).slice(11, 16);

export default function CircuitBookingModal({ initialCircuitId = "", onClose, onSaved }) {
  const [circuits, setCircuits] = useState([]);
  const [patients, setPatients] = useState([]);
  const [circuitId, setCircuitId] = useState(String(initialCircuitId));
  const [patientId, setPatientId] = useState("");
  const [search, setSearch] = useState("");
  const [date, setDate] = useState("");
  const [notes, setNotes] = useState("");
  const [availability, setAvailability] = useState(null);
  const [selectedStart, setSelectedStart] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const requestKey = useRef(null);
  const submitting = useRef(false);
  const availabilitySequence = useRef(0);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let ignore = false;
    Promise.all([axios.get("/health-circuits"), axios.get("/patients")]).then(([c, p]) => {
      if (!ignore) { setCircuits(c.data); setPatients(sortPeopleByLastName(p.data)); }
    }).catch((err) => { if (!ignore) setError(err.response?.data?.message || "No se pudieron cargar los datos."); })
      .finally(() => { if (!ignore) setLoading(false); });
    return () => { ignore = true; };
  }, []);

  useEffect(() => {
    const sequence = ++availabilitySequence.current;
    setAvailability(null); setSelectedStart("");
    if (!circuitId || !date) { setLoadingSlots(false); return; }
    setLoadingSlots(true); setError("");
    axios.get(`/health-circuits/${circuitId}/available-slots`, { params: { date } }).then(({ data }) => {
      if (sequence === availabilitySequence.current) setAvailability(data);
    }).catch((err) => { if (sequence === availabilitySequence.current) setError(err.response?.data?.message || "No se pudieron consultar los horarios."); })
      .finally(() => { if (sequence === availabilitySequence.current) setLoadingSlots(false); });
    return () => { availabilitySequence.current++; };
  }, [circuitId, date, refresh]);

  const circuit = availability?.circuit || circuits.find((c) => String(c.id) === circuitId);
  const selected = availability?.slots.find((s) => s.start_datetime === selectedStart);
  const visiblePatients = useMemo(() => {
    const normalize = (value) => value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return patients.filter((p) => String(p.id) === patientId || normalize(`${formatPersonName(p)} ${p.dni || ""}`).includes(normalize(search)));
  }, [patients, patientId, search]);

  async function submit(event) {
    event.preventDefault();
    if (submitting.current || !selected || !patientId) return;
    submitting.current = true; setSaving(true); setError("");
    const payload = { patient_id: Number(patientId), date, start_datetime: selected.start_datetime, revision: availability.circuit.revision, notes };
    const signature = JSON.stringify({ circuitId, ...payload });
    if (requestKey.current?.signature !== signature) requestKey.current = { signature, key: crypto.randomUUID() };
    try {
      const response = await axios.post(`/health-circuits/${circuitId}/bookings`, { ...payload, request_key: requestKey.current.key });
      setResult(response.data);
      if (onSaved) await onSaved(response.data);
    } catch (err) {
      setError(err.response?.data?.message || "No se pudo confirmar la reserva. Podés reintentar.");
      if (err.response?.status === 409) { setAvailability(null); setSelectedStart(""); }
    } finally { submitting.current = false; setSaving(false); }
  }

  return <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-950/50 p-3 sm:p-6">
    <section role="dialog" aria-modal="true" aria-labelledby="circuit-booking-title" className="my-4 w-full max-w-3xl rounded-2xl bg-white p-5 shadow-xl sm:p-7">
      <div className="flex items-center justify-between gap-4"><h2 id="circuit-booking-title" className="text-2xl font-bold">Agendar circuito de salud</h2><button type="button" disabled={saving} onClick={onClose} className="rounded-xl border px-4 py-2">Cerrar</button></div>
      {error && <p role="alert" className="mt-4 rounded-xl bg-red-50 p-4 text-red-700">{error}</p>}
      {result ? <div className="mt-5 space-y-4">
        <p role="status" className="rounded-xl bg-emerald-50 p-4 font-semibold text-emerald-800">Circuito reservado: {result.appointments.length} turnos creados.</p>
        <p>{circuit?.name} · {date.split("-").reverse().join("/")} · {formatPersonName(patients.find((p) => String(p.id) === patientId))}</p>
        <ol className="space-y-2">{result.appointments.map((a) => <li key={a.id} className="rounded-xl bg-slate-50 p-3">{time(a.start_datetime)}–{time(a.end_datetime)} · {formatPersonName(a.doctor_name ? a : circuit?.doctors.find((d) => String(d.id) === String(a.doctor_id)))} · Turno #{a.id}</li>)}</ol>
        <Link to="/agenda" onClick={onClose} className="inline-block rounded-xl bg-slate-950 px-4 py-3 text-white">Ver agenda</Link>
      </div> : loading ? <p className="mt-5">Cargando…</p> : <form onSubmit={submit} className="mt-5 space-y-5">
        <p className="text-sm text-slate-600">Elegí el circuito, el paciente y la fecha. Se reservará un turno por doctor, en el orden de atención.</p>
        <fieldset disabled={saving} className="space-y-4">
          <label className="block text-sm font-medium">Circuito<select required className={inputClass} value={circuitId} onChange={(e) => { setCircuitId(e.target.value); setAvailability(null); setSelectedStart(""); }}><option value="">Seleccionar circuito</option>{circuits.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
          <Link to="/health-circuits" onClick={onClose} className="inline-block text-sm text-slate-600 underline">Administrar circuitos y participantes</Link>
          <label className="block text-sm font-medium">Buscar paciente por nombre o DNI<input className={inputClass} value={search} onChange={(e) => setSearch(e.target.value)} /></label>
          <label className="block text-sm font-medium">Paciente<select required className={inputClass} value={patientId} onChange={(e) => setPatientId(e.target.value)}><option value="">Seleccionar paciente</option>{visiblePatients.map((p) => <option key={p.id} value={p.id}>{formatPersonName(p)}{p.dni ? ` · DNI ${p.dni}` : ""}</option>)}</select></label>
          <label className="block text-sm font-medium">Fecha<input type="date" required className={inputClass} value={date} onChange={(e) => { setDate(e.target.value); setAvailability(null); setSelectedStart(""); }} /></label>
          <label className="block text-sm font-medium">Horario del circuito<select required className={inputClass} value={selectedStart} onChange={(e) => setSelectedStart(e.target.value)} disabled={loadingSlots || !availability?.slots.length}><option value="">{loadingSlots ? "Buscando horarios consecutivos…" : "Seleccionar horario"}</option>{availability?.slots.map((slot) => <option key={slot.start_datetime} value={slot.start_datetime}>{time(slot.start_datetime)}–{time(slot.end_datetime)} · {slot.appointments.length} consultas</option>)}</select></label>
          {availability && !availability.slots.length && <p role="status" className="rounded-xl bg-amber-50 p-3 text-amber-900">No hay horarios consecutivos para todos los doctores en esta fecha. Probá otro día o revisá sus disponibilidades.</p>}
          {circuitId && date && <button type="button" disabled={loadingSlots} onClick={() => setRefresh((n) => n + 1)} className="text-sm underline">Volver a consultar horarios</button>}
          {selected && <div><h3 className="font-semibold">Recorrido del paciente</h3><ol className="mt-3 space-y-2">{selected.appointments.map((a, i) => <li key={a.doctor_id} className="rounded-xl bg-slate-50 p-3"><strong>{i + 1}. {formatPersonName(a)}</strong><p className="mt-1 text-sm">{time(a.start_datetime)}–{time(a.end_datetime)} · {a.consultory_name || "Sin consultorio asignado"}</p></li>)}</ol></div>}
          {circuit?.doctors.map((doctor) => (doctor.observation_title || doctor.observation_text) && <div key={doctor.id}><p className="text-sm font-semibold">{formatPersonName(doctor)}</p><DoctorObservationNotice doctor={doctor} /></div>)}
          <label className="block text-sm font-medium">Notas para los turnos<textarea className={inputClass} rows={3} maxLength={10000} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
          <button disabled={!selected || !patientId || loadingSlots || saving} className="w-full rounded-xl bg-slate-950 px-5 py-3 font-semibold text-white disabled:opacity-50">{saving ? "Reservando circuito…" : `Confirmar ${selected?.appointments.length || "todos los"} turnos`}</button>
        </fieldset>
      </form>}
    </section>
  </div>;
}
