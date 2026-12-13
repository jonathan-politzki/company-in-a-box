#!/usr/bin/env bash
# One-command Cloud VM setup for Company in a Box + Computer-Use Browser Seats.
# Tested for Debian 12 / Ubuntu 24.04 (e.g. GCP e2-medium 2 vCPU / 4 GB RAM ~$27/mo, Hetzner, EC2).
#
# Usage on your VM:
#   1. Put your secrets in ~/.companyos.env (PIVOT_DASHBOARD_TOKEN, ANTHROPIC_API_KEY or OPENAI_API_KEY, PUBLIC_BASE_URL=https://box.yourdomain.com)
#   2. Run: bash deploy/vm-setup.sh box.yourdomain.com

set -euo pipefail

DOMAIN="${1:-}"
ENV_FILE="${COMPANYOS_ENV_FILE:-$HOME/.companyos.env}"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing $ENV_FILE. Copy .env.example to $ENV_FILE and set at least:"
  echo "  PIVOT_DASHBOARD_TOKEN=<32+ random chars>"
  echo "  ANTHROPIC_API_KEY=... (or OPENAI_API_KEY / GEMINI_API_KEY)"
  echo "  PUBLIC_BASE_URL=https://${DOMAIN:-box.yourdomain.com}"
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "-> Installing Docker..."
  curl -fsSL https://get.docker.com | sh
  sudo usermod -aG docker "$USER" || true
fi

echo "-> Building Company in a Box Computer-Use container..."
docker build -f "$REPO_DIR/deploy/Dockerfile.computer-use" -t company-in-a-box-vm "$REPO_DIR"

echo "-> Starting companyos-vm bound to 127.0.0.1:4747 with persistent /app/data volume..."
docker rm -f companyos-vm >/dev/null 2>&1 || true
docker run -d \
  --name companyos-vm \
  --restart unless-stopped \
  --env-file "$ENV_FILE" \
  -v companyos-data:/app/data \
  -p 127.0.0.1:4747:4747 \
  company-in-a-box-vm

if [[ -n "$DOMAIN" ]]; then
  if ! command -v caddy >/dev/null 2>&1; then
    echo "-> Installing Caddy for automatic HTTPS..."
    sudo apt-get update -qq
    sudo apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    sudo apt-get update -qq && sudo apt-get install -y -qq caddy
  fi

  echo "-> Configuring Caddy HTTPS reverse proxy for $DOMAIN..."
  sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
${DOMAIN} {
  reverse_proxy 127.0.0.1:4747
}
EOF
  sudo systemctl reload caddy || sudo systemctl restart caddy
fi

echo "-> Waiting for /healthz..."
for i in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:4747/healthz >/dev/null 2>&1; then
    echo "Company in a Box VM + Computer-Use seat is LIVE!"
    if [[ -n "$DOMAIN" ]]; then
      echo "  Studio UI  : https://${DOMAIN}/#/studio"
      echo "  The House  : https://${DOMAIN}/house"
      echo "  Remote MCP : https://${DOMAIN}/api/os/mcp"
    else
      echo "  Local URL  : http://127.0.0.1:4747/#/studio"
    fi
    exit 0
  fi
  sleep 1
done

echo "Container started, but /healthz did not answer in 30s. Check: docker logs companyos-vm"
exit 1
