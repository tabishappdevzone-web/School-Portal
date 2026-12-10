#!/usr/bin/env bash
# One-time preparation of a fresh Ubuntu 24.04 server for School Portal staging.
# Run as root on the server:  bash server-setup.sh
# Installs Docker, opens only SSH/HTTP/HTTPS, adds 2 GB swap (ClamAV needs memory), turns on
# automatic security updates and switches SSH to key-only sign-in.
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then echo "Run as root." >&2; exit 1; fi
if ! grep -q 'VERSION_ID="24.04"' /etc/os-release; then echo "Warning: tested on Ubuntu 24.04 only." >&2; fi
if [ ! -s /root/.ssh/authorized_keys ]; then
  echo "No SSH key in /root/.ssh/authorized_keys. Add your key first, or you would be locked out." >&2; exit 1
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get upgrade -yq
apt-get install -yq ca-certificates curl gnupg ufw unattended-upgrades fail2ban

# Docker Engine + compose plugin from Docker's own apt repository
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
. /etc/os-release
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update -q
apt-get install -yq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker

# Container logs: keep them from filling the disk
cat > /etc/docker/daemon.json <<'JSON'
{ "log-driver": "json-file", "log-opts": { "max-size": "20m", "max-file": "5" } }
JSON
systemctl restart docker

# 2 GB swap
if ! swapon --show | grep -q .; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# Firewall: SSH, HTTP (certificate check + redirect), HTTPS (incl. HTTP/3)
ufw default deny incoming
ufw default allow outgoing
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow 443/udp
ufw --force enable

# SSH: keys only
cat > /etc/ssh/sshd_config.d/10-school-portal.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
CONF
systemctl reload ssh || systemctl reload sshd

# Automatic security updates
dpkg-reconfigure -f noninteractive unattended-upgrades

mkdir -p /opt/school-portal
echo
echo "Server ready. Docker: $(docker --version)"
echo "Next: copy the code to /opt/school-portal and create deploy/.env.production (docs/operations/staging.md)."
