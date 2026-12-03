# Deploying iTicket

Target: one Ubuntu 24.04 server running Node 24, PostgreSQL 16 or newer, nginx and systemd. Replace `iticket.example.com` and every `YOUR_PASSWORD` placeholder. Passwords go in files with mode 600, never on a command line.

## 1. Server setup

1. Install `postgresql nginx` from apt. Install Node 24 from the official tarball and verify its published checksum.
2. Create the service user and folders:
   ```bash
   sudo useradd --system --home /opt/iticket --shell /usr/sbin/nologin iticket
   sudo mkdir -p /opt/iticket /etc/iticket /var/backups/iticket
   sudo chown iticket:iticket /var/backups/iticket
   ```
3. Create the database role and database. Type the password at the `\password` prompt so it is not stored in shell history:
   ```bash
   sudo -u postgres psql -c "CREATE ROLE iticket_app LOGIN"
   sudo -u postgres psql -c "\password iticket_app"
   sudo -u postgres psql -c "CREATE DATABASE iticket OWNER iticket_app"
   ```
4. Put the same password in `/etc/iticket/db.password` with an editor, then:
   ```bash
   sudo chown iticket:iticket /etc/iticket/db.password && sudo chmod 600 /etc/iticket/db.password
   ```

## 2. Install the app

1. Copy the repository to `/opt/iticket`, then install pinned dependencies:
   ```bash
   cd /opt/iticket/backend && sudo -u iticket npm ci --omit=dev --ignore-scripts
   ```
2. `sudo install -o root -g iticket -m 640 /opt/iticket/deploy/iticket.env.example /etc/iticket/iticket.env` and edit it.
3. Apply the schema (safe to re-run; each migration commits together with its record):
   ```bash
   sudo -u iticket bash -c 'set -a; . /etc/iticket/iticket.env; set +a; cd /opt/iticket/backend && node src/migrate.js'
   ```
4. Create the first company and owner. Write the owner password to a file (mode 600) first:
   ```bash
   sudo -u iticket bash -c 'set -a; . /etc/iticket/iticket.env; set +a; cd /opt/iticket/backend && node scripts/create-company.js "Company name" "Owner name" owner@example.com /etc/iticket/owner.password'
   sudo shred -u /etc/iticket/owner.password
   ```
   After this the owner signs in at `https://iticket.example.com/owner` and uses the **Setup** tab to add buses (and print seat QR codes), stops, routes, fares and staff. Set `PUBLIC_BASE_URL` in `iticket.env` first so printed QR codes carry the right address.
5. Start the service:
   ```bash
   sudo cp /opt/iticket/deploy/iticket.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now iticket
   ```

## 3. HTTPS with nginx

1. Get a certificate for the domain (certbot or your CA).
2. `sudo cp /opt/iticket/deploy/nginx-iticket.conf /etc/nginx/conf.d/iticket.conf`, edit the domain, then `sudo nginx -t && sudo systemctl reload nginx`.
3. Check: `curl https://iticket.example.com/health` returns `{"ok":true}`.

The app trusts `X-Forwarded-For` only because nginx overwrites it. Do not expose port 3000 to the network.

## 4. Backups

1. Create `/etc/iticket/pgpass` (owner `iticket`, mode 600) with one line: `127.0.0.1:5432:iticket:iticket_app:YOUR_PASSWORD`.
2. Add to the `iticket` user's crontab (`sudo -u iticket crontab -e`):
   ```
   15 2 * * * PGHOST=127.0.0.1 PGUSER=iticket_app PGDATABASE=iticket PGPASSFILE=/etc/iticket/pgpass /opt/iticket/deploy/backup.sh
   ```
3. Copy `/var/backups/iticket` to another machine. Practise a restore (`pg_restore -d <new db> file.dump`) before you need it.

## 5. Updating

Copy the new code, run `npm ci --omit=dev --ignore-scripts`, run the migration command from step 2.3, then `sudo systemctl restart iticket`. Name the rollback before each update: the previous code plus the latest backup.

## 6. Android release build

