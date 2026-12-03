# NOIR Date Planner

A small, shareable date invitation and planner for Dar es Salaam.

## Run locally on Windows

Install Node.js 22.13 or newer and double-click `start.bat`. It uses the bundled `database.sqlite`, applies any needed schema updates without removing existing plans, starts the main app at `http://localhost:3000` and the admin portal at `http://localhost:3001/admin`, and opens both in your browser once the servers are ready. Both local addresses use the same app process and database. If dependencies are missing, the launcher installs them. Set `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and `ADMIN_SESSION_SECRET` in your private `.env` file to keep local admin credentials across restarts. If the password is blank, the app generates a temporary one and prints it in the terminal. Local development listens only on this computer; production requires a password of at least 12 characters and listens on all interfaces.

Keep `.env` private and never commit it. The optional `DATABASE_PATH` setting selects another SQLite file; by default the app uses `database.sqlite` in the project folder.

For production, set `NODE_ENV=production`, `PUBLIC_BASE_URL` to the public HTTPS address, and all three admin settings. Production does not generate admin credentials. Set `DATABASE_PATH` to a durable mounted path, back up the SQLite file, and run only one app instance; SQLite is not intended for multiple app instances sharing ephemeral storage.

Never put database credentials, admin passwords, session secrets, or SendGrid API keys in source files or commit them to Git. If a credential was previously committed, rotate it.

## Run with Docker

Install Docker Engine with Docker Compose v2. Copy `.env.example` to `.env`, then set `ADMIN_EMAIL`, an `ADMIN_PASSWORD` of at least 12 characters, a random `ADMIN_SESSION_SECRET` of at least 32 characters, and `PUBLIC_BASE_URL`. Add SendGrid settings there if email is enabled. Do not pass secrets as Docker build arguments or bake `.env` into the image.

```powershell
Copy-Item .env.example .env
docker compose up --build -d
docker compose ps
docker compose logs -f app
```

Open `http://localhost:3000`; the admin portal is at `/admin`. The image runs as a non-root user, excludes `.env` and `database.sqlite` from its build context, and stores the live SQLite database in the persistent `noir-data` volume. `docker compose down` preserves that volume. Do not use `docker compose down -v` unless you intend to delete the database. Set `PUBLIC_BASE_URL` to the final HTTPS URL when deploying behind a hosting provider or reverse proxy.

## Database backups

Create a consistent SQLite snapshot with `npm run backup`. By default it writes a timestamped file under the ignored `backups` folder. You can provide an explicit destination:

```powershell
npm run backup -- C:\secure-backups\noir-date-planner.sqlite
```

For Docker, create a snapshot inside the container and copy it to the host:

```powershell
$stamp = Get-Date -Format yyyyMMdd-HHmmss
docker compose exec app node scripts/backup-database.js "/tmp/noir-$stamp.sqlite"
docker compose cp "app:/tmp/noir-$stamp.sqlite" ".\backups\noir-$stamp.sqlite"
```

Copy backups to encrypted storage outside the host/volume and periodically test restoring one. A backup stored only beside the live database is not disaster recovery.

## Deploying on Render

Create a Web Service from the GitHub repository, use `npm ci` as the build command and `npm start` as the start command. The start script reads `.env` locally if present but also works when Render provides configuration only as environment variables. Render supplies `PORT`; the app binds to it.

Set these in the Render service's environment settings:

