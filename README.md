# Policetatic: E-Beat Management System
- server.js + public/: API and supervisor web dashboard (Node.js)
- PostgreSQL database
- mobile/: officer phone app (Expo / React Native)

## Server and database
Install Docker Desktop, then run `docker compose up --build`.
Open http://localhost:3000. The first-run SUP001 password is printed in the log.
Add officers from the dashboard.

## Phone app (try it)
In mobile/: `npm install`, then `npx expo start`. Scan the QR code with Expo Go.
Server address in the app: http://YOUR-COMPUTER-IP:3000 (same Wi-Fi).

## Phone app (APK)
In mobile/: `npx eas-cli build -p android --profile preview` (free Expo account needed).
An installed APK needs an HTTPS server address, e.g. from `npx cloudflared tunnel --url http://localhost:3000`.

## Tests
`npm install`, then set TEST_DATABASE_URL to an empty database (it gets wiped) and run `npm test`.

## Before real use
Change the database password, use HTTPS, and back up the database and data/secret.key.
Logins reset when the server restarts. Not included: photo attachments, audit log, push notifications.
