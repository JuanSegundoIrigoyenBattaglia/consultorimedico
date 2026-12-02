const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

initializeApp();

const db = getFirestore();
const timeSlots = [
  "09:00", "09:30", "10:00", "10:30", "11:00", "11:30",
  "15:00", "15:30", "16:00", "16:30", "17:00", "17:30",
];
const clinicTimeZone = "America/Argentina/Buenos_Aires";
const privacyPolicyVersion = "2026-12-02";
const brevoApiKey = defineSecret("BREVO_API_KEY");
const twilioAccountSid = defineSecret("TWILIO_ACCOUNT_SID");
const twilioAuthToken = defineSecret("TWILIO_AUTH_TOKEN");

exports.reservarTurno = onCall(async (request) => {
  const uid = requireUser(request);
  const appointment = validateAppointment(request.data);
  const appointmentRef = db.collection("turnos").doc();
  const slotRef = db.collection("turnosOcupados").doc(`${appointment.fecha}_${appointment.horario}`);
  const pendingRef = db.collection("userTurnosPendientes").doc(uid);

  await db.runTransaction(async (transaction) => {
    const [slotSnapshot, pendingSnapshot] = await Promise.all([
      transaction.get(slotRef),
      transaction.get(pendingRef),
    ]);

    if (slotSnapshot.exists) {
      throw new HttpsError("already-exists", "Ese horario ya está reservado.");
    }
    if (pendingSnapshot.exists) {
      throw new HttpsError("failed-precondition", "Ya tenés un turno pendiente.");
    }

    const data = appointmentRecord(appointment, request.auth);
    transaction.create(slotRef, slotRecord(appointment));
    transaction.create(appointmentRef, data);
    transaction.create(pendingRef, pendingRecord(appointmentRef.id, appointment, uid));
  });

  return { id: appointmentRef.id };
});

exports.modificarTurno = onCall(async (request) => {
  const uid = requireUser(request);
  const { turnoId } = request.data || {};
  if (typeof turnoId !== "string" || !turnoId) {
    throw new HttpsError("invalid-argument", "Falta el turno que querés modificar.");
  }

  const appointment = validateAppointment(request.data);
  const oldAppointmentRef = db.collection("turnos").doc(turnoId);
  const newAppointmentRef = db.collection("turnos").doc();
  const pendingRef = db.collection("userTurnosPendientes").doc(uid);
  const newSlotRef = db.collection("turnosOcupados").doc(`${appointment.fecha}_${appointment.horario}`);

  await db.runTransaction(async (transaction) => {
    const [oldSnapshot, pendingSnapshot, newSlotSnapshot] = await Promise.all([
      transaction.get(oldAppointmentRef),
      transaction.get(pendingRef),
      transaction.get(newSlotRef),
    ]);

    if (!oldSnapshot.exists || oldSnapshot.data().pacienteUid !== uid || oldSnapshot.data().estado !== "pendiente") {
      throw new HttpsError("failed-precondition", "El turno anterior ya no está pendiente.");
    }
    if (!pendingSnapshot.exists || pendingSnapshot.data().turnoId !== turnoId) {
      throw new HttpsError("failed-precondition", "No se encontró tu turno pendiente actual.");
    }
    if (oldSnapshot.data().fecha === appointment.fecha && oldSnapshot.data().horario === appointment.horario) {
      throw new HttpsError("invalid-argument", "Elegí un horario distinto al actual.");
    }
    if (newSlotSnapshot.exists) {
      throw new HttpsError("already-exists", "Ese horario ya está reservado. Elegí otro.");
    }

    const oldSlotRef = db.collection("turnosOcupados").doc(`${oldSnapshot.data().fecha}_${oldSnapshot.data().horario}`);
    transaction.update(oldAppointmentRef, { estado: "cancelado", actualizadoEn: FieldValue.serverTimestamp() });
    transaction.delete(oldSlotRef);
    transaction.create(newSlotRef, slotRecord(appointment));
    transaction.create(newAppointmentRef, appointmentRecord(appointment, request.auth));
    transaction.set(pendingRef, pendingRecord(newAppointmentRef.id, appointment, uid));
  });

  return { id: newAppointmentRef.id };
});

exports.cancelarTurno = onCall(async (request) => {
  const uid = requireUser(request);
  const turnoId = request.data && request.data.turnoId;
  if (typeof turnoId !== "string" || !turnoId) {
    throw new HttpsError("invalid-argument", "Falta el turno que querés cancelar.");
  }

  await changeAppointmentStatus(turnoId, uid, "cancelado", false);
  return { ok: true };
});

