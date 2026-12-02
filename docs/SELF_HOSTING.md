# Self-Hosting KestrelMQ

## Self-Host in 5 Minutes

Requirements: Docker with Compose v2, `openssl`, `curl`, `git`, and free ports `8080` and `3000`. The first build takes the longest.

```bash
git clone https://github.com/dmereiauron/kestrelmq.git
cd kestrelmq
./scripts/selfhost-up.sh
```

The script creates `.env.selfhost` with random secrets (once; re-runs keep it), builds and starts the stack, and waits for `http://localhost:8080/v1/health`. Then open <http://localhost:3000> and register.

| Service | Role |
| :--- | :--- |
| `postgres` | PostgreSQL 16, volume `postgres_data` |
| `redis` | Redis 7 (AOF, `noeviction`), volume `redis_data` |
| `migrate` | One-off `npx prisma migrate deploy` |
| `core-api` | HTTP API on `127.0.0.1:8080` |
| `core-worker` | BullMQ delivery worker |
| `dashboard` | Web UI on `127.0.0.1:3000`, built from [kestrelmq-web](https://github.com/dmereiauron/kestrelmq-web) |

Both ports bind to loopback only. Session cookies are `Secure`: Chrome and Firefox accept them on `http://localhost`, Safari does not, so use HTTPS (below) for Safari or any remote access. To reach a remote server before setting up HTTPS, tunnel both ports: `ssh -L 3000:localhost:3000 -L 8080:localhost:8080 user@host`.

This stack runs PostgreSQL 16 and Redis 7. The development `docker-compose.yml` uses PostgreSQL 18 and Redis 8.2; their volumes are separate and not interchangeable.

Manage the stack with:

```bash
docker compose -f docker-compose.selfhost.yml --env-file .env.selfhost logs -f core-api core-worker
```

## `.env.selfhost` Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `POSTGRES_PASSWORD` | generated | Applied only when the database volume is first created. Use URL-safe characters. |
| `APP_SECRET` | generated | Application signing secret, min 32 characters. |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | generated | Min 32 characters, must differ. |
| `ENCRYPTION_MASTER_KEY` | generated | 64 hex characters. Encrypts integration credentials; **do not change it**. |
| `CORE_ADMIN_SECRET` | generated | Enables `/internal/*` (header `x-internal-secret`). Empty disables it. |
| `NEXT_PUBLIC_CORE_API_URL` | `http://localhost:8080` | Public API origin. Baked into the dashboard at build time. |
| `CORS_ORIGINS` | `http://localhost:3000` | Dashboard origin(s), comma-separated. |
| `COOKIE_SAMESITE` | `lax` | `lax` works when dashboard and API share a registrable domain. |
| `COOKIE_DOMAIN` | unset | Share cookies across subdomains, e.g. `.example.com`. |
| `DASHBOARD_BUILD_CONTEXT` | GitHub `main` | Local checkout path or git URL with `#ref`. |
| `RETENTION_DAYS` | `30` | Purge age for terminal deliveries. |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS` | `3000` / `60000` | Per-workspace rate limit. |

The compose file also sets `BILLING_MODE=self-hosted`; the open-source core has no billing and ignores it. Other tuning variables from [`.env.example`](../.env.example) can be added to `.env.selfhost`.

Back up `.env.selfhost` together with the database:

```bash
docker compose -f docker-compose.selfhost.yml --env-file .env.selfhost exec -T postgres pg_dump -U kestrelmq kestrelmq > kestrelmq.sql
```

## HTTPS Reverse Proxy

Point two DNS records on the same domain at the server, then set:

```bash
NEXT_PUBLIC_CORE_API_URL=https://api.example.com
CORS_ORIGINS=https://app.example.com
```

Re-run `./scripts/selfhost-up.sh`. Run the proxy on the same host. Keep `/internal/*` off the public internet, and never rewrite request bodies (inbound signatures are verified over the raw bytes).

**Caddy** (automatic certificates):

```caddyfile
app.example.com {
	reverse_proxy 127.0.0.1:3000
}

api.example.com {
	request_body {
		max_size 11MB
	}
	respond /internal/* 404
	reverse_proxy 127.0.0.1:8080 {
		flush_interval -1
	}
}
```

**Nginx** (certificates from e.g. Certbot):

```nginx
server {
    listen 443 ssl;
    server_name app.example.com;
    ssl_certificate     /etc/letsencrypt/live/app.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/app.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}

server {
    listen 443 ssl;
    server_name api.example.com;
    ssl_certificate     /etc/letsencrypt/live/api.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/api.example.com/privkey.pem;
    client_max_body_size 11m;

    location /internal/ { return 404; }

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /mcp {
        proxy_pass http://127.0.0.1:8080;
        proxy_set_header Host $host;
        proxy_buffering off;
        proxy_read_timeout 300s;
    }
}
```

## Upgrading

1. Back up the database and `.env.selfhost`.
2. Pull and re-run the script. It rebuilds the images, applies migrations, then restarts the services.

```bash
git pull
./scripts/selfhost-up.sh
```

Compare `.env.selfhost.example` with your `.env.selfhost` for new variables. The dashboard tracks `main` by default; pin it with `DASHBOARD_BUILD_CONTEXT`. To force a fresh dashboard build, run `docker compose -f docker-compose.selfhost.yml --env-file .env.selfhost build --no-cache dashboard` first.

Do not use `down -v` unless you mean to delete all data.
