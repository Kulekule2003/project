# EdTech Deployment Guide

## Environment separation

Use separate credentials and databases for:

| Environment | PostgreSQL | Email | Gemini | Frontend origin |
|---|---|---|---|---|
| Local | `edtech_test` or personal database | local adapter | optional mock/local | `http://127.0.0.1:5173` |
| Automated test | disposable PostgreSQL database | local adapter | provider mocks | test server origin |
| Staging | dedicated staging database | staging SMTP | staging key | staging HTTPS origin |
| Production | dedicated production database | production SMTP | approved key | production HTTPS origin |

Never share production credentials with development or tests.

## Container runtime

The repository provides:

- `Dockerfile.backend`
- `Dockerfile.frontend`
- `.dockerignore`
- `nginx.conf`
- `nginx-https.conf.example` (optional TLS-terminating Nginx template)
- `docker-compose.yml`

Docker/Compose must be available on the deployment host.
The backend image installs Node production dependencies and Python
`faster-whisper` dependencies in an isolated virtual environment. Video
processing is always on in this prototype.

Required Compose environment variables:

- `POSTGRES_PASSWORD`
- `AZURE_STORAGE_ACCOUNT_URL`
- `AZURE_STORAGE_CONTAINER`
- `EMAIL_FROM`, `SMTP_EMAIL_HOST`, `SMTP_EMAIL_USER`, and `SMTP_EMAIL_PASS`
  (required by the production Compose setup)

Production media uses a private Azure Blob container. Create the container
before deployment, keep anonymous access disabled, and grant the backend
workload identity `Storage Blob Data Contributor` plus the storage-account
`Storage Blob Delegator` permission required to issue short-lived read SAS
URLs. `DefaultAzureCredential` uses the hosting platform's managed/workload
identity; a service principal may instead be supplied through the deployment
secret manager using `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, and
`AZURE_CLIENT_SECRET`. Never put those values in a committed Compose file.

The one-shot `migrate` service waits for PostgreSQL, applies schema migrations,
checks the private media container, and imports legacy local media before the
backend becomes healthy. It shares the existing backend data volume only to
read legacy uploads. Local source files are retained after import until an
operator approves their disposal. For a manual migration, set
`MEDIA_STORAGE_PROVIDER=azure`, the Azure account/container variables, and
`DATABASE_URL`, then run `npm run db:migrate:media` from `backend/`.

Local development defaults to private local-disk storage. Production rejects
local-disk storage. Learner video playback is authenticated and proxied through
the API by default; `?signed=1` requests a five-minute, read-only Azure SAS
redirect after the same server-side lesson-enrolment check.

`SMTP_EMAIL_PORT` defaults to 587. Set `SMTP_EMAIL_SECURE=true` for implicit
TLS, commonly on port 465; port 587 uses SMTP STARTTLS.

Compose constructs the backend `DATABASE_URL` internally. For direct
development migration commands, set `DATABASE_URL` explicitly. `FRONTEND_ORIGIN`
and `GEMINI_API_KEY` may be supplied when needed; `PLATFORM_BOOTSTRAP_TOKEN`
is only for controlled initial provisioning and does not replace session-based
authentication. Never store real values in the repository.

Configure all SMTP values and a real, non-local `EMAIL_FROM` in the deployment
secret/configuration environment. Production does not permit local email
simulation; STARTTLS is required when implicit SMTP TLS is not selected. The
application validates configuration at startup; no provider connection or
delivery is claimed until an operator verifies it.

## Free hosting on Render and Neon

`render.yaml` describes one free Render web service that serves both the
website and the API, so sessions stay on one origin. The database is a free
Neon Postgres. Free Render services block outgoing SMTP, so email goes through
Brevo's HTTP API (`EMAIL_DELIVERY_MODE=brevo`). The learner site can play
Cloudflare R2 videos through a public HTTPS custom domain or R2 public URL; it
does not need R2 access keys because uploads are done in the Cloudflare
dashboard. Set `CLOUDFLARE_R2_PUBLIC_BASE_URL` on the Render service to that
base URL, without a trailing path such as `/videos`.

For lesson videos, upload the contents of the workspace `r2-video-upload/`
folder under the `videos/` prefix in bucket `yigatech`. Keep the lesson and
language subfolders. For example, the English introduction video key becomes
`videos/intro computer fundamentals/eng/tech-trail-one.mp4`. Add a lesson media
record with `role: "video"`, the matching language code, and that exact key;
mark it approved. Supported folder to app language codes are `eng` → `en`,
`lug` → `lg`, `ach` → `ach`, and `nyn` → `nyn`. The platform admin media API
accepts these records at `POST /api/v1/lessons/:lessonId/media`; include
`contentType: "video/mp4"` and `approved: true`. The lesson must already exist
and be published, and the request requires a platform admin session.

Example request body:

```json
{
  "role": "video",
  "language": "en",
  "storageKey": "videos/intro computer fundamentals/eng/tech-trail-one.mp4",
  "mediaType": "video/mp4",
  "contentType": "video/mp4",
  "approved": true
}
```

Subtitle and transcript files for the same lesson/language live in
`backend/content/video-assets/`. When the corresponding approved R2 video key
uses the `videos/<lesson-folder>/<language-folder>/<file>.mp4` layout, the
learner subtitles route finds the matching GitHub-hosted SRT file and converts
it to WebVTT for playback. Source metadata files are excluded because they
contain local machine paths.

1. In Neon, create a project in the Frankfurt region and copy its connection
   string with connection pooling turned off.
2. In Brevo, add and confirm a sender email address, then create an API key
   under SMTP & API.
3. In Render, choose New, Blueprint, pick this repository and fill in
   `DATABASE_URL`, `BREVO_API_KEY`, `EMAIL_FROM` (the Brevo sender), and
   `DEMO_PASSWORD`. After the first deploy, set
   `CLOUDFLARE_R2_PUBLIC_BASE_URL` in the service environment and redeploy.

The Render blueprint does not require an AI API key for the learner course
flow. The lesson generation pipeline is not provisioned for the free Render
service. Existing written course content is seeded at startup.

Each start runs the migrations, adds the course content and R2 video lessons,
and, when `DEMO_PASSWORD` is set, the demo accounts. Those accounts get a
Digital Foundations demo class so learners can open the video lessons. The
medium-plan learner login is `student1-medium@demo.example.org`; it uses the
`DEMO_PASSWORD` configured on Render. Create the first platform admin
with the generated `PLATFORM_BOOTSTRAP_TOKEN` from the service's Environment
page:

```bash
curl -X POST https://<service>.onrender.com/api/v1/auth/bootstrap \
  -H "Content-Type: application/json" -H "X-CSRF-Token: x" -H "Cookie: edtech_csrf=x" \
  -d '{"bootstrapToken":"<token>","name":"<name>","email":"<email>","password":"<12+ characters>"}'