exports.gestionarTurno = onCall(async (request) => {
  const uid = requireUser(request);
  const { turnoId, action } = request.data || {};
  if (typeof turnoId !== "string" || !turnoId || !["attended", "cancel"].includes(action)) {
    throw new HttpsError("invalid-argument", "La acción solicitada no es válida.");
  }

  await changeAppointmentStatus(turnoId, null, action === "cancel" ? "cancelado" : "atendido", true, uid);
  return { ok: true };
});

exports.reprogramarTurnoAdmin = onCall(async (request) => {
  const adminUid = requireUser(request);
  const { turnoId } = request.data || {};
  if (typeof turnoId !== "string" || !turnoId) {
    throw new HttpsError("invalid-argument", "Falta el turno que querés reprogramar.");
  }

  const schedule = validateSchedule(request.data);
  const appointmentRef = db.collection("turnos").doc(turnoId);
  const replacementRef = db.collection("turnos").doc();
  const adminRef = db.collection("admins").doc(adminUid);

  await db.runTransaction(async (transaction) => {
    const [adminSnapshot, appointmentSnapshot] = await Promise.all([
      transaction.get(adminRef),
      transaction.get(appointmentRef),
    ]);
    if (!adminSnapshot.exists || adminSnapshot.data().activo !== true) {
      throw new HttpsError("permission-denied", "No tenés permisos administrativos.");
    }
    if (!appointmentSnapshot.exists || appointmentSnapshot.data().estado !== "pendiente") {
      throw new HttpsError("failed-precondition", "El turno ya no está pendiente.");
    }

    const old = appointmentSnapshot.data();
    const pendingRef = db.collection("userTurnosPendientes").doc(old.pacienteUid);
    const newSlotRef = db.collection("turnosOcupados").doc(`${schedule.fecha}_${schedule.horario}`);
    const [pendingSnapshot, newSlotSnapshot] = await Promise.all([
      transaction.get(pendingRef),
      transaction.get(newSlotRef),
    ]);
    if (!pendingSnapshot.exists || pendingSnapshot.data().turnoId !== turnoId) {
      throw new HttpsError("failed-precondition", "No se encontró el turno pendiente actual.");
    }
    if (old.fecha === schedule.fecha && old.horario === schedule.horario) {
      throw new HttpsError("invalid-argument", "Elegí un horario distinto al actual.");
    }
    if (newSlotSnapshot.exists) {
      throw new HttpsError("already-exists", "Ese horario ya está reservado. Elegí otro.");
    }

    const replacement = { ...old, ...schedule, estado: "pendiente", creadoEn: FieldValue.serverTimestamp() };
    delete replacement.actualizadoEn;
    transaction.update(appointmentRef, { estado: "cancelado", actualizadoEn: FieldValue.serverTimestamp() });
    transaction.delete(db.collection("turnosOcupados").doc(`${old.fecha}_${old.horario}`));
    transaction.create(newSlotRef, slotRecord(schedule));
    transaction.create(replacementRef, replacement);
    transaction.set(pendingRef, pendingRecord(replacementRef.id, schedule, old.pacienteUid));
  });

  return { id: replacementRef.id };
});

async function changeAppointmentStatus(turnoId, ownerUid, status, isAdmin, adminUid = null) {
  const appointmentRef = db.collection("turnos").doc(turnoId);
  await db.runTransaction(async (transaction) => {
    const reads = [transaction.get(appointmentRef)];
    if (adminUid) reads.push(transaction.get(db.collection("admins").doc(adminUid)));
    const snapshots = await Promise.all(reads);
    const appointmentSnapshot = snapshots[0];
    if (adminUid && (!snapshots[1].exists || snapshots[1].data().activo !== true)) {
      throw new HttpsError("permission-denied", "No tenés permisos administrativos.");
    }
    if (!appointmentSnapshot.exists) {
      throw new HttpsError("not-found", "No se encontró el turno.");
    }

    const appointment = appointmentSnapshot.data();
    if ((!isAdmin && appointment.pacienteUid !== ownerUid) || appointment.estado !== "pendiente") {
      throw new HttpsError("failed-precondition", "El turno ya no está pendiente o no te pertenece.");
    }

    const slotRef = db.collection("turnosOcupados").doc(`${appointment.fecha}_${appointment.horario}`);
    const pendingRef = db.collection("userTurnosPendientes").doc(appointment.pacienteUid);
    const pendingSnapshot = await transaction.get(pendingRef);
    transaction.update(appointmentRef, { estado: status, actualizadoEn: FieldValue.serverTimestamp() });
    transaction.delete(slotRef);
    if (pendingSnapshot.exists && pendingSnapshot.data().turnoId === turnoId) {
      transaction.delete(pendingRef);
    }
  });
}

