const { onDocumentCreated, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { logger } = require("firebase-functions");
const admin = require("firebase-admin");

admin.initializeApp();

const notificationSecrets = [
  "BREVO_API_KEY",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_WHATSAPP_FROM"
];

exports.enviarConfirmacionTurno = onDocumentCreated({
  document: "turnos/{turnoId}",
  retry: true,
  secrets: notificationSecrets
}, async (event) => {
  const appointment = event.data.data();

  if (appointment.estado !== "pendiente") return;

  await notifyAppointment({
    appointment,
    subject: "Reserva de turno",
    message: `Tu turno quedo reservado para el ${appointment.fecha} a las ${appointment.horario}.`
  });
});

exports.enviarCancelacionTurno = onDocumentUpdated({
  document: "turnos/{turnoId}",
  retry: true,
  secrets: notificationSecrets
}, async (event) => {
  const before = event.data.before.data();
  const after = event.data.after.data();

  if (before.estado === after.estado || after.estado !== "cancelado") {
    return;
  }

  await notifyAppointment({
    appointment: after,
    subject: "Turno cancelado",
    message: `Tu turno del ${after.fecha} a las ${after.horario} fue cancelado.`
  });
});

async function notifyAppointment({ appointment, subject, message }) {
  const tasks = [];

  if (process.env.BREVO_API_KEY && appointment.pacienteEmail) {
    tasks.push(sendEmail({ appointment, subject, message }));
  }

  if (
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    process.env.TWILIO_WHATSAPP_FROM &&
    appointment.telefono
  ) {
    tasks.push(sendWhatsApp({ appointment, message }));
  }

  if (!tasks.length) {
    logger.warn("No hay proveedor de notificaciones configurado.");
    return;
  }

  const results = await Promise.allSettled(tasks);
  const failures = results.filter((result) => result.status === "rejected").length;
  if (failures) {
    logger.error("Fallaron envios de notificaciones.", { failures, total: tasks.length });
    throw new Error("NOTIFICATION_DELIVERY_FAILED");
  }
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
    headers: {
      "api-key": process.env.BREVO_API_KEY,
      "content-type": "application/json"
    },
    body: JSON.stringify({
      sender: { email: fromEmail, name: fromName },
      to: [{ email: appointment.pacienteEmail, name: appointment.nombre }],
      subject,
      htmlContent: `
        <p>Hola ${escapeHtml(appointment.nombre)},</p>
        <p>${escapeHtml(message)}</p>
        <p>Consultorio odontologico</p>
      `
    })
  });

  if (!response.ok) {
    logger.error("No se pudo enviar email.", {
      status: response.status
    });
    throw new Error("EMAIL_PROVIDER_REJECTED");
  }
}

async function sendWhatsApp({ appointment, message }) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_WHATSAPP_FROM;
  const to = normalizeWhatsAppNumber(appointment.telefono);

  if (!to) {
    logger.warn("Telefono no valido para WhatsApp.");
    return;
  }

  const form = new URLSearchParams({
    From: from,
    To: `whatsapp:${to}`,
    Body: message
  });

  const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded"
    },
    body: form
  });

  if (!response.ok) {
    logger.error("No se pudo enviar WhatsApp.", {
      status: response.status
    });
    throw new Error("WHATSAPP_PROVIDER_REJECTED");
  }
}

function normalizeWhatsAppNumber(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (!digits) return "";

  if (digits.startsWith("549") && digits.length === 13) return `+${digits}`;

  digits = digits.replace(/^54/, "");
  digits = digits.replace(/^0/, "");
  // Locally dialed Buenos Aires mobiles commonly include 0 + 11 + 15.
  digits = digits.replace(/^(11)15(?=\d{8}$)/, "$1");

  if (/^\d{10}$/.test(digits)) {
    return `+549${digits}`;
  }

  return "";
}

function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