```

Limits of the free plan: the service sleeps after 15 minutes without visits
and takes about a minute to wake. Uploaded files are kept on the service's own
disk (`ALLOW_LOCAL_MEDIA_IN_PRODUCTION=true`) and are lost when it restarts.
Turning uploaded videos into lessons needs Python and more memory than the free
plan has, so use written lessons there.

## Billing and demo accounts

`BILLING_MODE` decides how plans start. The default, `manual`, starts a paid
plan as waiting for payment. The organisation keeps the Free trial limits until
a platform admin records the payment on the Subscriptions page
(`/pages/admin/subscriptions.html`). Recording a payment starts the plan for a
year, or until the date entered. `none` starts every plan straight away and is
only meant for tests.

Platform admins can also give an organisation demo access to a paid plan for 1
to 90 days from the same page. When the days run out the organisation goes back
to the Free trial limits on its own.

To show the platform to lecturers, `npm run seed:demo` in `backend/` adds four
demo organisations, one for each plan. Each has an admin, a lecturer, three
students and a Digital Safety class, with 90 days of demo access. Run
`npm run seed:content` first. Every demo account uses the password in
`DEMO_PASSWORD`, which must have at least 12 characters, and the addresses end
in `@demo.example.org`. The script can be run again safely. It refuses to run
when `NODE_ENV=production` unless `--allow-production` is passed. If the
Digital Safety lessons and assessment are not published yet, the script
publishes them so the demo class has content.

## HTTPS and proxy boundary

The default repository Nginx configuration listens on HTTP only. Terminate
TLS at an approved external load balancer or ingress before production use,
and verify that it forwards the original client address and HTTPS scheme to
the app. The edge must strip any client-supplied forwarding headers and set
trusted values itself. Do not expose the HTTP listener directly to the public
internet.
`nginx-https.conf.example` is an alternative for an approved certificate
mounted read-only at `/etc/nginx/certs/{fullchain.pem,privkey.pem}`; install it
as the container's `default.conf` and publish port 443 only after certificate
issuance and renewal are configured. It redirects port 80 to HTTPS and enables
HSTS. No TLS certificate is included or deployment success implied.

An operator-controlled Compose override can mount the approved files without
committing certificate material:

```yaml
services:
  frontend:
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./nginx-https.conf.example:/etc/nginx/conf.d/default.conf:ro
      - ${TLS_CERT_DIR:?set TLS_CERT_DIR}:/etc/nginx/certs:ro