- `NODE_ENV=production`
- `PUBLIC_BASE_URL` to the deployed HTTPS URL
- `ADMIN_EMAIL`, `ADMIN_PASSWORD` (at least 12 characters), and a random `ADMIN_SESSION_SECRET` (at least 32 characters)
- `SENDGRID_API_KEY` and `SENDGRID_FROM_EMAIL` after creating the key and verifying the sender in SendGrid
- Optional Twilio settings (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`) for purchaser SMS, plus the `REUSE_PAYMENT_*` values for replacement-link payment instructions

SQLite needs persistent storage on Render. Attach a persistent disk, set `DATABASE_PATH` to a file on its mount path, and run a single app instance. Without that disk, redeploys or restarts may lose database changes. Keep all credentials in Render's environment settings, not in GitHub.

## SendGrid email

Email is optional for local use. To enable it, create a SendGrid API key in the SendGrid Console under **Settings → API Keys**, then set `SENDGRID_API_KEY` and `SENDGRID_FROM_EMAIL` in your private local `.env` file (or in your hosting provider's secret/environment settings for deployment). Verify the sender address in SendGrid first; for reliable production delivery, authenticate a domain you own and use an address on that domain. Optional settings are `SENDGRID_FROM_NAME`, `SENDGRID_REPLY_TO`, and `ADMIN_NOTIFICATION_EMAIL`.

The purchaser is emailed when the date is confirmed. To also send an SMS, configure `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM_NUMBER`; enter the purchaser's phone when creating a plan. The phone is optional, and Tanzanian local numbers are normalized to `+255` format. SMS is skipped with a logged warning unless Twilio is configured.

Replacement invitation payments are reviewed manually. The default instructions are TSh 2,000 via Vodacom M-Pesa to 0753058298 (MAGRETH MAPINDA); these can be changed with `REUSE_PAYMENT_AMOUNT_TZS`, `REUSE_PAYMENT_PROVIDER`, `REUSE_PAYMENT_NUMBER`, and `REUSE_PAYMENT_NAME`. A purchaser submits a transaction screenshot from the status page. Verify the transfer in the mobile-money account before approving it in Admin → Responses. Approval issues a replacement invitation and emails it to the purchaser; the original results remain available. Payment screenshots are private to the admin and deleted after approval or rejection. No payment is charged automatically.

Public TSh 1,000 invitation purchases also require manual verification of the entered M-Pesa or NMB transaction reference. The plan remains disabled until an admin approves the payment in Admin → Responses. A rejected payment reference does not enable the invitation.

Domain verification is configured in SendGrid and your DNS provider; the exact SPF/DKIM records are generated for your account, so they cannot be safely guessed in this app. Publish those records, add a DMARC policy, and keep the From domain aligned. Email provider acceptance does not guarantee inbox placement.

- [SendGrid domain authentication](https://www.twilio.com/docs/sendgrid/ui/account-and-settings/how-to-set-up-domain-authentication)
- [SendGrid Node.js email setup](https://www.twilio.com/docs/sendgrid/for-developers/sending-email/quickstart-nodejs)
- [Google email sender guidelines](https://support.google.com/mail/answer/81126)

The admin dashboard reports whether SendGrid accepted an email, not whether the recipient's mail provider put it in the inbox.

## Invitation link activity and privacy

The dashboard counts invitation page opens and client-status link visits separately, and shows approximate counts of distinct networks seen for each link in the last 30 days. Each page load is counted, so repeat opens count again; email-security scanners may also open invitation links automatically. After the recipient answers, a third distinct network accessing the invitation within 30 days pauses that invitation link and requests manual payment review for a replacement. The purchaser's status/results link and the original answers remain available; the plan and answer data are never automatically deleted.

To estimate link reuse, the app temporarily stores a keyed HMAC of the visitor's IP address, scoped separately to each plan and link type. It does not store raw IP addresses, device IDs, or browser fingerprints; these keyed hashes are purged at startup, during daily cleanup, and when links are accessed, once they are older than 30 days. Network counts are not device or person counts: shared Wi-Fi, mobile network changes, VPNs, and link-scanning services can make them inaccurate. A paused link is a review signal, not proof that the recipient shared it. A visitor may choose a name to personalize the invitation.

If the visitor allows browser location access, the app stores that GPS latitude, longitude, and accuracy in the date plan so an authorized purchaser/admin can view it. The app never guesses location without the browser prompt. Deleting an individual plan or using the admin reset action removes its plan and tracking data; ordinary link-access cleanup removes only the 30-day IP hashes.

Purchaser phone numbers are optional and used only for the configured date-confirmation SMS. Twilio receives the phone number and notification text when SMS is enabled.
