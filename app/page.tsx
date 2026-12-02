"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import {
  Timestamp,
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from "firebase/firestore";
import { getFirebaseServices } from "../lib/firebase";

const timeSlots = [
  "09:00",
  "09:30",
  "10:00",
  "10:30",
  "11:00",
  "11:30",
  "15:00",
  "15:30",
  "16:00",
  "16:30",
  "17:00",
  "17:30",
];
const privacyPolicyVersion = "2026-12-02";

type AppointmentStatus = "pendiente" | "atendido" | "cancelado";

type Appointment = {
  id: string;
  nombre: string;
  telefono: string;
  fecha: string;
  horario: string;
  aceptaPrivacidad: boolean;
  pacienteEmail: string;
  pacienteUid: string;
  estado: AppointmentStatus;
  inicio?: Timestamp;
  actualizadoEn?: Timestamp;
};

type StatusMessage = {
  text: string;
  type?: "success" | "error";
};

export default function Home() {
  const hasFirebaseConfig = Boolean(
    process.env.NEXT_PUBLIC_FIREBASE_API_KEY
      && process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN
      && process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID
      && process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET
      && process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID
      && process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
  );
  const [user, setUser] = useState<User | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [authStatus, setAuthStatus] = useState(hasFirebaseConfig ? "No iniciaste sesion." : "Falta configurar Firebase en Vercel.");
  const [statusMessage, setStatusMessage] = useState<StatusMessage>(
    hasFirebaseConfig
      ? { text: "" }
      : { text: "La pagina esta publicada, pero faltan variables de entorno de Firebase en Vercel.", type: "error" },
  );
  const [availabilityStatus, setAvailabilityStatus] = useState("Inicia sesion y elegi una fecha para ver horarios.");
  const [occupiedTimes, setOccupiedTimes] = useState<Set<string>>(new Set());
  const [adminAppointments, setAdminAppointments] = useState<Appointment[]>([]);
  const [myAppointments, setMyAppointments] = useState<Appointment[]>([]);
  const [adminStatus, setAdminStatus] = useState("");
  const [myAppointmentsStatus, setMyAppointmentsStatus] = useState("");
  const [adminDateFilter, setAdminDateFilter] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isCheckingAvailability, setIsCheckingAvailability] = useState(false);
  const [todayInputValue, setTodayInputValue] = useState("");
  const [editingAppointment, setEditingAppointment] = useState<Appointment | null>(null);
  const [adminEdit, setAdminEdit] = useState<{ turnoId: string; fecha: string; horario: string } | null>(null);
  const availabilityRequestId = useRef(0);
  const [formData, setFormData] = useState({
    nombre: "",
    telefono: "",
    fecha: "",
    horario: "",
    aceptaPrivacidad: false,
  });

  const filteredAdminAppointments = useMemo(() => {
    if (!adminDateFilter) {
      return adminAppointments;
    }

    return adminAppointments.filter((appointment) => appointment.fecha === adminDateFilter);
  }, [adminAppointments, adminDateFilter]);

  const hasPendingAppointment = myAppointments.some((appointment) => appointment.estado === "pendiente");

  useEffect(() => {
    if (!hasFirebaseConfig) return;

    try {
      const { auth } = getFirebaseServices();
      const unsubscribe = onAuthStateChanged(auth, async (authUser) => {
        setUser(authUser);
        setOccupiedTimes(new Set());

        if (!authUser) {
          setIsAdmin(false);
          setAuthStatus("No iniciaste sesion.");
          setMyAppointments([]);
          setAdminAppointments([]);
          setAvailabilityStatus("Inicia sesion y elegi una fecha para ver horarios.");
          return;
        }

        setAuthStatus(`Sesion iniciada como ${authUser.email}`);
        const adminAccess = await checkAdmin(authUser.uid);
        setIsAdmin(adminAccess);
        await loadMyAppointments(authUser.uid);

        if (adminAccess) {
          await loadAdminAppointments(true);
        }
      });

      return unsubscribe;
    } catch (error) {
      console.error("Error de configuracion Firebase:", error);
    }
    // Auth listeners are registered once; these loaders receive the UID/access explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasFirebaseConfig]);

  useEffect(() => {
    const updateToday = () => setTodayInputValue(getClinicDateKey());
    const firstUpdate = window.setTimeout(updateToday, 0);
    const interval = window.setInterval(updateToday, 60_000);
    document.addEventListener("visibilitychange", updateToday);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(firstUpdate);
      document.removeEventListener("visibilitychange", updateToday);
    };
  }, []);

  async function handleLogin() {
    setStatusMessage({ text: "" });

    try {
      const { auth, googleProvider } = getFirebaseServices();
      await signInWithPopup(auth, googleProvider);
    } catch (error) {
      console.error("Error al iniciar sesion:", error);
      setStatusMessage({ text: getAuthErrorMessage(error), type: "error" });
    }
  }

  async function handleLogout() {
    const { auth } = getFirebaseServices();
    await signOut(auth);
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatusMessage({ text: "" });

    if (!user) {
      setStatusMessage({ text: "Inicia sesion con Google para reservar un turno.", type: "error" });
      return;
    }

    if (!formData.nombre || !formData.telefono || !formData.fecha || !formData.horario) {
      setStatusMessage({ text: "Completa todos los campos para reservar el turno.", type: "error" });
      return;
    }

    if (!formData.aceptaPrivacidad) {
      setStatusMessage({
        text: "Para reservar, confirma que aceptas el uso de tus datos para gestionar el turno.",
        type: "error",
      });
      return;
    }

    if (formData.fecha < getClinicDateKey()) {
      setStatusMessage({ text: "La fecha del turno no puede ser anterior a hoy.", type: "error" });
      return;
    }

    const weekday = new Date(`${formData.fecha}T12:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) {
      setStatusMessage({ text: "El consultorio atiende de lunes a viernes.", type: "error" });
      return;
    }

    if (formData.fecha === getClinicDateKey() && formData.horario <= getClinicTimeKey()) {
      setStatusMessage({ text: "Ese horario ya pasó. Elegí uno más tarde.", type: "error" });
      return;
    }

    if (occupiedTimes.has(formData.horario)) {
      setStatusMessage({ text: "Ese horario ya esta reservado. Elegi otro turno.", type: "error" });
      return;
    }

    if (hasPendingAppointment && !editingAppointment) {
      setStatusMessage({
        text: "Ya tenes un turno pendiente. Para elegir otro, primero cancela o modifica el turno actual.",
        type: "error",
      });
      return;
    }

    setIsSubmitting(true);

    try {
      const { db } = getFirebaseServices();
      const inicio = getAppointmentStart(formData.fecha, formData.horario);
      const appointmentRef = doc(collection(db, "turnos"));
      const slotRef = doc(db, "turnosOcupados", `${formData.fecha}_${formData.horario}`);
      const pendingRef = doc(db, "userTurnosPendientes", user.uid);
      const appointmentData = {
        nombre: formData.nombre.trim(),
        telefono: formData.telefono.trim(),
        fecha: formData.fecha,
        horario: formData.horario,
        inicio,
        aceptaPrivacidad: formData.aceptaPrivacidad,
        aceptaPrivacidadVersion: privacyPolicyVersion,
        consentimientoEn: serverTimestamp(),
        pacienteEmail: user.email || "",
        pacienteUid: user.uid,
        estado: "pendiente" as const,
        creadoEn: serverTimestamp(),
      };

      await runTransaction(db, async (transaction) => {
        const pendingSnapshot = await transaction.get(pendingRef);

        if (editingAppointment) {
          const oldAppointmentRef = doc(db, "turnos", editingAppointment.id);
          const oldSlotRef = doc(db, "turnosOcupados", `${editingAppointment.fecha}_${editingAppointment.horario}`);
          const [oldAppointmentSnapshot, newSlotSnapshot] = await Promise.all([
            transaction.get(oldAppointmentRef),
            transaction.get(slotRef),
          ]);

          if (!oldAppointmentSnapshot.exists()
            || oldAppointmentSnapshot.data().pacienteUid !== user.uid
            || oldAppointmentSnapshot.data().estado !== "pendiente"
            || !pendingSnapshot.exists()
            || pendingSnapshot.data().turnoId !== editingAppointment.id) {
            throw bookingError("failed-precondition", "El turno actual ya no está pendiente. Actualizá tus turnos e intentá de nuevo.");
          }
          if (newSlotSnapshot.exists()) {
            throw bookingError("already-exists", "Ese horario ya se ocupó. Elegí otro horario disponible.");
          }
          if (editingAppointment.fecha === formData.fecha && editingAppointment.horario === formData.horario) {
            throw bookingError("invalid-argument", "Elegí un horario distinto al actual.");
          }

          transaction.update(oldAppointmentRef, { estado: "cancelado", actualizadoEn: serverTimestamp() });
          transaction.delete(oldSlotRef);
          transaction.set(appointmentRef, appointmentData);
          transaction.set(slotRef, slotRecord(appointmentData, appointmentRef.id));
          transaction.set(pendingRef, pendingRecord(appointmentData, appointmentRef.id, user.uid));
        } else {
          const slotSnapshot = await transaction.get(slotRef);
          if (slotSnapshot.exists()) {
            throw bookingError("already-exists", "Ese horario ya está reservado. Elegí otro horario disponible.");
          }
          if (pendingSnapshot.exists()) {
            throw bookingError("failed-precondition", "Ya tenés un turno pendiente. Cancelalo o modificá su horario antes de reservar otro.");
          }

          transaction.set(appointmentRef, appointmentData);
          transaction.set(slotRef, slotRecord(appointmentData, appointmentRef.id));
          transaction.set(pendingRef, pendingRecord(appointmentData, appointmentRef.id, user.uid));
        }
      });

      setEditingAppointment(null);
      setFormData({
        nombre: "",
        telefono: "",
        fecha: "",
        horario: "",
        aceptaPrivacidad: false,
      });
      setOccupiedTimes(new Set());
      setAvailabilityStatus("Elegi una fecha para ver horarios disponibles.");
      setStatusMessage({
        text: editingAppointment ? "Turno modificado correctamente." : "Turno reservado correctamente. Te esperamos.",
        type: "success",
      });
      await loadMyAppointments(user.uid);

    } catch (error) {
      console.error("Error al reservar el turno:", error);
      setStatusMessage({ text: getFirestoreErrorMessage(error, "appointment"), type: "error" });
      await loadAvailability();
    } finally {
      setIsSubmitting(false);
    }
  }

  const loadAvailability = useCallback(async () => {
    const requestId = ++availabilityRequestId.current;
    const fecha = formData.fecha;
    setOccupiedTimes(new Set());

    if (!user || !fecha) {
      setAvailabilityStatus(user ? "Elegi una fecha para ver horarios disponibles." : "Inicia sesion y elegi una fecha para ver horarios.");
      setIsCheckingAvailability(false);
      return;
    }

    setIsCheckingAvailability(true);
    setAvailabilityStatus("Consultando horarios...");

    try {
      const { db } = getFirebaseServices();
      const availabilityQuery = query(collection(db, "turnosOcupados"), where("fecha", "==", fecha));
      const snapshot = await getDocs(availabilityQuery);
      if (requestId !== availabilityRequestId.current) return;

      const occupied = new Set<string>();
      snapshot.forEach((documentSnapshot) => occupied.add(documentSnapshot.data().horario));
      setOccupiedTimes(occupied);
      const availableCount = timeSlots.filter((slot) => !occupied.has(slot)).length;
      setAvailabilityStatus(
        availableCount ? `${availableCount} horarios disponibles para esa fecha.` : "No quedan horarios disponibles para esa fecha.",
      );
    } catch (error) {
      if (requestId !== availabilityRequestId.current) return;
      console.error("Error al consultar disponibilidad:", error);
      setAvailabilityStatus(getFirestoreErrorMessage(error, "availability"));
    } finally {
      if (requestId === availabilityRequestId.current) setIsCheckingAvailability(false);
    }
  }, [formData.fecha, user]);

  useEffect(() => {
    void loadAvailability();
  }, [loadAvailability]);

  async function checkAdmin(uid: string) {
    try {
      const { db } = getFirebaseServices();
      const adminSnapshot = await getDoc(doc(db, "admins", uid));
      return adminSnapshot.exists() && adminSnapshot.data().activo === true;
    } catch (error) {
      console.error("Error al verificar administrador:", error);
      return false;
    }
  }

  async function loadMyAppointments(uid = user?.uid) {
    if (!uid) {
      return;
    }

    setMyAppointmentsStatus("Cargando tus turnos...");

    try {
      const { db } = getFirebaseServices();
      const myAppointmentsQuery = query(
        collection(db, "turnos"),
        where("pacienteUid", "==", uid),
      );
      const snapshot = await getDocs(myAppointmentsQuery);
      const appointments = snapshot.docs
        .map((documentSnapshot) => ({
          id: documentSnapshot.id,
          ...documentSnapshot.data(),
        })) as Appointment[];

      appointments.sort((a, b) => `${a.fecha} ${a.horario}`.localeCompare(`${b.fecha} ${b.horario}`));
      setMyAppointments(appointments);
      setMyAppointmentsStatus(`${appointments.length} turnos encontrados.`);
    } catch (error) {
      console.error("Error al cargar turnos del paciente:", error);
      setMyAppointmentsStatus(getFirestoreErrorMessage(error, "myAppointments"));
    }
  }

  async function loadAdminAppointments(authorized = isAdmin) {
    if (!authorized) {
      return;
    }

    setAdminStatus("Cargando turnos...");

    try {
      const { db } = getFirebaseServices();
      const snapshot = await getDocs(collection(db, "turnos"));
      const appointments = snapshot.docs
        .map((documentSnapshot) => ({
          id: documentSnapshot.id,
          ...documentSnapshot.data(),
        })) as Appointment[];

      appointments.sort((a, b) => `${a.fecha} ${a.horario}`.localeCompare(`${b.fecha} ${b.horario}`));
      setAdminAppointments(appointments);
      setAdminStatus(`${appointments.length} turnos cargados.`);
    } catch (error) {
      console.error("Error al cargar turnos:", error);
      setAdminStatus(getFirestoreErrorMessage(error, "admin"));
    }
  }

  async function cancelOwnAppointment(appointment: Appointment, shouldPrefill: boolean) {
    if (!user) {
      return;
    }

    if (shouldPrefill) {
      setEditingAppointment(appointment);
      setFormData({
        nombre: appointment.nombre,
        telefono: appointment.telefono,
        fecha: "",
        horario: "",
        aceptaPrivacidad: appointment.aceptaPrivacidad,
      });
      setStatusMessage({
        text: "Elegí la nueva fecha y horario. Tu turno actual sigue vigente hasta que confirmes el cambio.",
        type: "success",
      });
      document.querySelector("#turnos")?.scrollIntoView({ behavior: "smooth" });
      return;
    }

    const confirmed = window.confirm(`Confirmar cancelacion del turno del ${appointment.fecha} a las ${appointment.horario}.`);
    if (!confirmed) return;

    setMyAppointmentsStatus("Actualizando tu turno...");
    try {
      const { db } = getFirebaseServices();
      const appointmentRef = doc(db, "turnos", appointment.id);
      const slotRef = doc(db, "turnosOcupados", `${appointment.fecha}_${appointment.horario}`);
      const pendingRef = doc(db, "userTurnosPendientes", user.uid);

      await runTransaction(db, async (transaction) => {
        const [appointmentSnapshot, slotSnapshot, pendingSnapshot] = await Promise.all([
          transaction.get(appointmentRef),
          transaction.get(slotRef),
          transaction.get(pendingRef),
        ]);
        if (!appointmentSnapshot.exists()
          || appointmentSnapshot.data().pacienteUid !== user.uid
          || appointmentSnapshot.data().estado !== "pendiente"
          || !pendingSnapshot.exists()
          || pendingSnapshot.data().turnoId !== appointment.id) {
          throw bookingError("failed-precondition", "El turno ya no está pendiente o no te pertenece.");
        }

        transaction.update(appointmentRef, { estado: "cancelado", actualizadoEn: serverTimestamp() });
        if (slotSnapshot.exists()) transaction.delete(slotRef);
        transaction.delete(pendingRef);
      });
      await loadMyAppointments(user.uid);
      await loadAvailability();
      setMyAppointmentsStatus("Turno cancelado correctamente.");
    } catch (error) {
      console.error("Error al cancelar turno del paciente:", error);
      setMyAppointmentsStatus(getFirestoreErrorMessage(error, "patientAction"));
    }
  }

  async function handleAdminAction(appointment: Appointment, action: "attended" | "cancel") {
    const actionLabel = action === "cancel" ? "cancelar" : "marcar como atendido";
    const confirmed = window.confirm(`Confirmar ${actionLabel} el turno de ${appointment.nombre} el ${appointment.fecha} a las ${appointment.horario}.`);

    if (!confirmed) {
      return;
    }

    setAdminStatus("Actualizando turno...");

    try {
      if (!user || !isAdmin) throw bookingError("permission-denied", "No tenés permisos administrativos.");

      const { db } = getFirebaseServices();
      const appointmentRef = doc(db, "turnos", appointment.id);
      const slotRef = doc(db, "turnosOcupados", `${appointment.fecha}_${appointment.horario}`);
      const pendingRef = doc(db, "userTurnosPendientes", appointment.pacienteUid);

      await runTransaction(db, async (transaction) => {
        const [appointmentSnapshot, slotSnapshot, pendingSnapshot, adminSnapshot] = await Promise.all([
          transaction.get(appointmentRef),
          transaction.get(slotRef),
          transaction.get(pendingRef),
          transaction.get(doc(db, "admins", user.uid)),
        ]);
        if (!adminSnapshot.exists() || adminSnapshot.data().activo !== true) {
          throw bookingError("permission-denied", "No tenés permisos administrativos.");
        }
        if (!appointmentSnapshot.exists() || appointmentSnapshot.data().estado !== "pendiente") {
          throw bookingError("failed-precondition", "El turno ya no está pendiente.");
        }

        transaction.update(appointmentRef, {
          estado: action === "cancel" ? "cancelado" : "atendido",
          actualizadoEn: serverTimestamp(),
        });
        if (slotSnapshot.exists()) transaction.delete(slotRef);
        if (pendingSnapshot.exists() && pendingSnapshot.data().turnoId === appointment.id) {
          transaction.delete(pendingRef);
        }
      });
      await loadAdminAppointments();

      if (user?.uid === appointment.pacienteUid) {
        await loadMyAppointments(user.uid);
      }

      if (formData.fecha === appointment.fecha) {
        await loadAvailability();
      }

      setAdminStatus(action === "cancel" ? "Turno cancelado y horario liberado." : "Turno marcado como atendido.");
    } catch (error) {
      console.error("Error al actualizar turno:", error);
      setAdminStatus(getFirestoreErrorMessage(error, "adminAction"));
    }
  }

  async function handleAdminReschedule(appointment: Appointment) {
    if (!user || !adminEdit || adminEdit.turnoId !== appointment.id) return;
    setAdminStatus("Reprogramando turno...");
    try {
      if (!user || !isAdmin) throw bookingError("permission-denied", "No tenés permisos administrativos.");
      validateClientSchedule(adminEdit.fecha, adminEdit.horario);

      const { db } = getFirebaseServices();
      const appointmentRef = doc(db, "turnos", appointment.id);
      const replacementRef = doc(collection(db, "turnos"));
      const oldSlotRef = doc(db, "turnosOcupados", `${appointment.fecha}_${appointment.horario}`);
      const newSlotRef = doc(db, "turnosOcupados", `${adminEdit.fecha}_${adminEdit.horario}`);
      const pendingRef = doc(db, "userTurnosPendientes", appointment.pacienteUid);
      const previousData = Object.fromEntries(
        Object.entries(appointment).filter(([key]) => key !== "id" && key !== "actualizadoEn"),
      ) as Omit<Appointment, "id">;
      const replacementData = {
        ...previousData,
        fecha: adminEdit.fecha,
        horario: adminEdit.horario,
        inicio: getAppointmentStart(adminEdit.fecha, adminEdit.horario),
        estado: "pendiente" as const,
        creadoEn: serverTimestamp(),
      };

      await runTransaction(db, async (transaction) => {
        const [adminSnapshot, appointmentSnapshot, pendingSnapshot, newSlotSnapshot] = await Promise.all([
          transaction.get(doc(db, "admins", user.uid)),
          transaction.get(appointmentRef),
          transaction.get(pendingRef),
          transaction.get(newSlotRef),
        ]);
        const oldSlotSnapshot = await transaction.get(oldSlotRef);
        if (!adminSnapshot.exists() || adminSnapshot.data().activo !== true) {
          throw bookingError("permission-denied", "No tenés permisos administrativos.");
        }
        if (!appointmentSnapshot.exists()
          || appointmentSnapshot.data().estado !== "pendiente"
          || !pendingSnapshot.exists()
          || pendingSnapshot.data().turnoId !== appointment.id) {
          throw bookingError("failed-precondition", "No se encontró el turno pendiente actual.");
        }
        if (newSlotSnapshot.exists()) {
          throw bookingError("already-exists", "Ese horario ya está ocupado. Elegí otro.");
        }
        if (appointment.fecha === adminEdit.fecha && appointment.horario === adminEdit.horario) {
          throw bookingError("invalid-argument", "Elegí un horario distinto al actual.");
        }

        transaction.update(appointmentRef, { estado: "cancelado", actualizadoEn: serverTimestamp() });
        if (oldSlotSnapshot.exists()) transaction.delete(oldSlotRef);
        transaction.set(replacementRef, replacementData);
        transaction.set(newSlotRef, slotRecord(replacementData, replacementRef.id));
        transaction.set(pendingRef, pendingRecord(replacementData, replacementRef.id, appointment.pacienteUid));
      });
      setAdminEdit(null);
      await loadAdminAppointments();
      if (user.uid === appointment.pacienteUid) await loadMyAppointments(user.uid);
      if (formData.fecha === appointment.fecha || formData.fecha === adminEdit.fecha) await loadAvailability();
      setAdminStatus("Turno reprogramado correctamente.");
    } catch (error) {
      console.error("Error al reprogramar turno:", error);
      setAdminStatus(getFirestoreErrorMessage(error, "adminAction"));
    }
  }

  return (
    <>
      <header className="site-header">
        <a className="brand" href="#inicio" aria-label="Ir al inicio">
          <span className="brand-mark">SC</span>
          <span>Sonrisa Clara</span>
        </a>

        <nav className="main-nav" aria-label="Navegacion principal">
          <a href="#servicios">Servicios</a>
          <a href="#turnos">Turnos</a>
          {user && <a href="#misTurnos">Mis turnos</a>}
          {isAdmin && <a href="#adminPanel">Administracion</a>}
          <a href="#privacidad">Privacidad</a>
          <a href="#contacto">Contacto</a>
        </nav>
      </header>

      <main>
        <section className="hero" id="inicio">
          <div className="hero-content">
            <p className="eyebrow">Consultorio odontologico</p>
            <h1>Reserva tu turno en pocos pasos</h1>
            <p className="hero-copy">
              Atencion profesional para controles, limpiezas, blanqueamientos y urgencias odontologicas.
            </p>
            <a className="primary-link" href="#turnos">Sacar turno</a>
          </div>
        </section>

        <section className="services-section" id="servicios" aria-labelledby="servicios-titulo">
          <div className="section-heading">
            <p className="eyebrow">Tratamientos</p>
            <h2 id="servicios-titulo">Servicios principales</h2>
          </div>

          <div className="services-grid">
            <article className="service-card">
              <h3>Control odontologico</h3>
              <p>Revision general, diagnostico inicial y recomendaciones de cuidado.</p>
            </article>
            <article className="service-card">
              <h3>Limpieza dental</h3>
              <p>Profilaxis profesional para mantener en buen estado dientes y encias.</p>
            </article>
            <article className="service-card">
              <h3>Estetica dental</h3>
              <p>Opciones de blanqueamiento y restauraciones para mejorar tu sonrisa.</p>
            </article>
          </div>
        </section>

        <section className="appointment-section" id="turnos" aria-labelledby="turnos-titulo">
          <div className="appointment-copy">
            <p className="eyebrow">Turnos online</p>
            <h2 id="turnos-titulo">Elegir fecha y horario</h2>
            <p>Inicia sesion con Google para ver horarios disponibles y reservar tu turno de lunes a viernes.</p>
            <div className="auth-panel">
              <p>{authStatus}</p>
              <div className="auth-actions">
                {!user ? (
                  <button className="secondary-button" type="button" onClick={handleLogin}>Ingresar con Google</button>
                ) : (
                  <button className="secondary-button" type="button" onClick={handleLogout}>Cerrar sesion</button>
                )}
              </div>
            </div>
          </div>

          <form className="appointment-form" onSubmit={handleSubmit}>
            <label htmlFor="patientName">
              Nombre y apellido
              <input
                id="patientName"
                type="text"
                autoComplete="name"
                placeholder="Ej: Ana Perez"
                required
                disabled={!user}
                value={formData.nombre}
                onChange={(event) => setFormData((current) => ({ ...current, nombre: event.target.value }))}
              />
            </label>

            <label htmlFor="patientPhone">
              Telefono
              <input
                id="patientPhone"
                type="tel"
                autoComplete="tel"
                placeholder="Ej: 11 2345 6789"
                required
                disabled={!user}
                value={formData.telefono}
                onChange={(event) => setFormData((current) => ({ ...current, telefono: event.target.value }))}
              />
            </label>

            <label htmlFor="appointmentDate">
              Fecha
              <input
                id="appointmentDate"
                type="date"
                required
                min={todayInputValue}
                disabled={!user}
                value={formData.fecha}
                onChange={(event) => setFormData((current) => ({ ...current, fecha: event.target.value, horario: "" }))}
              />
            </label>

            <p className="availability-status">{availabilityStatus}</p>
            {editingAppointment && (
              <div className="form-status is-success" role="status">
                Modificando el turno del {editingAppointment.fecha} a las {editingAppointment.horario}. Sigue vigente hasta confirmar el nuevo horario.
                <button
                  className="table-action"
                  type="button"
                  onClick={() => {
                    setEditingAppointment(null);
                    setFormData({ nombre: "", telefono: "", fecha: "", horario: "", aceptaPrivacidad: false });
                    setStatusMessage({ text: "Modificación cancelada. Tu turno actual sigue vigente." });
                  }}
                >
                  Dejar como está
                </button>
              </div>
            )}

            <label htmlFor="appointmentTime">
              Horario
              <select
                id="appointmentTime"
                required
                disabled={!user || isCheckingAvailability}
                value={formData.horario}
                onChange={(event) => setFormData((current) => ({ ...current, horario: event.target.value }))}
              >
                <option value="">Seleccionar horario</option>
                {timeSlots.map((slot) => {
                  const isOccupied = occupiedTimes.has(slot);
                  const isPast = formData.fecha === getClinicDateKey() && slot <= getClinicTimeKey();
                  return (
                    <option key={slot} value={slot} disabled={isOccupied || isPast}>
                      {isOccupied ? `${slot} - No disponible` : isPast ? `${slot} - Ya pasó` : slot}
                    </option>
                  );
                })}
              </select>
            </label>

            <label className="privacy-consent" htmlFor="privacyConsent">
              <input
                id="privacyConsent"
                type="checkbox"
                required
                disabled={!user}
                checked={formData.aceptaPrivacidad}
                onChange={(event) => setFormData((current) => ({ ...current, aceptaPrivacidad: event.target.checked }))}
              />
              Acepto que mis datos se usen para gestionar este turno.
            </label>

            <button type="submit" disabled={!user || isSubmitting || isCheckingAvailability}>
              {isSubmitting ? "Guardando..." : editingAppointment ? "Confirmar modificación" : "Confirmar turno"}
            </button>
            <p className={`form-status ${statusMessage.type ? `is-${statusMessage.type}` : ""}`} role="status" aria-live="polite">
              {statusMessage.text}
            </p>
          </form>
        </section>

        {user && (
          <section className="my-appointments-section" id="misTurnos" aria-labelledby="mis-turnos-titulo">
            <div className="section-heading">
              <p className="eyebrow">Paciente</p>
              <h2 id="mis-turnos-titulo">Mis turnos</h2>
            </div>
            <p className="section-note">Podes cancelar un turno pendiente o elegir un nuevo horario; el actual sigue vigente hasta que confirmes el cambio.</p>
            <div className="appointments-table-wrap">
              <table className="appointments-table">
                <thead>
                  <tr>
                    <th>Fecha</th>
                    <th>Horario</th>
                    <th>Estado</th>
                    <th>Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {myAppointments.length ? (
                    myAppointments.map((appointment) => (
                      <tr key={appointment.id}>
                        <td>{appointment.fecha}</td>
                        <td>{appointment.horario}</td>
                        <td><StatusBadge status={appointment.estado} /></td>
                        <td>
                          <div className="table-actions">
                            <button
                              className="table-action"
                              type="button"
                              disabled={appointment.estado !== "pendiente"}
                              onClick={() => cancelOwnAppointment(appointment, true)}
                            >
                              Modificar
                            </button>
                            <button
                              className="table-action danger"
                              type="button"
                              disabled={appointment.estado !== "pendiente"}
                              onClick={() => cancelOwnAppointment(appointment, false)}
                            >
                              Cancelar
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr><td colSpan={4}>Todavia no tenes turnos registrados.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
            <p className="form-status" role="status" aria-live="polite">{myAppointmentsStatus}</p>
          </section>
        )}

        {isAdmin && (
          <section className="admin-section" id="adminPanel" aria-labelledby="admin-titulo">
            <div className="section-heading">
              <p className="eyebrow">Administracion</p>
              <h2 id="admin-titulo">Turnos reservados</h2>
            </div>
            <p className="section-note">Podes marcar turnos como atendidos, cancelarlos o reprogramarlos sin perder la reserva si el nuevo horario no está disponible.</p>
            <div className="admin-toolbar">
              <label className="admin-filter" htmlFor="adminDateFilter">
                Filtrar por fecha
                <input
                  id="adminDateFilter"
                  type="date"
                  value={adminDateFilter}
                  onChange={(event) => setAdminDateFilter(event.target.value)}
                />
              </label>
              <button className="secondary-button" type="button" onClick={() => setAdminDateFilter("")}>Ver todos</button>
              <button className="secondary-button" type="button" onClick={() => loadAdminAppointments()}>Actualizar turnos</button>
              <p className="form-status" role="status" aria-live="polite">{adminStatus}</p>
            </div>
            <div className="appointments-table-wrap">
              <table className="appointments-table">
                <thead>
                  <tr>
                    <th>Fecha</th>
                    <th>Horario</th>
                    <th>Paciente</th>
                    <th>Telefono</th>
                    <th>Estado</th>
                    <th>Acciones</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredAdminAppointments.length ? (
                    filteredAdminAppointments.map((appointment) => (
                      <tr key={appointment.id}>
                        <td>{appointment.fecha}</td>
                        <td>{appointment.horario}</td>
                        <td>{appointment.nombre}</td>
                        <td>{appointment.telefono}</td>
                        <td><StatusBadge status={appointment.estado} /></td>
                        <td>
                          <div className="table-actions">
                            <button
                              className="table-action"
                              type="button"
                              disabled={appointment.estado === "atendido" || appointment.estado === "cancelado"}
                              onClick={() => handleAdminAction(appointment, "attended")}
                            >
                              Atendido
                            </button>
                            {appointment.estado === "pendiente" && (
                              adminEdit?.turnoId === appointment.id ? (
                                <>
                                  <input aria-label="Nueva fecha" type="date" min={todayInputValue} value={adminEdit.fecha}
                                    onChange={(event) => setAdminEdit({ ...adminEdit, fecha: event.target.value })} />
                                  <select aria-label="Nuevo horario" value={adminEdit.horario}
                                    onChange={(event) => setAdminEdit({ ...adminEdit, horario: event.target.value })}>
                                    <option value="">Horario</option>
                                    {timeSlots.map((slot) => <option key={slot} value={slot}>{slot}</option>)}
                                  </select>
                                  <button className="table-action" type="button" disabled={!adminEdit.fecha || !adminEdit.horario}
                                    onClick={() => void handleAdminReschedule(appointment)}>Guardar</button>
                                  <button className="table-action" type="button" onClick={() => setAdminEdit(null)}>Cerrar</button>
                                </>
                              ) : (
                                <button className="table-action" type="button"
                                  onClick={() => setAdminEdit({ turnoId: appointment.id, fecha: "", horario: "" })}>Reprogramar</button>
                              )
                            )}
                            <button
                              className="table-action danger"
                              type="button"
                              disabled={appointment.estado === "atendido" || appointment.estado === "cancelado"}
                              onClick={() => handleAdminAction(appointment, "cancel")}
                            >
                              Cancelar
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr><td colSpan={6}>No hay turnos para mostrar.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}

        <PrivacySection />

        <section className="contact-section" id="contacto" aria-labelledby="contacto-titulo">
          <div>
            <p className="eyebrow">Contacto</p>
            <h2 id="contacto-titulo">Estamos en Buenos Aires</h2>
          </div>
          <p>Av. Salud Dental 1234 - Lunes a viernes de 9:00 a 18:00 - contacto@sonrisaclara.com</p>
        </section>
      </main>

      <footer className="site-footer">
        <p>Sonrisa Clara Consultorio Odontologico</p>
      </footer>
    </>
  );
}

function StatusBadge({ status }: { status: AppointmentStatus }) {
  const labels = {
    pendiente: "Pendiente",
    atendido: "Atendido",
    cancelado: "Cancelado",
  };

  return <span className={`status-badge status-${status}`}>{labels[status] || "Sin estado"}</span>;
}

function PrivacySection() {
  return (
    <section className="privacy-section" id="privacidad" aria-labelledby="privacidad-titulo">
      <div className="section-heading">
        <p className="eyebrow">Privacidad</p>
        <h2 id="privacidad-titulo">Politica de privacidad</h2>
      </div>
      <div className="privacy-grid">
        <article>
          <h3>Datos que guardamos</h3>
          <p>Nombre, telefono, email de la cuenta de Google, fecha y horario del turno.</p>
        </article>
        <article>
          <h3>Para que se usan</h3>
          <p>Se usan solamente para gestionar la reserva, identificar al paciente y contactar ante cambios del turno.</p>
        </article>
        <article>
          <h3>Quien puede verlos</h3>
          <p>Solo el personal administrativo autorizado puede ver los datos completos. Los pacientes solo ven horarios no disponibles.</p>
        </article>
        <article>
          <h3>Seguridad</h3>
          <p>El acceso se protege con inicio de sesion de Google, reglas de Firestore y App Check cuando esta activado.</p>
        </article>
      </div>
    </section>
  );
}

function getAuthErrorMessage(error: unknown) {
  const code = getErrorCode(error);
  const messages: Record<string, string> = {
    "popup-closed-by-user": "Se cerro la ventana de Google antes de completar el ingreso.",
    "popup-blocked": "El navegador bloqueo la ventana de Google. Permiti ventanas emergentes para este sitio.",
    "unauthorized-domain": "Este dominio no esta autorizado en Firebase Authentication.",
  };

  return messages[code] || "No se pudo iniciar sesion. Intentalo nuevamente.";
}

function getFirestoreErrorMessage(error: unknown, context: string) {
  const code = getErrorCode(error);

  if (code === "already-exists" || code === "failed-precondition" || code === "invalid-argument") {
    if (typeof error === "object" && error !== null && "message" in error) {
      return String((error as { message?: unknown }).message || "No se pudo completar la operación.");
    }
  }

  if (code === "permission-denied") {
    const messages: Record<string, string> = {
      appointment: "Firebase no autorizó guardar el turno. No se reservó; actualizá la página y probá de nuevo.",
      availability: "No se pudo mostrar la disponibilidad. Inicia sesion nuevamente o revisa la configuracion de App Check.",
      admin: "No tenes permisos administrativos para ver los turnos.",
      adminAction: "No tenes permisos para modificar este turno.",
      myAppointments: "No se pudieron cargar tus turnos. Volve a iniciar sesion.",
      patientAction: "No se pudo cancelar el turno. Verifica que siga pendiente.",
    };

    return messages[context] || "No tenes permiso para realizar esta accion.";
  }

  if (code === "unavailable") {
    return "No hay conexion con Firebase en este momento. Proba de nuevo en unos minutos.";
  }

  return "Ocurrio un problema. Proba nuevamente.";
}

function getErrorCode(error: unknown) {
  if (typeof error === "object" && error !== null && "code" in error) {
    return String((error as { code?: unknown }).code).split("/").pop() || "";
  }

  return "";
}

type AppointmentWriteData = {
  fecha: string;
  horario: string;
  inicio: Timestamp;
  pacienteUid: string;
};

function getAppointmentStart(fecha: string, horario: string) {
  return Timestamp.fromDate(new Date(`${fecha}T${horario}:00-03:00`));
}

function validateClientSchedule(fecha: string, horario: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || !timeSlots.includes(horario)) {
    throw bookingError("invalid-argument", "Elegí una fecha y un horario válidos.");
  }

  const parsedDate = new Date(`${fecha}T12:00:00Z`);
  if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== fecha) {
    throw bookingError("invalid-argument", "La fecha seleccionada no es válida.");
  }
  if (fecha < getClinicDateKey()) {
    throw bookingError("failed-precondition", "La fecha del turno no puede ser anterior a hoy.");
  }

  const weekday = parsedDate.getUTCDay();
  if (weekday === 0 || weekday === 6) {
    throw bookingError("failed-precondition", "El consultorio atiende de lunes a viernes.");
  }
  if (fecha === getClinicDateKey() && horario <= getClinicTimeKey()) {
    throw bookingError("failed-precondition", "Ese horario ya pasó. Elegí uno más tarde.");
  }
}

function slotRecord(appointment: AppointmentWriteData, turnoId: string) {
  return {
    fecha: appointment.fecha,
    horario: appointment.horario,
    inicio: appointment.inicio,
    turnoId,
    pacienteUid: appointment.pacienteUid,
    creadoEn: serverTimestamp(),
  };
}

function pendingRecord(appointment: AppointmentWriteData, turnoId: string, uid: string) {
  return {
    turnoId,
    fecha: appointment.fecha,
    horario: appointment.horario,
    inicio: appointment.inicio,
    pacienteUid: uid,
    creadoEn: serverTimestamp(),
  };
}

function bookingError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function getClinicDateKey() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((item) => item.type === type)?.value || "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function getClinicTimeKey() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((item) => item.type === type)?.value || "00";
  return `${part("hour")}:${part("minute")}`;
}
