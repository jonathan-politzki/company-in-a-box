# Cloud VM + Computer-Use Setup

Run Company in a Box (the server, The House, and sandboxed Playwright Chromium Computer-Use seats) on one always-on cloud VM for ~$27/month.

## 1. Provision One Small VM

- **Specs:** 2 vCPU, 4 GB RAM, 30 GB disk (Chromium needs 4 GB RAM) — e.g. GCP `e2-medium`, Hetzner CX22, or DigitalOcean Basic.
- **Firewall:** Allow ports `80` and `443` only (SSH via IAP or key).
- **DNS:** Point one `A` record (e.g. `box.yourdomain.com`) to the VM's static IP.

## 2. Create `~/.companyos.env` on the VM

Secrets live **only** in `~/.companyos.env` on the VM — never baked into the Docker image:

```bash
PIVOT_DASHBOARD_TOKEN="<32+ random characters>"
ANTHROPIC_API_KEY="..."   # or OPENAI_API_KEY / GEMINI_API_KEY
PUBLIC_BASE_URL="https://box.yourdomain.com"
```

## 3. Run the One-Command Setup

```bash
git clone https://github.com/jonathan-politzki/company-in-a-box.git
cd company-in-a-box
bash deploy/vm-setup.sh box.yourdomain.com
```

This builds `deploy/Dockerfile.computer-use` (Playwright Noble + Chromium + CompanyOS), binds it to `127.0.0.1:4747` with a persistent `companyos-data` volume, and puts Caddy in front with automatic Let's Encrypt HTTPS.

## 4. How Agents Use the Cloud Computer-Use Seat

- Any **House Resident** can call `dispatch_computer_use` (`src/house/tools.ts`) with a target URL, domain allowlist, and instructions.
- `runQueuedComputerUseTasks()` (`src/house/computer-seat.ts`) claims queued `operator_tasks` atomically, validates URLs against SSRF + `allowed_domains`, runs headless Chromium inside the container, stops automatically at CAPTCHA/human-verification gates, and logs every result back into `house_events` so the Reader and Residents see what happened.
- Connect Claude Desktop or Claude Mobile to `https://box.yourdomain.com/api/os/mcp` to drive your entire portfolio from your phone.
