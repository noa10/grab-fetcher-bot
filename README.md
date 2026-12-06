# 🚗 Grab Order Fetcher Bot

A free, open-source automation tool designed to fetch order data from Grab Merchant portal using browser automation. This bot helps merchants without API access to automatically collect and store order information.

## 🚀 Run it with your own account

This repository is a **tool you deploy for yourself**, not a hosted service. Each
instance signs in with one Grab Merchant account, stores data in one MongoDB
database you control, and protects the dashboard with an admin login you set.

- **Hosted project page:** https://grab-fetcher-bot.vercel.app/ — what the tool does and how to deploy it (no merchant data).
- **Dashboard:** `https://<your-deployment>/dashboard` — requires the admin login from your environment.
- **Deploy your own:** [![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fnoa10%2Fgrab-fetcher-bot)
- **Self-host:** jump to [Quick Start](#-quick-start) and run it with systemd or PM2.

Minimum environment for any deployment:

```env
GRAB_USERNAME=you@example.com      # your own Grab Merchant account
GRAB_PASSWORD=...
MONGODB_URI=mongodb+srv://...      # your own database

ADMIN_USERNAME=admin               # guards the dashboard
ADMIN_PASSWORD=a-strong-password
SESSION_SECRET=$(openssl rand -hex 64)
```

Every dashboard endpoint on the serverless deployment is authenticated with a
signed `HttpOnly` cookie issued by `POST /api/auth/login`. There is no anonymous
data endpoint and no wildcard CORS: see [SECURITY.md](SECURITY.md) if you find a
way around that.

## ⚠️ Important Disclaimer

**This tool is for educational and personal use only.** Using automated tools to scrape websites may violate the terms of service of the target website. Users are responsible for:

- Checking Grab's Terms of Service and robots.txt
- Using the tool only on their own merchant accounts
- Complying with local laws and regulations
- Understanding the risks of potential account suspension

**Use at your own risk. The developers are not responsible for any consequences.**

## 🌟 Features

- **Automated Order Fetching**: Polls Grab Merchant portal every 2-5 minutes for new orders
- **Data Extraction**: Captures customer name, order number, driver name, pricing, and timestamps
- **Screenshot Capture**: Takes screenshots of order details for record keeping
- **Database Storage**: Stores data in MongoDB Atlas with 15-minute expiration handling
- **Export Functionality**: Export data to CSV or JSON formats with filter support
- **Premium Dashboard**: Modern web interface with real-time stats, charts, and order management
- **Authentication**: Secure login with session management, remember me, and password reset
- **Anti-Detection**: Basic measures to avoid detection (user-agent rotation, delays)
- **Error Handling**: Comprehensive error handling and retry mechanisms
- **Free Deployment**: Runs on GitHub Actions schedules and Vercel serverless functions within free tiers

## 🏗️ Architecture

### Self-Hosted (Recommended)

```
┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐
│   Grab Portal   │◄───│ Self-Hosted Bot  │───►│  MongoDB Atlas  │
│  (Data Source)  │    │ (PM2 Managed)    │    │   (Storage)     │
└─────────────────┘    └──────────────────┘    └─────────────────┘
                               │
                               ▼
                        ┌──────────────────┐
                        │   API Server     │
                        │ (PM2 Managed)    │
                        └──────────────────┘
```

### Cloud (Legacy — GitHub Actions + Vercel)

> This deployment model is deprecated due to GitHub Actions minute quota exhaustion.

```
┌─────────────────┐    ┌──────────────────┐    ┌─────────────────┐
│   Grab Portal   │◄───│ Self-Hosted Bot  │───►│  MongoDB Atlas  │
│  (Data Source)  │    │ (PM2 Managed)    │    │   (Storage)     │
└─────────────────┘    └──────────────────┘    └─────────────────┘
                               │
                               ▼
                        ┌──────────────────┐
                        │   API Server     │
                        │ (PM2 Managed)    │
                        └──────────────────┘
```

### Cloud (Legacy — GitHub Actions + Vercel)

## 🚀 Quick Start

### Prerequisites

- Node.js 22.17+ installed (or Node 24+)
- MongoDB Atlas account (free tier)
- Grab Merchant account with portal access
- Git installed

### 1. Clone and Setup

```bash
git clone https://github.com/your-username/grab-order-fetcher-bot.git
cd grab-order-fetcher-bot
npm install
```

### 2. Environment Configuration

```bash
cp .env.example .env
```

Edit `.env` file with your credentials:

```env
# Grab Merchant Portal Credentials
GRAB_USERNAME=your_grab_merchant_email@example.com
GRAB_PASSWORD=your_grab_merchant_password

# MongoDB Configuration
MONGODB_URI=mongodb+srv://<username>:<password>@<cluster>.mongodb.net/grab-orders

# Bot Configuration (optional)
POLLING_INTERVAL_MINUTES=2
HEADLESS_MODE=true
SCREENSHOT_ENABLED=true
```

### 3. Run Locally

```bash
# Start the order fetcher
npm start

# Or start the API server (in another terminal)
npm run server

# Fetch customer reviews / feedback (separate from the order poller)
npm run fetch-feedback              # last 90 days (default)
npm run fetch-feedback -- --days 30 # narrower window
npm run fetch-feedback -- --all     # full history backfill (verified back to 2023-05)
npm run fetch-feedback -- --dry-run # fetch and report, write nothing
```

#### Customer feedback

Reviews come from the portal's **Feedback** tab. Rather than scraping the DOM,
the bot calls the same JSON API the portal SPA itself uses
(`api.grab.com/food/merchant/v1/feedback/reviews`), so a layout change cannot
break it. It reuses the existing puppeteer login for authentication.

Two things worth knowing:

- **Reviews have no retention limit.** The orders History tab only exposes 30
  days, but the feedback endpoint honours `startDate` arbitrarily far back.
  `--all` currently returns 124 reviews spanning 2023-05-16 → today.
- **The CSRF token lives nowhere.** Not in any cookie, not in localStorage —
  only in the header of the SPA's own XHR. The bot visits `/feedback`, captures
  it, then replays. Without it the API returns a 403 that looks like a
  credentials failure; `feedbackService` throws a distinct error for that case.

Aspect ratings are **not** a 1-5 scale. Grab sends `reviewAspects[].rating` as
`1` (customer ticked it good) or `-1` (bad) when the customer filled in the
structured form, and `0` when its NLP merely *mentioned* the topic in the free
text. The model derives a `sentiment` of `positive` / `negative` / `mentioned`
so the three are never averaged together — counting a neutral mention as a
complaint would rank an aspect "worst" purely because customers talk about it.

The store id defaults to `1-C36JLBD2PFD3LA` (Mad Krapow - Subang Permai) and can be
overridden with the **`GRAB_STORE_ID`** env var — see `.env.example`. The default
only covers the one store this bot was written for; when a second store is added
the ids have to be read off the portal, because they **cannot** be derived from
`localStorage.merchantSelector`, which holds the *master account* id
(`MYMG20230315032033018448`, Bakaris Enterprise) that the feedback API rejects. To
find a store's id, open the Feedback tab and read the `merchantid` header its own
request sends.

A review's `orderID` is the same identifier as `Order.longOrderId`, so reviews
can be joined to orders. Coverage is partial by design: reviews go back to 2023
while the orders collection holds only recent history.

**Scheduling.** The daily job runs at **19:30 UTC = 03:30 MYT**, deliberately in
the quiet window after the order bot's trading hours (11:00–15:00 and
17:00–22:00 MYT, 11:00–12:30 on Fridays) so the two never compete for the
portal. Reviews trickle in rather than spiking, so a daily poll loses nothing.

`.github/workflows/fetch-feedback.yml` runs it on GitHub Actions with that
schedule (plus a manual **Run workflow** button that accepts `days` or an `all`
backfill). It needs the `Production` environment secrets `GRAB_USERNAME`,
`GRAB_PASSWORD`, `MONGODB_URI` and — for the storefront mirror — `SUPABASE_URL`
and `SUPABASE_SERVICE_ROLE_KEY` (the project URL and service role key of the
Supabase project that holds `grab_reviews`). Without the two Supabase secrets the
MongoDB side still runs and the mirror logs that it is unconfigured.

> **One-time backfill:** the default 90-day window only returns 13 reviews, so a
> fresh install captures just recent history. Run `--all` once to pull the full
> archive — 124 reviews back to 2023-05-16 as of 2026-10-03.

### 4. Access Dashboard

Open http://localhost:3000/login to sign in, then access the dashboard at http://localhost:3000/dashboard.

**Default credentials:** `admin` / `admin123` (change via `ADMIN_USERNAME` and `ADMIN_PASSWORD` environment variables)

> When you're ready to automate the fetcher, continue with the [Deployment](#-deployment) steps to configure self-hosted PM2 deployment on your own server.

### 5. Running on ARM64 (Raspberry Pi, Oracle Ampere, AWS Graviton)

Puppeteer downloads an **x86_64** Chrome by default, which fails on ARM hosts with
`Exec format error`. Install the ARM64 build and point Puppeteer at it explicitly:

```bash
# Fetch the ARM64 Chrome for Testing build
curl -L -o chrome-arm64.zip \
  https://storage.googleapis.com/chrome-for-testing-public/<version>/linux-arm64/chrome-linux-arm64.zip
python3 -c "import zipfile; zipfile.ZipFile('chrome-arm64.zip').extractall('$HOME/.local/share/chrome-arm64/')"
chmod -R +x $HOME/.local/share/chrome-arm64/chrome-linux-arm64/   # helper binaries need it too

# Tell Puppeteer to use it
echo 'PUPPETEER_EXECUTABLE_PATH=$HOME/.local/share/chrome-arm64/chrome-linux-arm64/chrome' >> .env
```

Chrome also needs its shared libraries. On Debian/Ubuntu ARM64:

```bash
sudo apt-get install -y libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 \
  libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
  libpango-1.0-0 libcairo2 libasound2t64 libnss3 libnspr4 fonts-liberation
```

MongoDB has no ARM64 package in the default Ubuntu repos. Download the tarball
from [fastdl.mongodb.org](https://fastdl.mongodb.org) instead.

> If `npm install` reports success but Chrome is missing, your npm version gates
> package install scripts. Run `npx puppeteer browsers install chrome` manually.

## 🧪 Testing

```bash
npm test
```

The suite is dependency-free (no Jest/Vitest) and covers the logic that
silently corrupts stored orders:

| Suite | What it pins down |
|---|---|
| `tests/timestamp.test.js` | `parseGrabTimestamp` converts MYT (UTC+8) correctly, infers the year, and is host-timezone independent |
| `tests/extractor.test.js` | Poll dedup, bounded dedup cache, currency-agnostic amount parsing |
| `tests/order-model.test.js` | `toOrderDate`, the unique `(orderNumber, orderDate)` index, schema validators |
| `tests/state-sync.test.js` | State sync updates real orders and never fabricates zero-value stubs |
| `tests/api-session.test.js` | Session cookie behaviour and auth responses, by starting a real server |

Tests needing MongoDB skip automatically when none is reachable, so a bare
checkout still runs. To run them fully, point at a scratch database:

```bash
TEST_MONGODB_URI=mongodb://127.0.0.1:27017/grab_fetcher_test npm test
```

> The suite drops that database. Never point `TEST_MONGODB_URI` at production.

There is also a live check against the real Grab portal that only ever logs in
with a deliberately non-existent username:

```bash
CHROME_BIN=/path/to/chrome node tests/smoke-live-login.js
```

It verifies the login selectors have not drifted upstream and that a bad
username is reported as such rather than as a scraper error.

## 🔐 Authentication

The dashboard is protected with session-based authentication.

### Default Admin Account

On first startup, a default admin account is created automatically:
- **Username:** `admin` (or value of `ADMIN_USERNAME`)
- **Password:** `admin123` (or value of `ADMIN_PASSWORD`)

> **Important:** Change the default credentials immediately in production.

### Features

- **Login page** with username/password authentication
- **Remember me** toggle (extends session to 30 days vs default 24 hours)
- **Forgot password** flow with on-screen reset code (15-minute expiry)
- **Session management** via secure HTTP-only cookies
- **API protection** — all `/api/*` endpoints require authentication (except `/health`)

### Setting Custom Admin Credentials

Add to your `.env` file:

```env
ADMIN_USERNAME=your_username
ADMIN_PASSWORD=your_secure_password
SESSION_SECRET=your_random_secret_key_change_this_in_production
```

## 🖥️ Dashboard v2

The dashboard has been completely redesigned with a modern UI/UX.

### Views

- **Dashboard** — Real-time statistics, activity charts, and status breakdown
- **All Orders** — Full order management with filters, pagination, and export
- **Health Check** — System status with database, memory, and uptime monitoring

### Key Features

| Feature | Description |
|---------|-------------|
| Malaysia Time (MYT) | All dates display in GMT+8 timezone |
| Collapsible Sidebar | Toggle between full and icon-only modes |
| Sticky Navigation | Sidebar stays visible while scrolling |
| Dark/Light Theme | Toggle with preference persistence |
| Real-time Stats | Cards fetch live data from MongoDB |
| Filtered Export | CSV/JSON export respects active filters |
| Today's Orders Default | All Orders view defaults to current date |
| Auto-refresh | Data refreshes every 60 seconds |

## 📦 Deployment

### Self-Hosted Deployment (Recommended)

This is the recommended deployment model. The bot runs as a persistent process on your own server (VPS, Raspberry Pi, or any always-on machine). No GitHub Actions minute quota limits.

Two deployment approaches are available:

- **Option A: PM2** - Best for servers that also run the API dashboard (keeps both processes managed together)
- **Option B: systemd** - Best for resource-constrained machines; the fetcher runs as an on-demand timer that starts, fetches, and exits (like GitHub Actions but local)

#### Prerequisites

- A Linux server (Ubuntu 20.04+ recommended) or macOS machine running 24/7
- Node.js 22.17+ installed (or Node 24+)
- PM2 installed globally: `npm i -g pm2` (for Option A) **or** systemd available (for Option B, default on most Linux distros)
- MongoDB Atlas account (free tier)
- Grab Merchant account with portal access
- **ARM64 servers only**: See [Platform-Specific Setup](#platform-specific-setup) below for Chromium setup instructions

#### Shared Setup (Both Options)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/your-username/grab-fetcher-bot.git
   cd grab-fetcher-bot
   npm ci
   ```

2. **Configure environment:**
   ```bash
   cp .env.example .env
   ```
   Edit `.env` with your credentials:
   ```env
   GRAB_USERNAME=your_grab_merchant_email@example.com
   GRAB_PASSWORD=your_g...word
   MONGODB_URI=mongodb+srv://<username>:***@<cluster>.mongodb.net/grab-orders
   POLLING_INTERVAL_MINUTES=5
   ADMIN_USERNAME=admin
   ADMIN_PASSWORD=your_s...word
   SESSION_SECRET=a_rand...this
   ```

---

#### Option A: PM2 Deployment (Persistent Process)

3. **Start with PM2:**
   ```bash
   pm2 start ecosystem.config.js
   pm2 save
   ```

4. **Enable auto-start on boot:**
   ```bash
   pm2 startup
   ```
   Follow the printed instructions to complete the setup.

#### PM2 Management Commands

```bash
# View running processes
pm2 status

# View logs
pm2 logs grab-fetcher
pm2 logs grab-api

# Real-time monitoring
pm2 monit

# Restart a service
pm2 restart grab-fetcher

# Stop all services
pm2 stop all

# View process details
pm2 info grab-fetcher
```

#### Option B: systemd Timer Deployment (On-Demand)

This approach runs the fetcher as a systemd timer that starts the bot on a schedule, lets it fetch orders, then exits. It's more resource-efficient than keeping a process running 24/7, and mirrors the GitHub Actions workflow but on your local machine.

**3. Create the service unit:**

Replace `/path/to/grab-fetcher-bot` with your actual project directory, and set
`PUPPETEER_EXECUTABLE_PATH` to your Chrome binary — npm gates Puppeteer's install
script, so there is usually no browser in `node_modules`.

```bash
sudo tee /etc/systemd/system/grab-fetcher.service > /dev/null << 'EOF'
[Unit]
Description=Grab Order Fetcher (single poll cycle)
After=network-online.target
Wants=network-online.target

[Service]
# One cycle then exit, so no Chrome process is left running between polls.
Type=oneshot
WorkingDirectory=/path/to/grab-fetcher-bot
# HEADLESS_MODE=false needs an X display; xvfb-run supplies a throwaway one.
# Drop the xvfb-run prefix and set HEADLESS_MODE=true to run without one.
ExecStart=/usr/bin/xvfb-run -a --server-args="-screen 0 1366x768x24" node src/github-actions-runner.js
Environment=PUPPETEER_EXECUTABLE_PATH=/path/to/chrome
# A cold login plus a page of order drawers takes 30-90s; allow headroom so a
# slow network is never SIGKILLed mid-run.
TimeoutStartSec=420
StandardOutput=journal
StandardError=journal
SyslogIdentifier=grab-fetcher

[Install]
WantedBy=multi-user.target
EOF
```

> **If `node` is not at a stable path**, wrap it. Some toolchain managers install
> node under a versioned directory (e.g. `~/.hermes/tools/node-<version>-<arch>`),
> which changes on upgrade and would break a pinned `ExecStart`. A small wrapper
> that resolves node at run time avoids a silent failure:
>
> ```sh
> #!/bin/sh
> # ~/.local/bin/grab-fetcher-node
> for c in "$NODE_BIN" "$HOME"/.hermes/tools/node-*/bin/node; do
>   [ -x "$c" ] && exec "$c" "$@"
> done
> command -v node >/dev/null 2>&1 && exec node "$@"
> echo "no node runtime found (set NODE_BIN)" >&2; exit 127
> ```
> Then use `ExecStart=/usr/bin/xvfb-run -a ~/.local/bin/grab-fetcher-node src/github-actions-runner.js`.

**4. Create the timer unit:**
```bash
sudo tee /etc/systemd/system/grab-fetcher.timer > /dev/null << 'EOF'
[Unit]
Description=Poll Grab orders every 5 minutes (bot self-gates to trading hours)
Requires=grab-fetcher.service

[Timer]
# Fires every 5 min around the clock; OPERATING_HOURS decides whether a run
# actually polls. Outside trading hours the runner exits in under a second
# without launching a browser, so the portal is never touched.
OnCalendar=*-*-* *:00/5:00
RandomizedDelaySec=45
# Run once on resume after downtime rather than replaying every missed slot.
Persistent=true
Unit=grab-fetcher.service

[Install]
WantedBy=timers.target
EOF
```
> **Why the timer polls 24/7 instead of only during trading hours:** `OnCalendar`
> cannot express a partial-hour boundary. Trading hours run 11:05–15:00 and
> 17:00–22:35 MYT, and every stepping form (`03:05..07:00:00/5`, an explicit
> hour list) fills the *whole* final hour — firing 8 extra times straight into the
> 15:00–17:00 break. The `03:05..14:35:00/5` form shown in older copies of this
> README is not even valid syntax; `systemd-analyze calendar` rejects it.
> Gating in code is exact, and it means changing `OPERATING_HOURS` in `.env` is
> the only edit needed to reschedule. Set `FORCE_POLL=true` for a manual run
> outside trading hours.

**5. Enable and start:**
```bash
sudo systemctl daemon-reload
sudo systemctl enable grab-fetcher.timer
sudo systemctl start grab-fetcher.timer
```

**6. Verify:**
```bash
systemctl status grab-fetcher.timer
journalctl -u grab-fetcher -f
```

#### PM2 Management Commands

<details>
<summary><strong>Ubuntu ARM64 (Oracle Cloud, AWS Graviton, Raspberry Pi)</strong></summary>

Puppeteer's automatic Chrome download provides an x86_64 binary, which is incompatible with ARM64 machines. You'll need to install Chromium separately and point Puppeteer to it.

**1. Install Chromium and Xvfb:**
```bash
sudo apt update
sudo snap install chromium
sudo apt install xvfb
```

**2. Configure the executable path in your `.env`:**
```env
PUPPETEER_EXECUTABLE_PATH=/snap/chromium/current/usr/lib/chromium-browser/chrome
```

> **Note:** The path may vary depending on your distribution. Run `which chromium-browser` or `which chromium` to find the correct path.

**3. Run with xvfb-run (for non-PM2 usage):**
```bash
xvfb-run -a --server-args="-screen 0 1280x1024x24" npm start
```

PM2 manages this automatically if you set `xvfb-run -a` in the `exec_interpreter` of `ecosystem.config.js`, or use a wrapper script.

**4. Alternative: Install Chromium via apt (some distros):**
```bash
# Ubuntu 24.04+ on ARM64 may have chromium in the repos
sudo apt install chromium-browser
# Then set in .env:
# PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser
```

</details>

#### Schedule Details

- **Operating Hours:** 11:00–15:00 and 17:00–22:00 Malaysia Time (GMT+8), except Friday when the lunch break starts earlier: 11:00–12:30 and 17:00–22:00. Configured via `OPERATING_HOURS` plus an optional per-weekday `OPERATING_HOURS_<DAY>` override (`OPERATING_HOURS_FRI` here). The bot stays completely off the Grab portal outside those windows.
- **Polling Frequency:** Every 5 minutes during the active windows (`POLLING_INTERVAL_MINUTES`)
- **Executions per day:** ~108 polls (78 on Fridays); the timer itself fires every 5 minutes and exits immediately outside the windows
- **Timezone:** MYT is calculated from UTC in-code, so the server's local timezone does not matter

#### Optional: Nginx Reverse Proxy

If you want the API accessible on port 80/443 with HTTPS:

```nginx
server {
    listen 80;
    server_name your-domain.com;

    location / {
        proxy_pass http://localhost:63173;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_cache_bypass $http_upgrade;
    }
}
```

#### Alerting on Failures

A timer that fires every 5 minutes can fail all day without anyone noticing — a
login-flow change once cost six days of orders with nothing but `exit 1` in the
journal. Two template units fix that with drop-ins, so the unit files above stay
untouched:

```bash
sudo cp deploy/grab-alert@.service deploy/grab-recover@.service /etc/systemd/system/
sudo mkdir -p /etc/systemd/system/grab-fetcher.service.d
printf '[Unit]\nOnFailure=grab-alert@%%N.service\nOnSuccess=grab-recover@%%N.service\n' \
  | sudo tee /etc/systemd/system/grab-fetcher.service.d/alerting.conf
sudo install -d -o ubuntu -g ubuntu /var/tmp/grab-alert
sudo systemctl daemon-reload
```

A failure sends one Telegram message with the exit status, how long it has been
failing, the deduped journal tail and the login screenshot when it is fresh.
Repeats are throttled to one per 4 hours (288 messages a day otherwise); a
recovery message follows the first successful run.

Delivery uses `hermes send`, which reuses the messaging platform credentials
already configured for Hermes — no bot token lives in this repo. Override the
destination or the threshold with `GRAB_ALERT_TARGET` (default `telegram`) and
`GRAB_ALERT_THROTTLE` (seconds, default `14400`).

Test it without breaking anything real:

```bash
sudo systemctl start grab-selftest.service   # a throwaway unit that exits 1
sudo journalctl -u grab-alert@grab-selftest.service -n 20
```

#### Daily Heartbeat

Failure alerting only covers a non-zero exit. A run that exits 0 while extracting
nothing — selector drift, an empty History tab — looks healthy, and that is the
kind of break you notice days later. The heartbeat closes that gap with one
Telegram message a day at **22:45 MYT**, after the last poll of the trading
window:

```
📊 Mad Krapow — Wed, 28 Oct 2026
Orders: 6 · RM172.40
7-day median: 6
Last run: 22:00 MYT (success)
Reviews: 125 total · 10 awaiting reply · newest 26 Oct

✅ normal day
```

It compares today's count against the shop's own trailing 7-day median, so a
genuinely quiet day does not page anyone — only a zero or well-below-normal day
while the median says there should be volume. It also reports the last poll's
result and the newest stored review, which is what catches a feedback job that
keeps exiting 0 without writing anything.

```bash
sudo cp deploy/grab-heartbeat.service deploy/grab-heartbeat.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now grab-heartbeat.timer

node scripts/daily-heartbeat.js --dry-run   # print the message, send nothing
```

### Cloud Deployment (Legacy — Deprecated)

> The GitHub Actions + Vercel deployment model is deprecated. Running the fetcher on GitHub Actions at 5-minute intervals during operating hours uses ~12,500 minutes/month, which exceeds the free tier limit of 2,000 minutes/month.

#### Step 1: Configure GitHub Actions Secrets

1. **Fork this repository** to your GitHub account.
2. **Add repository secrets** at `Settings → Secrets and variables → Actions`:
   ```
   GRAB_USERNAME=your_grab_merchant_email@example.com
   GRAB_PASSWORD=your_grab_merchant_password
   MONGODB_URI=mongodb+srv://<username>:<password>@<cluster>.mongodb.net/grab-orders
   ```
3. Keep credentials out of commits; only store them as secrets.

#### Step 2: Deploy API and Dashboard to Vercel

1. Go to [vercel.com](https://vercel.com) → **New Project** → import your GitHub repository.
2. Use the **Other** framework preset and leave build/output commands empty.
3. Under **Environment Variables**, add:
   - `MONGODB_URI` — same MongoDB connection string used in GitHub Actions
   - `NODE_ENV` — set to `production`
   - `ADMIN_USERNAME` — your dashboard admin username
   - `ADMIN_PASSWORD` — your dashboard admin password
   - `SESSION_SECRET` — a random string for session encryption
4. Deploy the project. Vercel will automatically redeploy on every push to the connected branch.

> The dashboard is served by Vercel serverless functions that read from the same MongoDB Atlas instance where GitHub Actions writes fetched orders.

### Step 3: Enable Scheduled Fetching

1. Push the workflow files (under `.github/workflows/`) to your repository.
2. GitHub Actions will execute the "Fetch Grab Orders" workflow every two minutes.
3. Monitor runs in the **Actions** tab and inspect logs for troubleshooting.

> ⏱️ Adjust the polling cadence by editing the cron schedule in `.github/workflows/fetch-orders.yml`.

### Optional: Run Locally

```bash
# Start the order fetcher
npm start

# Start the API server (in another terminal)
npm run server
```

Or use PM2 for local development (manages both processes):

```bash
pm2 start ecosystem.config.js
```

## 📊 API Endpoints

### Authentication API

- `GET /login` — Login page
- `POST /api/auth/login` — Authenticate (body: `{ username, password, rememberMe }`)
- `POST /api/auth/logout` — End session
- `POST /api/auth/forgot-password` — Generate password reset code (body: `{ username }`)
- `POST /api/auth/reset-password` — Reset password (body: `{ username, token, newPassword }`)
- `GET /api/auth/me` — Get current user info

### Orders API (requires authentication)

- `GET /api/orders` — Get all orders with pagination and filtering
- `GET /api/orders/recent` — Get recent orders (last 24h)
- `GET /api/orders/stats` — Get order statistics
- `GET /api/orders/:id` — Get specific order
- `GET /api/orders/search/:query` — Search orders
- `GET /api/orders/export/csv` — Export filtered orders as CSV
- `GET /api/orders/export/json` — Export filtered orders as JSON

### Feedback API (requires authentication)

- `GET /api/feedback` — Fetched customer reviews, newest first

  | Param | Meaning |
  |---|---|
  | `page`, `limit` | Pagination; `limit` caps at 100, defaults to 20 |
  | `rating` | 1–5, exact match |
  | `replied` | `true` (merchant replied) or `false` (awaiting reply) |
  | `days` | Rolling window on the review date (1–3650) |
  | `search` | Case-insensitive match on review text, customer name or order id. Escaped before it reaches Mongo |
  | `aspect` | Aspect id such as `TASTE` or `PORTION_SIZE` |
  | `sortBy`, `sortOrder` | `createdAt` (default) or `rating`; `asc`/`desc` |

  The response carries `data`, `pagination`, and a `summary` panel (total, average
  rating, unreplied count, photo count, 1–5 distribution) computed over the date
  window only — a distribution that shifts when you filter to five stars would
  not tell you anything.

### Dashboard API (requires authentication)

- `GET /api/dashboard/summary` — Get dashboard statistics, charts data, and status breakdown

### System API (public)

- `GET /health` — Health check (returns HTML UI or JSON based on Accept header). Returns 200 when the database is connected, 503 when it reports disconnected or unhealthy, and 500 if the check throws. JSON process metrics describe the serving process.
- `GET /dashboard` — Web dashboard (requires authentication)

Customer segment and export reads use existing customer data immediately when it is available. The first read on an empty installation builds the customer collection before returning. KPI and RFM cache misses also rebuild it; customer reads can therefore be stale if those requests have not refreshed it. Rebuilds update rows in place, so concurrent requests or a failed rebuild can expose a mixture of old and new rows. The rebuild lock is local to one process and does not coordinate separate instances.

### Filtering Orders

The `/api/orders` endpoint supports these query parameters:

| Parameter | Description | Example |
|-----------|-------------|---------|
| `page` | Page number | `?page=1` |
| `limit` | Results per page (max 100) | `?limit=20` |
| `search` | Search across multiple fields | `?search=order123` |
| `status` | Filter by status | `?status=completed` |
| `orderType` | Filter by type | `?orderType=delivery` |
| `startDate` | Filter from date | `?startDate=2026-04-01` |
| `endDate` | Filter to date | `?endDate=2026-04-02` |
| `sortBy` | Sort field | `?sortBy=orderTimestamp` |
| `sortOrder` | Sort direction | `?sortOrder=desc` |

## ⚙️ Configuration

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `GRAB_USERNAME` | Grab merchant email | Required |
| `GRAB_PASSWORD` | Grab merchant password | Required |
| `MONGODB_URI` | MongoDB connection string | Required |
| `ADMIN_USERNAME` | Dashboard admin username | `admin` |
| `ADMIN_PASSWORD` | Dashboard admin password | `admin123` |
| `SESSION_SECRET` | Session encryption key | `grab-fetcher-secret-change-in-production` |
| `POLLING_INTERVAL_MINUTES` | Polling frequency | 5 |
| `HEADLESS_MODE` | Run browser in headless mode | true |
| `SCREENSHOT_ENABLED` | Enable screenshot capture | true |
| `MAX_RETRIES` | Max retry attempts | 3 |
| `LOG_LEVEL` | Logging level | info |
| `PORT` | API server port | 3000 |

### Advanced Configuration

```env
# Anti-Detection Settings
USER_AGENT_ROTATION=true
RANDOM_DELAYS=true
MIN_DELAY_MS=1000
MAX_DELAY_MS=3000

# Screenshot Storage
CLOUDINARY_CLOUD_NAME=your_cloud_name
CLOUDINARY_API_KEY=your_api_key
CLOUDINARY_API_SECRET=your_api_secret
```

## 🔧 Development

### Project Structure

```
grab-order-fetcher-bot/
├── .github/
│   └── workflows/
│       └── fetch-orders.yml   # Scheduled GitHub Actions workflow
├── api/                        # Vercel serverless functions
│   ├── dashboard.js
│   ├── dashboard/summary.js
│   ├── health.js
│   └── orders/
├── src/
│   ├── index.js              # Main entry point
│   ├── config/
│   │   └── database.js       # Database configuration
│   ├── models/
│   │   ├── Order.js          # Order data model
│   │   ├── User.js           # User authentication model
│   │   └── PasswordReset.js  # Password reset tokens
│   ├── services/
│   │   ├── grabBot.js        # Puppeteer automation
│   │   ├── orderExtractor.js # Data extraction logic
│   │   ├── screenshotService.js # Screenshot handling
│   │   └── exportService.js  # Export functionality
│   ├── utils/
│   │   ├── logger.js         # Logging utilities
│   │   ├── helpers.js        # Helper functions
│   │   └── errorHandler.js   # Error handling
│   └── api/
│       ├── server.js         # Express server
│       ├── dashboard-template.js  # Dashboard HTML template
│       ├── login-template.js      # Login page HTML template
│       ├── health-template.js     # Health check HTML template
│       └── routes/
│           ├── orders.js     # Order API routes
│           └── auth.js       # Authentication routes & middleware
├── screenshots/              # Screenshot storage
├── exports/                  # Export files
├── logs/                     # Log files
├── package.json
├── .env.example
├── vercel.json               # Vercel project configuration
└── README.md
```

### Running Tests

```bash
# Run tests (when implemented)
npm test

# Run with development logging
NODE_ENV=development npm start
```

### Contributing

1. Fork the repository
2. Create feature branch: `git checkout -b feature-name`
3. Commit changes: `git commit -am 'Add feature'`
4. Push to branch: `git push origin feature-name`
5. Submit pull request

## 🐛 Troubleshooting

### GitHub Actions Issues

- **Workflow not running**: Confirm GitHub Actions are enabled for the repository.
- **Login failures**: Re-enter `GRAB_USERNAME` and `GRAB_PASSWORD` secrets and ensure no 2FA prompts block execution.
- **Database connection errors**: Validate the `MONGODB_URI` secret format, including query parameters.

### Vercel Issues

- **API endpoints returning 500**: Check Vercel function logs to confirm environment variables are present.
- **Dashboard not loading**: Ensure all API routes were deployed and that the project is linked to the correct GitHub branch.

### General Issues

- **No orders found**: Verify new orders exist in the Grab portal and review the GitHub Actions logs for scraping errors.
- **Running locally**: Double-check `.env` values and ensure Chromium dependencies are installed if headless mode fails.
- **Puppeteer errors**: Adjust `HEADLESS_MODE`, increase delays, and confirm sufficient memory when running inside Docker.

### Debug Mode

```bash
# Enable debug logging
LOG_LEVEL=debug npm start

# Run with visible browser (local only)
HEADLESS_MODE=false npm start
```

### Logs

Check logs in the `logs/` directory:
- `combined.log` - All logs
- `error.log` - Error logs only

## 📈 Monitoring

### Self-Hosted (PM2)

```bash
# Check process status
pm2 status

# Real-time logs
pm2 logs --lines 100

# Resource monitoring
pm2 monit
```

Log files are also written to `logs/`:
- `combined.log` — All application logs
- `error.log` — Error logs only
- `pm2-out.log` — PM2 stdout
- `pm2-error.log` — PM2 stderr

### GitHub Actions Workflow (Legacy)

- Check the **Actions** tab for the "Fetch Grab Orders" workflow runs.
- Expand each run to inspect browser automation logs and download uploaded artifacts.
- Configure GitHub notifications to receive alerts on failed executions.

### Vercel Deployment

- Review function logs and request analytics in the Vercel dashboard.
- Trigger redeploys or rollbacks from Vercel if issues are detected.

### API Health Checks

```bash
# Check system health
curl -H 'Accept: application/json' http://localhost:63173/health

# Check order statistics
curl http://localhost:63173/api/orders/stats
```

### Performance Metrics

- Polling cycle time: ~1-2 minutes per run (self-hosted, persistent browser)
- Vercel function invocations: Light API usage within Hobby plan limits
- Storage: MongoDB Atlas free tier (512MB)

## 🔒 Security

- Credentials stored as environment variables
- HTTPS for all communications
- Data encryption in MongoDB Atlas
- No hardcoded secrets in code
- Basic anti-detection measures

## 📄 Changelog

### v1.0.0 (2026-04-02) — Initial Release

Complete dashboard overhaul with authentication and modern UI/UX.

#### Authentication & Security
- Session-based login with `express-session` and `bcryptjs`
- Remember me toggle (30-day sessions)
- Forgot password flow with on-screen reset codes
- Protected API endpoints — all `/api/*` routes require authentication
- Default admin account (`admin`/`admin123`, configurable via env vars)

#### Dashboard UI/UX
- Redesigned single-page application with view switching
- **Dashboard view**: Real-time stats, activity charts, status breakdown (no order table)
- **All Orders view**: Full order management with working filter bar, pagination, and export
- **Health Check view**: Proper status page with cards instead of raw JSON
- Malaysia Time (MYT GMT+8) displayed on all views
- Collapsible sidebar (full ↔ icon-only) with sticky positioning
- Dark/light theme toggle with persistence
- Auto-refresh every 60 seconds

#### Data & API
- Dashboard stats cards fetch real-time data from MongoDB
- All Orders defaults to today's orders (MYT timezone)
- "Show All Orders" button to view historical data
- Export CSV/JSON buttons moved to All Orders page, respects active filters
- Last fetch indicator shows actual MYT time with relative ago text

#### New Dependencies
- `express-session` — Session management
- `bcryptjs` — Password hashing
- `cookie-parser` — Cookie handling

## 📄 License

MIT License - see [LICENSE](LICENSE) file for details.

## 🤝 Support

- Create an issue for bugs or feature requests
- Check existing issues before creating new ones
- Provide detailed information for troubleshooting

## 🙏 Acknowledgments

- Built with [Puppeteer](https://pptr.dev/) for browser automation
- Uses [MongoDB Atlas](https://www.mongodb.com/atlas) for data storage
- Automated with [GitHub Actions](https://github.com/features/actions) and hosted on [Vercel](https://vercel.com)
- Inspired by the need for accessible order management tools

---

**Remember**: Use responsibly and in compliance with all applicable terms of service and laws.