1. Create the signing key once, on a trusted machine. `keytool` prompts for the passwords:
   ```bash
   keytool -genkey -v -keystore iticket-release.jks -keyalg RSA -keysize 2048 -validity 10000 -alias iticket
   ```
2. Store the keystore and its passwords in Vaultwarden. Losing the key means existing phones can never receive an update.
3. Create `conductor_app/android/key.properties` (git-ignored):
   ```
   storeFile=C:/path/to/iticket-release.jks
   storePassword=YOUR_PASSWORD
   keyAlias=iticket
   keyPassword=YOUR_PASSWORD
   ```
4. Build, pointing at the live server (must be HTTPS):
   ```bash
   cd conductor_app && flutter build apk --release --dart-define=API_BASE=https://iticket.example.com
   ```
   The APK is `build/app/outputs/flutter-apk/app-release.apk`. Without `key.properties` the build refuses to run.

## Before go-live (Eswatini)

- Fares: confirm with the Road Transportation Board which fares operators may set or change. Test fares in this repository are illustrative.
- Personal data: passenger names, phone numbers and bus GPS history are personal data. Check retention, consent notices and access rules against the Data Protection Act, 2022.
- Mobile money and card payments need their own provider agreements before they are added.

## Test data on a development machine

Never on the live server. `backend/scripts/demo-data.js` builds a small test company in an empty database: an owner, a conductor and a driver, four stops, one route with six made-up fares (not the approved tariff), and bus DEMO 001 with its crew. The passwords are random and go to a file you name; they are never printed.

1. Create an empty database and apply the schema (set `PGUSER`, `PGDATABASE` and `PGPASSFILE` or `PGPASSWORD_FILE` for your local Postgres; the password stays in a file, never on the command line):
   ```bash
   cd backend && node src/migrate.js
   ```
2. Create the test company. The file must not exist yet:
   ```bash
   node scripts/demo-data.js ~/iticket-test-logins.txt
   ```
3. Start the server (`PORT=3100 node src/server.js`) and sign in with the addresses and passwords in that file: the owner at `/owner`, the conductor at `/conductor`.
4. When finished, stop the server, drop the database and delete the file. To start again, make a new empty database and a new file.

The script refuses to run with `NODE_ENV=production`, and refuses a database that already holds the test company.

## New companies, approvals and suspensions

Bus owners register themselves at `/register`. A new company is **pending** and its owner cannot sign in until you approve it. Run these on the server, as for the migrations above (the environment file supplies the database settings):

```bash
sudo -u iticket bash -c 'set -a; . /etc/iticket/iticket.env; set +a; cd /opt/iticket/backend && node scripts/company-status.js list'
sudo -u iticket bash -c 'set -a; . /etc/iticket/iticket.env; set +a; cd /opt/iticket/backend && node scripts/company-status.js approve 7'
```

Before approving, phone the owner on the number they gave and ask to see their operating permit. `suspend <id>` signs the whole company out at once and stops its public seat pages; `reactivate <id>` turns it back on. Registration is limited to 5 attempts per hour per address.

Each company only ever sees its own buses, staff, routes, fares, tickets and payments. Stop names, routes and fares are per company, so two companies can both have a "Mbabane" stop without affecting each other.

## Owners: co-owners and forgotten passwords

An owner can add co-owners (partners or managers) and deactivate them under **Setup, Company, Owners**. A co-owner can do everything the owner can. Nobody can deactivate themselves, and a company always keeps at least one active owner.

If an owner is locked out, reset their password from the server. Write the new password to a file (mode 600) with an editor first, then:

```bash
sudo -u iticket bash -c 'set -a; . /etc/iticket/iticket.env; set +a; cd /opt/iticket/backend && node scripts/reset-owner-password.js owner@example.com /etc/iticket/reset.password'
sudo shred -u /etc/iticket/reset.password
```

The owner is signed out everywhere. Confirm who is asking by phone before you reset anything, give the new password in person, and ask them to change it under Setup, Company. The script only works on owner and admin accounts; an owner resets staff passwords in Setup, Staff.