function requireUser(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Iniciá sesión para continuar.");
  }
  return request.auth.uid;
}

function validateAppointment(data) {
  const appointment = data || {};
  const nombre = typeof appointment.nombre === "string" ? appointment.nombre.trim() : "";
  const telefono = typeof appointment.telefono === "string" ? appointment.telefono.trim() : "";
  if (!nombre || nombre.length > 120 || !telefono || telefono.length > 40 || appointment.aceptaPrivacidad !== true) {
    throw new HttpsError("invalid-argument", "Completá los datos requeridos y aceptá la política de privacidad.");
  }
  return { nombre, telefono, ...validateSchedule(appointment), aceptaPrivacidad: true };
}

function validateSchedule(data) {
  const fecha = data && data.fecha;
  const horario = data && data.horario;
  if (typeof fecha !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(fecha) || !isValidCalendarDate(fecha)) {
    throw new HttpsError("invalid-argument", "La fecha no es válida.");
  }
  if (!timeSlots.includes(horario)) {
    throw new HttpsError("invalid-argument", "El horario no está disponible para reservas.");
  }

  const today = clinicDateKey();
  if (fecha < today) {
    throw new HttpsError("failed-precondition", "La fecha del turno no puede ser anterior a hoy.");
  }
  const weekday = new Date(`${fecha}T12:00:00Z`).getUTCDay();
  if (weekday === 0 || weekday === 6) {
    throw new HttpsError("failed-precondition", "El consultorio atiende de lunes a viernes.");
  }
  if (fecha === today && horario <= clinicTimeKey()) {
    throw new HttpsError("failed-precondition", "Ese horario ya pasó.");
  }

  return { fecha, horario };
}

function isValidCalendarDate(value) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function clinicDateKey() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: clinicTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type) => parts.find((item) => item.type === type).value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function clinicTimeKey() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: clinicTimeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const part = (type) => parts.find((item) => item.type === type).value;
  return `${part("hour")}:${part("minute")}`;
}

function appointmentRecord(appointment, auth) {
  return {
    ...appointment,
    pacienteEmail: auth.token.email || "",
    pacienteUid: auth.uid,
    estado: "pendiente",
    creadoEn: FieldValue.serverTimestamp(),
    aceptaPrivacidadVersion: privacyPolicyVersion,
    consentimientoEn: FieldValue.serverTimestamp(),
  };
}

function slotRecord(appointment) {
  return { fecha: appointment.fecha, horario: appointment.horario, creadoEn: FieldValue.serverTimestamp() };
}

function pendingRecord(turnoId, appointment, uid) {
  return { turnoId, fecha: appointment.fecha, horario: appointment.horario, pacienteUid: uid, creadoEn: FieldValue.serverTimestamp() };
}

exports.enviarConfirmacionTurno = onDocumentCreated({
  document: "turnos/{turnoId}",
  retry: true,
  secrets: [brevoApiKey, twilioAccountSid, twilioAuthToken],
}, async (event) => {
  const appointment = event.data.data();
  if (appointment.estado !== "pendiente") return;

  await notifyAppointment({
    turnoId: event.params.turnoId,
    notificationType: "reserva",
    appointment,
    subject: "Solicitud de turno recibida",
    message: `Recibimos tu solicitud para el ${appointment.fecha} a las ${appointment.horario}. El consultorio se pondrá en contacto para confirmar los detalles.`,
  });
});

exports.enviarCancelacionTurno = onDocumentUpdated({
  document: "turnos/{turnoId}",
  retry: true,
  secrets: [brevoApiKey, twilioAccountSid, twilioAuthToken],
}, async (event) => {
  const before = event.data.before.data();
  const after = event.data.after.data();
  if (before.estado === after.estado || after.estado !== "cancelado") return;

  await notifyAppointment({
    turnoId: event.params.turnoId,
    notificationType: "cancelacion",
    appointment: after,
    subject: "Turno cancelado",
    message: `Tu turno del ${after.fecha} a las ${after.horario} fue cancelado.`,
  });
});