```

Keep the override and certificate/key files outside source control; validate
the exact certificate chain, renewal, hostname and proxy boundary separately.

## Start

```powershell
# Load POSTGRES_PASSWORD and SMTP credentials from the approved secret manager
# into this process; do not put real secrets in scripts or source control.
$env:FRONTEND_ORIGIN="<staging-or-production-origin>"
docker compose up -d --build
docker compose ps
```

## Migration

Compose has a dedicated one-shot `migrate` service. It waits for the
PostgreSQL health check and must exit successfully before the backend starts.
The production backend does not concurrently re-run migrations during startup.
The migration runner verifies migration checksums and exits non-zero on error.
For local development outside Compose:

```powershell
$env:DATABASE_URL="<postgresql-url>"
Push-Location backend
npm ci
npm run db:migrate
Pop-Location
```

## Health verification

- Liveness: `GET /api/health/live` (compatibility alias: `/api/health`)
- Readiness: `GET /api/health/ready` (database and runtime media-provider
  availability)
- Frontend: direct load and one route refresh
- PostgreSQL: `pg_isready`
- Migration history: `schema_migrations`
- Email: send a test message through the configured adapter using an approved
  test account

## Media-storage deployment checks

The backend now supports private Azure Blob Storage in production and local
disk storage for development. Lesson uploads are mediated by the authenticated
API and stored under tenant-scoped object keys. Learner playback is authorized
against lesson access before proxy streaming or issuing a short-lived,
read-only SAS URL. Range requests are supported. Approved lesson attachments
can be deleted with tenant ownership checks; source lesson videos are protected
from that deletion endpoint. The one-shot production migration service imports
legacy local files and retains the originals.

Before production use, verify the private container, managed/workload identity
permissions, migration results and representative upload, range-stream,
signed-read, and attachment-deletion flows in the actual Azure environment.
These cloud checks have not been performed by the repository test suite.
Configure Azure Blob lifecycle, backup, retention, recovery and monitoring
separately; the database/local-media backup scripts do not back up Azure blobs.
Keep the production readiness check enabled and do not use real learner/child
media until the privacy and safeguarding approvals described above are
complete.

## Monitoring

Minimum alerts:

- API health unavailable for 2 checks.
- PostgreSQL connection failure.
- Worker failure or failed AI job.
- Disk-volume capacity above 80%.
- HTTP 5xx rate above agreed threshold.
- SMTP failure.
- Authentication or cross-tenant denied-request spike.

Application logs must not contain passwords, provider keys, reset tokens,
learner content, or private notification bodies.

## Database and media backups

The existing scripts back up PostgreSQL and local upload/media files for
development or controlled recovery drills. They do not back up Azure Blob
objects and are not a production media-protection solution. Supply the database URI through
`EDTECH_BACKUP_DATABASE_URL` using the deployment secret manager, and select
an approved encrypted-at-rest destination:

```powershell
$env:EDTECH_BACKUP_DATABASE_URL = "<secret PostgreSQL connection URI>"
.\backend\scripts\backup-postgres.ps1 `
  -BackupDirectory "<approved encrypted backup path>" `
  -MediaDirectory "<configured upload directory>" `
  -RetentionDays 30 `
  -EncryptionAtRestConfirmed
```

`-EncryptionAtRestConfirmed` is an operator assertion; the script does not
encrypt or verify the destination. The script creates checksums and applies a
configurable file-retention default, but it does not schedule backups or define
an approved retention policy. Configure scheduling, off-site protection,
monitoring, restore ownership, retention, and RPO/RTO separately. Do not place
unapproved learner data in backups.

Restore only into a newly created, empty, isolated PostgreSQL database and an
empty media directory. The script verifies checksums and refuses non-empty
database/media targets; it does not use destructive `--clean` options.

```powershell
$env:EDTECH_RESTORE_DATABASE_URL = "<isolated disposable PostgreSQL URI>"
.\backend\scripts\restore-postgres.ps1 `
  -DumpFile "<backup dump path>" `
  -MediaArchive "<matching media archive path>" `
  -MediaRestoreDirectory "<empty isolated media path>" `
  -ConfirmTargetIsDisposable
```
