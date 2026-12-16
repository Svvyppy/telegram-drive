#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
    echo "Run this installer with sudo" >&2
    exit 1
fi

repo=${1:-Svvyppy/telegram-drive}
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
source_dir=$(dirname "$script_dir")
deploy_dir=/opt/telegram-drive-deploy

apt-get update
apt-get install -y python3-flask gunicorn
getent group familyshare >/dev/null
test -f /etc/telegram-drive.env || {
    echo "Create /etc/telegram-drive.env first (see README)" >&2
    exit 1
}
if ! id -u telegram-drive >/dev/null 2>&1; then
    adduser --system --group --no-create-home telegram-drive
fi

install -d -m 0755 "$deploy_dir/releases" /usr/local/lib/telegram-drive
if [ ! -e "$deploy_dir/current" ] && [ -f /opt/telegram-drive/app.py ]; then
    ln -sfn /opt/telegram-drive "$deploy_dir/current"
fi

install -m 0644 "$source_dir/telegram-drive.service" /etc/systemd/system/
install -d -m 0755 /etc/systemd/system/telegram-drive.service.d
printf '[Service]\nWorkingDirectory=%s/current\n' "$deploy_dir" \
    > /etc/systemd/system/telegram-drive.service.d/release.conf

install -m 0644 "$script_dir/update.py" /usr/local/lib/telegram-drive/update.py
install -m 0644 "$script_dir/telegram-drive-update.service" "$script_dir/telegram-drive-update.timer" \
    "$script_dir/telegram-drive-ngrok.service" /etc/systemd/system/
printf 'GITHUB_REPOSITORY=%s\n' "$repo" > /etc/telegram-drive-update.env

systemctl daemon-reload
systemctl enable telegram-drive.service
systemctl enable --now telegram-drive-update.timer
systemctl start telegram-drive-update.service