async function notifyAppointment({ turnoId, notificationType, appointment, subject, message }) {
  const deliveryRef = db.collection("notificacionesTurnos").doc(`${turnoId}_${notificationType}`);
  const deliverySnapshot = await deliveryRef.get();
  const deliveredChannels = deliverySnapshot.exists ? deliverySnapshot.data().channels || {} : {};
  const tasks = [];
  let configuredChannels = 0;
  if (brevoApiKey.value() && appointment.pacienteEmail) {
    configuredChannels += 1;
    if (deliveredChannels.email !== "sent") {
    tasks.push({ channel: "email", promise: sendEmail({ appointment, subject, message }) });
    }
  }
  if (twilioAccountSid.value() && twilioAuthToken.value() && process.env.TWILIO_WHATSAPP_FROM && appointment.telefono) {
    configuredChannels += 1;
    if (deliveredChannels.whatsapp !== "sent" && normalizeWhatsAppNumber(appointment.telefono)) {
    tasks.push({ channel: "whatsapp", promise: sendWhatsApp({ appointment, message }) });
    } else if (deliveredChannels.whatsapp !== "sent") {
      logger.warn("No se envió WhatsApp porque el teléfono no tiene un formato argentino válido.");
    }
  }
  if (!configuredChannels) {
    logger.warn("No hay proveedor de notificaciones configurado.");
    return;
  }
  if (!tasks.length) return;

  const results = await Promise.allSettled(tasks.map((task) => task.promise));
  let failedCount = 0;
  const channelStatuses = {};
  results.forEach((result, index) => {
    const channel = tasks[index].channel;
    channelStatuses[channel] = result.status === "fulfilled" ? "sent" : "failed";
    if (result.status === "rejected") {
      failedCount += 1;
      logger.error("Falló el envío de una notificación de turno.", {
        turnoId,
        channel,
        error: result.reason instanceof Error && /^(BREVO|TWILIO)_HTTP_\d{3}$/.test(result.reason.message)
          ? result.reason.message
          : "PROVIDER_REQUEST_FAILED",
      });
    }
  });
  await deliveryRef.set({ channels: channelStatuses, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
  if (failedCount) throw new Error("NOTIFICATION_DELIVERY_FAILED");
}

async function sendEmail({ appointment, subject, message }) {
  const fromEmail = process.env.MAIL_FROM_EMAIL;
  const fromName = process.env.MAIL_FROM_NAME || "Consultorio odontologico";
  if (!fromEmail) {
    logger.warn("Falta MAIL_FROM_EMAIL para enviar email.");
    return;
  }

  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": brevoApiKey.value(), "content-type": "application/json" },
    body: JSON.stringify({
      sender: { email: fromEmail, name: fromName },
      to: [{ email: appointment.pacienteEmail, name: appointment.nombre }],
      subject,
      htmlContent: `<p>Hola ${escapeHtml(appointment.nombre)},</p><p>${escapeHtml(message)}</p><p>Consultorio odontologico</p>`,
    }),
  });
  if (!response.ok) {
    throw new Error(`BREVO_HTTP_${response.status}`);
  }
}

async function sendWhatsApp({ appointment, message }) {
  const accountSid = twilioAccountSid.value();
  const authToken = twilioAuthToken.value();
  const from = process.env.TWILIO_WHATSAPP_FROM;
  const to = normalizeWhatsAppNumber(appointment.telefono);
  if (!to) {
    logger.warn("No se envió WhatsApp porque el teléfono no tiene un formato argentino válido.");
    return;
  }

  const form = new URLSearchParams({ From: from, To: `whatsapp:${to}`, Body: message });
  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: form,
  });
  if (!response.ok) {
    throw new Error(`TWILIO_HTTP_${response.status}`);
  }
}

function normalizeWhatsAppNumber(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return "";

  if (digits.startsWith("54")) {
    digits = digits.slice(2);
    if (digits.startsWith("9")) digits = digits.slice(1);
  } else if (digits.startsWith("0")) {
    digits = digits.slice(1);
  }

  // Formato local: característica + 15 + número (por ejemplo, 11 15 2345 6789).
  digits = digits.replace(/^(\d{2,4})15(\d{6,8})$/, "$1$2");
  if (digits.length !== 10) return "";
  return `+549${digits}`;
}

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
