# Consultorio odontologico

Aplicacion Next.js con Firebase Authentication, Cloud Firestore y Cloud Functions.

## Desarrollo local

1. Copia `.env.local.example` como `.env.local` y completa las variables `NEXT_PUBLIC_FIREBASE_*`.
2. Instala las dependencias desde la raiz con `npm ci`.
3. Inicia la aplicacion con `npm run dev`.

## Colecciones de Firestore

- `turnos`: historial de turnos. Cada reserva nueva usa un ID automatico; el documento conserva sus datos aunque se cancele.
- `turnosOcupados`: disponibilidad por fecha y horario. Su ID es `AAAA-MM-DD_HH:MM`.
- `userTurnosPendientes`: un turno pendiente por UID, apuntando al ID automatico del documento en `turnos`.
- `admins`: documentos cuyos IDs son UIDs de Firebase Authentication y contienen `activo: true` para habilitar el panel administrativo.

El panel administrativo puede marcar un turno como atendido, cancelarlo o reprogramarlo mediante una Cloud Function autenticada; la reserva nueva y la liberación del horario anterior se realizan en una transacción.

El navegador puede leer solo los turnos propios, disponibilidad sin datos personales y el documento admin propio. Las escrituras de turnos se hacen con funciones autenticadas; las reglas bloquean escrituras directas desde el cliente. Las funciones validan fecha de Buenos Aires, dias laborables, horarios permitidos, disponibilidad y un unico turno pendiente, y aplican cada cambio en una transaccion.

## Configurar y desplegar Firebase

1. Instala Firebase CLI y autentica la cuenta que administra el proyecto: `npm install -g firebase-tools` y `firebase login`.
2. Desde esta carpeta, vincula el proyecto correcto con `firebase use --add`. No guardamos un ID de proyecto en el repositorio.
3. En Firebase Authentication, habilita Google y autoriza el dominio de la aplicacion.
4. Confirma que el proyecto tenga Cloud Firestore creado y que la cuenta administrativa tenga un documento `admins/{UID}` con `activo: true`.
5. Desde la raiz, instala las dependencias de Functions con `npm ci --prefix functions`.
6. Guarda las credenciales requeridas por los triggers de notificaciones con `firebase functions:secrets:set BREVO_API_KEY`, `firebase functions:secrets:set TWILIO_ACCOUNT_SID` y `firebase functions:secrets:set TWILIO_AUTH_TOKEN`. El CLI te pedira cada valor sin guardarlo en el repositorio.
7. Copia `functions/.env.example` a `functions/.env.<project-id>` (reemplaza `<project-id>` por el ID usado en `firebase use --add`) y completa `MAIL_FROM_EMAIL`, `MAIL_FROM_NAME` y `TWILIO_WHATSAPP_FROM`. Deja vacias ahi las credenciales secretas configuradas en el paso anterior.
8. Despliega las reglas y funciones juntas: `firebase deploy --only firestore:rules,functions`.
9. En Vercel, configura las variables `NEXT_PUBLIC_FIREBASE_*` de `.env.local.example` con los valores de la aplicacion web de Firebase y despliega la rama actual.

Cloud Functions requiere un proyecto con facturacion habilitada (plan Blaze). Las claves de Brevo y Twilio se cargan en Secret Manager; las direcciones de origen no son secretas y van en el archivo de entorno local, que esta ignorado por Git. No agregues valores reales al repositorio.

## Migracion de turnos existentes

Las reservas nuevas usan IDs automaticos. Los documentos existentes con IDs `AAAA-MM-DD_HH:MM` se pueden conservar. Antes de desplegar las nuevas reglas, verifica que cada turno pendiente tenga su documento en `userTurnosPendientes/{UID}` y su ocupacion en `turnosOcupados/{AAAA-MM-DD_HH:MM}`, apuntando al mismo UID, turno, fecha y horario. La nueva funcion de cancelar/modificar/atender libera la ocupacion con ese ID fecha-horario; no renombres ni borres historiales existentes.

Las reglas niegan todas las escrituras desde el cliente, asi que las operaciones de turnos dejaran de funcionar si se publican reglas nuevas antes de desplegar las funciones. Despliega ambos componentes en el mismo paso con el comando indicado arriba.
