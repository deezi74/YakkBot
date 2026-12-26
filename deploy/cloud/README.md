# YakkBot in the cloud

Run YakkBot on a server and use it from anywhere: your phone's browser, the YakkBot Windows app
(tray icon > Runs on > My cloud server) or any computer. Your bots keep working while your phone
and PC are off.

## One command

On a fresh Ubuntu or Debian server (1 GB of memory is enough with cloud models; local models need more):

```bash
git clone https://github.com/deezi74/YakkBot.git && cd YakkBot
sudo bash deploy/cloud/install-cloud.sh --domain yakk.example.com
```

1. Point your domain's DNS A record at the server first, and open ports 80 and 443 in its firewall.
2. The script prints the address and the passphrase. Sign in there, then add a model key in
   Settings > AI models (or put it in `deploy/cloud/.env`).

No domain? Leave out `--domain`: YakkBot then answers on `http://<server>:8787`, unencrypted. Use it
that way only through a private network such as [Tailscale](https://tailscale.com) (install it on the
server and your phone, then open `http://<server's Tailscale name>:8787`).

Options: `--no-local-models` (smaller build, cloud models only), `--update` (newest code, same data).

## What it sets up

- `Dockerfile` (repo root): the same one-file server the phone app runs, the chat app, and llama.cpp's
  `llama-server` for GGUF models (x64 and ARM64 where llama.cpp publishes a build). Data in `/data`.
- `docker-compose.yml`: YakkBot, plus Caddy for https when there is a domain.
- `.env` (made here, mode 600): the passphrase and settings. Every setting in `.env.example` works.

## Safety

- It refuses to start reachable from the network without a passphrase, and in cloud mode the
  passphrase must have 12 characters or more. Wrong guesses are slowed down per address.
- With a domain, YakkBot itself listens on the server only (127.0.0.1); Caddy is the way in and
  `YAKK_TRUST_PROXY=1` lets YakkBot see the real address behind it.
- The bots' shell runs inside the container, not on the server itself. Keep
  `YAKK_SHELL_APPROVAL=risky` (or `always`).

## By hand

```bash
docker build -t yakkbot .
docker run -d --name yakkbot --restart unless-stopped -p 8787:8787 -v yakkbot-data:/data \
  -e YAKK_PASSWORD='a long passphrase of your own' yakkbot
```

Logs: `sudo docker compose logs -f yakkbot` (in `deploy/cloud`). Backups: the `yakkbot-data` volume.
