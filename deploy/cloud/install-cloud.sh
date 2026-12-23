#!/usr/bin/env bash
# YakkBot in the cloud, in one command, on a fresh Ubuntu or Debian server (a VPS, an old PC, a home server).
#
#   git clone https://github.com/deezi74/YakkBot.git && cd YakkBot
#   sudo bash deploy/cloud/install-cloud.sh --domain yakk.example.com     # https at your domain
#   sudo bash deploy/cloud/install-cloud.sh                                # no domain: http on port 8787
#
# Options:
#   --domain NAME        your domain (its DNS A record points at this server); gives https
#   --no-local-models    leave out llama.cpp (cloud models only, a smaller and faster build)
#   --update             pull the newest code and rebuild, keeping settings and data
#
# It installs Docker if it is missing, writes deploy/cloud/.env with a long random passphrase (kept on
# a rerun), builds YakkBot and starts it, and starts it again after a reboot. Data stays in a Docker
# volume (yakkbot-data) across updates.
set -euo pipefail
cd "$(dirname "$0")"

say()  { printf '\033[1;38;5;208m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33mwarning:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31merror:\033[0m %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

DOMAIN=""; LOCAL_MODELS=1; UPDATE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:-}"; shift 2 ;;
    --domain=*) DOMAIN="${1#*=}"; shift ;;
    --no-local-models) LOCAL_MODELS=0; shift ;;
    --update) UPDATE=1; shift ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
done
if [ -n "$DOMAIN" ] && ! printf '%s' "$DOMAIN" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$'; then die "That does not look like a domain: $DOMAIN"; fi
[ "$(id -u)" = 0 ] || die "Run it with sudo (it installs Docker and starts a service)."

# ---- Docker ----
if ! have docker || ! docker compose version >/dev/null 2>&1; then
  say "Installing Docker"
  if have apt-get; then
    apt-get update -qq
    apt-get install -y -qq docker.io >/dev/null
    apt-get install -y -qq docker-compose-v2 >/dev/null 2>&1 || apt-get install -y -qq docker-compose-plugin >/dev/null 2>&1 || true
  fi
  docker compose version >/dev/null 2>&1 || die "Docker with 'docker compose' is needed. Install it (https://docs.docker.com/engine/install/) and run this again."
  systemctl enable --now docker >/dev/null 2>&1 || true
fi

if [ "$UPDATE" = 1 ] && [ -d ../../.git ]; then say "Getting the newest YakkBot"; git -C ../.. pull --ff-only; fi

# ---- settings ----
ENVF=.env
setv() { # setv KEY VALUE: set or replace a line in .env
  if grep -q "^$1=" "$ENVF" 2>/dev/null; then sed -i "s|^$1=.*|$1=$2|" "$ENVF"; else printf '%s=%s\n' "$1" "$2" >> "$ENVF"; fi
}
NEW_PASS=""
if [ ! -f "$ENVF" ]; then
  umask 077
  NEW_PASS="$(head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 24)"
  cat > "$ENVF" <<EOT
# YakkBot cloud settings. Everything in .env.example works here too. After a change:
#   sudo docker compose --profile https up -d      (or without --profile https when there is no domain)
YAKK_PASSWORD=$NEW_PASS
YAKK_OWNER=Owner
YAKK_SHELL_APPROVAL=risky
# Model keys can also be added in the app (Settings > AI models):
# ANTHROPIC_API_KEY=
# OPENAI_API_KEY=
# OPENROUTER_API_KEY=
EOT
fi
chmod 600 "$ENVF"
setv LOCAL_MODELS "$LOCAL_MODELS"
if [ -n "$DOMAIN" ]; then
  setv DOMAIN "$DOMAIN"; setv APP_URL "https://$DOMAIN"; setv SERVER_URL "https://$DOMAIN"
  setv YAKK_TRUST_PROXY 1; setv YAKK_BIND 127.0.0.1
  PROFILE=(--profile https)
else
  DOMAIN="$(grep '^DOMAIN=' "$ENVF" | cut -d= -f2- || true)"
  if [ -n "$DOMAIN" ]; then PROFILE=(--profile https)
  else setv YAKK_BIND 0.0.0.0; setv YAKK_TRUST_PROXY 0; PROFILE=(); fi
fi

# ---- build and start ----
say "Building YakkBot (a few minutes the first time)"
docker compose "${PROFILE[@]}" build
say "Starting YakkBot"
docker compose "${PROFILE[@]}" up -d

for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8787/api/health >/dev/null 2>&1; then break; fi
  sleep 2
done
curl -fsS http://127.0.0.1:8787/api/health >/dev/null 2>&1 || { docker compose logs --tail 40 yakkbot; die "YakkBot did not start. The lines above say why."; }

IP="$(curl -fsS -4 --max-time 5 https://api.ipify.org 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}')"
echo
say "YakkBot is running."
if [ -n "$DOMAIN" ]; then
  echo "    Open:        https://$DOMAIN"
  echo "    (The certificate arrives within a minute once $DOMAIN points at ${IP:-this server} and ports 80 and 443 are open.)"
else
  echo "    Open:        http://${IP:-<this server>}:8787"
  warn "Without a domain the connection is not encrypted. Add one with --domain, or reach it privately with Tailscale."
fi
if [ -n "$NEW_PASS" ]; then echo "    Passphrase:  $NEW_PASS"; else echo "    Passphrase:  the one in $(pwd)/.env (YAKK_PASSWORD)"; fi
echo "    On your phone and PC: open that address and sign in. In the YakkBot Windows app: tray icon > My cloud server."
echo "    Update later: sudo bash deploy/cloud/install-cloud.sh --update"
