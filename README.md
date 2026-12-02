# Consultorio odontologico

Aplicacion Next.js con Firebase Authentication y Cloud Firestore. Las reservas, cancelaciones y reprogramaciones se guardan desde el navegador mediante transacciones de Firestore protegidas por reglas. El flujo de turnos no requiere Cloud Functions ni activar el plan Blaze.

## Desarrollo local

1. Copia `.env.local.example` como `.env.local` y completa las variables `NEXT_PUBLIC_FIREBASE_*`.
2. Instala las dependencias desde la raiz con `npm ci`.
3. Inicia la aplicacion con `npm run dev`.

## Colecciones de Firestore

- `turnos`: historial de turnos. Cada reserva usa un ID automatico y guarda fecha, horario, hora de inicio, datos de contacto, consentimiento, UID y estado.
- `turnosOcupados`: bloqueos por fecha y horario, identificados como `AAAA-MM-DD_HH:MM`.
- `userTurnosPendientes`: indice con el unico turno pendiente permitido por UID.
- `admins`: documentos cuyos IDs son UIDs de Firebase Authentication y contienen `activo: true` para habilitar el panel administrativo.

Las transacciones escriben el turno, el bloqueo del horario y el indice pendiente como una sola operacion atomica. Las reglas validan la identidad, la fecha futura en hora de Buenos Aires, dias laborables, horarios habilitados, consentimiento, propiedad del turno y consistencia entre esos documentos. La regla de creacion de un bloqueo impide que dos pacientes reserven el mismo horario.

Los pacientes solo pueden leer sus propios turnos y los horarios ocupados. El personal administrativo activo puede leer y gestionar todos los turnos. Las reglas bloquean las escrituras incompletas o fuera de una transaccion.

## Configuracion y despliegue

1. En Firebase Authentication, habilita Google y autoriza el dominio de la aplicacion.
2. Confirma que Cloud Firestore exista y que la cuenta administradora tenga un documento `admins/{UID}` con `activo: true`.
3. Configura en Vercel las variables `NEXT_PUBLIC_FIREBASE_*` de `.env.local.example` con los valores de la aplicacion web de Firebase.
4. Publica las reglas desde la raiz con `firebase deploy --only firestore:rules --project <project-id>`.
5. Despliega la rama configurada como predeterminada para publicar el frontend.

El envio de confirmaciones por correo y WhatsApp sigue siendo opcional y usa Cloud Functions. Firebase exige el plan Blaze para desplegar esas notificaciones; no son necesarias para reservar, cancelar o reprogramar turnos.

## Turnos existentes

Los documentos existentes con IDs automaticos y los documentos historicos con IDs `AAAA-MM-DD_HH:MM` se pueden leer. Los bloqueos viejos pueden conservarse porque las reglas de disponibilidad consultan fecha y horario. No borres documentos historicos al publicar cambios.
