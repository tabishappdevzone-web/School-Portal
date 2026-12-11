# Staging server — School Portal

A single Linux server that runs the same Docker images as production, behind HTTPS, with the
demo schools loaded. Use it for school demos, UAT (`uat-checklist.md`) and provider sandbox tests.

## What it runs

`deploy/docker-compose.prod.yml` plus `deploy/docker-compose.staging.yml`:

| Container | Purpose |
|---|---|
| caddy | HTTPS on ports 80/443; gets and renews the Let's Encrypt certificate (`deploy/Caddyfile`) |
| web | nginx with the built portal; `/api` proxied to the API (not reachable from outside) |
| api ×2, worker | the NestJS API and the scheduler / message dispatch |
| db | PostgreSQL 16 (data in the `dbdata` volume) |
| clamav | malware scan for uploads |
| backup | nightly encrypted backup, monthly restore test |
| migrate, seed | one-shot tools (`run --rm`) |

## Server

- Ubuntu 24.04, **4 GB RAM minimum** (8 GB if load tests are run here), 2 vCPU, 40 GB disk.
  ClamAV alone uses about 1.5–2 GB; the setup script adds 2 GB swap.
- Any provider works (Hetzner, DigitalOcean, Contabo, …). Pick a region close to Pakistan
  where possible; production data residency is decided separately (NFR-SEC-15).
- Create the server with an **SSH key**, not a password.

## First setup

1. **DNS:** add an `A` record for the staging name (e.g. `staging.example.com`) pointing at the
   server's IPv4 address. Wait until `nslookup staging.example.com` returns that address.
   For the marketing website, also point `example.com` and `www.example.com` at the same address.
2. **Prepare the server** (from your computer, Git Bash):
   ```bash
   scp deploy/staging/server-setup.sh root@SERVER_IP:/root/
   ssh root@SERVER_IP 'bash /root/server-setup.sh'
   ```
   Installs Docker, firewall (22/80/443 only), swap, automatic security updates, key-only SSH.
3. **Send the code once and create the settings file on the server:**
   ```bash
   git archive --format=tar HEAD | ssh root@SERVER_IP 'mkdir -p /opt/school-portal && tar -x -C /opt/school-portal'
   ssh root@SERVER_IP 'bash /opt/school-portal/deploy/staging/make-env.sh staging.example.com example.com'
   ```
   The second name (optional) serves the marketing website from `website/` — home page,
   `privacy.html` and `terms.html` — with `www.` redirecting to it. Leave it out to skip the
   website; to add it later, set `SITE_DOMAIN=example.com` in `.env.production` and deploy again.
   The secrets are generated on the server. Copy `ENCRYPTION_KEY` and `BACKUP_KEY` from
   `/opt/school-portal/deploy/.env.production` into a password manager.
4. **Build, migrate, load the demo schools and start:**
   ```bash
   bash deploy/staging/deploy.sh root@SERVER_IP --seed
   ```
   The first build takes 5–10 minutes. Then open `https://staging.example.com`.

## Updating

Commit, then:

```bash
bash deploy/staging/deploy.sh root@SERVER_IP
```

Only the committed code is sent. Migrations run on every deploy; data is kept.

## Checks after a deploy

- `https://staging.example.com/api/v1/health/ready` → every check `ok`.
- Sign in as a demo School Admin and as `superadmin@schoolportal.pk`, school code `platform` (Super Admin panel).
- Platform → Operations shows the scheduler heartbeat and backup age.
- Upload a file (Books & notes) to confirm ClamAV is up.

## Demo data — important

The seed creates the four demo schools with the **published demo password** from the README.
That is fine for demos, but anyone who reads the README can sign in to those accounts.

- Never put a real school's students, parents or fees on a server that still has the demo
  accounts. For a pilot school's real data, use a separate server (or wipe this one: see below)
  and create the school from the Super Admin panel.
- Messages stay in the outbox (development providers) until a school's providers are set in
  Messaging & integrations; online payments use the test gateway.

## Starting again (wipes all staging data)

```bash
ssh root@SERVER_IP
cd /opt/school-portal/deploy
docker compose -f docker-compose.prod.yml -f docker-compose.staging.yml --env-file .env.production down -v
```

`-v` deletes the database, uploads, backups **and** the HTTPS certificate volume. Then run
`deploy.sh … --seed` again. (Let's Encrypt allows only a few new certificates per week for the same
name, so avoid doing this many times in a row.)

## Useful commands (on the server, in `/opt/school-portal/deploy`)

```bash
C="docker compose -f docker-compose.prod.yml -f docker-compose.staging.yml --env-file .env.production"
$C ps                       # what is running
$C logs -f --tail=100 api   # API log (JSON)
$C logs caddy               # certificate problems show here
$C restart api worker
$C run --rm backup node scripts/backup.mjs   # backup now
```

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Browser shows a certificate error | DNS not pointing at the server yet, or port 80 blocked. Check `$C logs caddy`. |
| API keeps restarting | Read `$C logs api`: the API refuses to start with weak or missing settings (`productionProblems`). |
| Uploads fail with "scanner unavailable" | ClamAV still downloading its virus database after the first start (a few minutes), or the server is out of memory. |
| Out of memory / very slow | Use a 4 GB+ server; check `free -h`. |
