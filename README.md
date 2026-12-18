# Policetatic: E-Beat Management System

Officers check in, file activity reports (with photos and voice notes), receive beats and tasks, and send an SOS. Supervisors see everything live on a dashboard with a map, charts and exports.

- `server.js`, `lib/`: Node.js API and live updates (PostgreSQL, one dependency each for push and PDF)
- `public/`: web app for officers and supervisors (installable PWA, English / हिन्दी / ગુજરાતી, light and dark)
- `mobile/`: officer phone app (Expo / React Native)
- `i18n/`: translations shared by web and phone app

## Run it

```
cp .env.example .env        # set DB_PASSWORD (and see the notes inside)
docker compose up --build
```

Open http://localhost:3000. The first-run admin login `SUP001` and its password are printed once in the log (`docker compose logs server`). Add officers from the dashboard.

## What it does

| Area | Features |
|---|---|
| Officers | Check in/out, reports with up to 5 photos or voice notes, tasks with due dates and priority, SOS, duty route pings every minute while the page or app is open, works offline and sends when back online |
| Supervisors | Live map (officers, SOS, routes, zones, reports), charts, beat zones with geofence alerts, task assignment (priority, due, repeating, zone), filters, CSV and PDF export, SOS alarm sound, browser and phone push notifications |
| Admins | Everything above for all stations, plus stations, supervisor/admin accounts, role and station changes, audit log |
| Safety | Reports, locations and attachments are encrypted in the database (AES-256-GCM); logins are rate limited per badge and address; sessions live in the database; security headers and cross-site request checks on every response |

Roles: **officer**, **supervisor** (sees only their own station), **admin** (sees all). Supervisors cannot reach other stations' data, including photos.

## Settings (environment)

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | PostgreSQL connection |
| `ENCRYPTION_KEY` | 64 hex characters. If unset, a key file is created in `data/` |
| `APP_TZ` | Time zone for "today" in filters and charts (default `Asia/Kolkata`) |
| `TRUST_PROXY`, `COOKIE_SECURE` | Set to `1` behind an HTTPS proxy so cookies are `Secure` and client addresses are read from `X-Forwarded-For` |
| `VAPID_SUBJECT` | Contact address for browser push |
| `PING_RETENTION_DAYS` | How long duty route points are kept (default 90) |
| `PUSH=off` | Disable push (used in tests) |

## Operations

- **Back up both the database and the encryption key.** `./scripts/backup.sh` saves both. Without the key every report is unreadable.
- **Forgot the admin password?** `docker compose exec server node scripts/reset-password.js SUP001`
- **Upgrading** from the first version is automatic: timestamps are converted, the first supervisor becomes the admin, and old passwords keep working.
- Put it behind HTTPS (for example Caddy or Cloudflare Tunnel) before real use. Browsers only allow location, camera, push and installation on HTTPS.

## Phone app

In `mobile/`: `npm install`, then `npx expo start` and scan the QR code with Expo Go. Server address in the app: `http://YOUR-COMPUTER-IP:3000` on the same Wi-Fi.

APK: `npx eas-cli build -p android --profile preview` (free Expo account). An installed APK needs an HTTPS server address.

Push notifications on the phone need an EAS project: run `npx eas-cli init` and the project id is added to `app.json`. Without it the app works but receives no push.

After changing `i18n/*.json`, run `npm run sync-i18n` in `mobile/`.

## Tests

```
npm install
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/ebeat_test npm test   # the database is wiped
npm run test:mobile
```

CI runs both on every push (`.github/workflows/ci.yml`).

## Known limits

- Duty route pings are sent only while the web page or app is open and in the foreground; true background tracking needs extra native setup.
- PDF export uses a Latin-only font, so Hindi or Gujarati report text prints as `?`. CSV keeps all scripts.
- Server error messages are in English; the interface around them is translated.
- Voice notes are recorded on the web version only.
