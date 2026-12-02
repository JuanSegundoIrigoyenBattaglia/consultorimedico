# Consultorio odontologico

Sitio web con Next.js, Firebase Authentication, Firestore y Cloud Functions.

## Desarrollo local

1. Copia `.env.local.example` como `.env.local` y completa las variables `NEXT_PUBLIC_FIREBASE_*`.
2. Instala dependencias con `npm ci`.
3. Ejecuta `npm run dev`.

## Firebase

El proyecto Firebase usado por produccion es `consultoriomedico-65cb8`. La configuracion versionada incluye las reglas de Firestore (`firestore.rules`) y el origen de Functions (`functions/`).

Colecciones:

- `turnos`: historial de reservas y estados.
- `turnosOcupados`: bloqueos de horario vinculados a un turno.
- `userTurnosPendientes`: puntero al unico turno pendiente de cada paciente.
- `admins`: acceso administrativo, con UID de Auth como ID y `activo: true`.

Luego de autenticar Firebase CLI, instala Functions con `npm ci --prefix functions`. Configura los secretos antes del primer deploy:

```sh
firebase functions:secrets:set BREVO_API_KEY --project consultoriomedico-65cb8
firebase functions:secrets:set TWILIO_ACCOUNT_SID --project consultoriomedico-65cb8
firebase functions:secrets:set TWILIO_AUTH_TOKEN --project consultoriomedico-65cb8
firebase functions:secrets:set TWILIO_WHATSAPP_FROM --project consultoriomedico-65cb8
```

Configura `MAIL_FROM_EMAIL` y `MAIL_FROM_NAME` en `functions/.env.consultoriomedico-65cb8` si habilitas Brevo. Despliega las reglas y funciones con:

```sh
firebase deploy --only firestore:rules,functions --project consultoriomedico-65cb8
```

El frontend se despliega en Vercel cuando GitHub está conectado; las reglas y Cloud Functions requieren el deploy de Firebase anterior.
