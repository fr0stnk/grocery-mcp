#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${GROCERY_SENTINEL_ENV:?Path to the Sentinel Compose environment file}"
: "${GROCERY_BACKUP_DIR:?Path to the encrypted backup staging directory}"
: "${GROCERY_SFTP_CONFIG:?Path to a private SSH configuration}"
: "${GROCERY_SFTP_HOST:?SSH host alias for the private off-host storage}"
: "${GROCERY_SFTP_DIR:?Dedicated remote backup directory}"
project=${GROCERY_SENTINEL_PROJECT:-grocery-sentinel}
keep=${GROCERY_BACKUP_KEEP:-14}
name_pattern='^grocery-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{8}\.db\.enc$'
[[ $keep =~ ^[1-9][0-9]?$ && $GROCERY_SFTP_HOST =~ ^[[:alnum:]][[:alnum:].-]*$ &&
   $GROCERY_SFTP_DIR =~ ^/?[[:alnum:]_][[:alnum:]_./-]*$ ]] || {
  echo 'Invalid retention, SFTP host or remote directory' >&2
  exit 2
}

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
compose=(docker compose --project-name "$project" --env-file "$GROCERY_SENTINEL_ENV" -f "$repo/compose.sentinel.yaml" --profile backup)
sftp_batch=(sftp -q -F "$GROCERY_SFTP_CONFIG" -oBatchMode=yes -oStrictHostKeyChecking=yes -oConnectTimeout=10
  -oServerAliveInterval=10 -oServerAliveCountMax=2 -b - "$GROCERY_SFTP_HOST")

export GROCERY_BACKUP_DIR
cd -- "$GROCERY_BACKUP_DIR"
exec 9>.backup.lock
flock -n 9

retained_names() {
  LC_ALL=C sort -ru | awk -v keep="$keep" 'NR > keep'
}

sftp_run() {
  { printf 'cd %s\n' "$GROCERY_SFTP_DIR"; cat; } | "${sftp_batch[@]}"
}

case ${1:-} in
  backup)
    name=$("${compose[@]}" run --rm -T --no-deps backup snapshot </dev/null)
    [[ $name =~ $name_pattern ]]
    # Keep the newest local archives even if this run cannot reach remote storage.
    for file in grocery-*.db.enc; do
      [[ $file =~ $name_pattern ]] && printf '%s\n' "$file"
    done | retained_names | while IFS= read -r old; do rm -- "$old" "$old.sha256"; done

    printf 'put %s %s.upload\nput %s.sha256 %s.sha256.upload\nrename %s.sha256.upload %s.sha256\nrename %s.upload %s\n' \
      "$name" "$name" "$name" "$name" "$name" "$name" "$name" "$name" | sftp_run >/dev/null

    remote_files=$(printf 'ls -1 grocery-*.db.enc\n' | sftp_run)
    printf '%s\n' "$remote_files" | { grep -E "$name_pattern" || true; } | retained_names | while IFS= read -r old; do
      printf 'rm %s\n-rm %s.sha256\n' "$old" "$old"
    done | sftp_run >/dev/null
    printf '%s\n' "$name"
    ;;
  restore)
    name=${2:-}
    [[ $name =~ $name_pattern ]] || { echo 'Provide a valid archive name' >&2; exit 2; }
    [[ ! -e $name && ! -e $name.sha256 ]] || { echo 'Use an empty restore staging directory' >&2; exit 2; }
    printf 'get %s %s.download\nget %s.sha256 %s.sha256.download\n' "$name" "$name" "$name" "$name" | sftp_run >/dev/null
    chmod 600 -- "$name.download" "$name.sha256.download"
    chown --reference=. -- "$name.download" "$name.sha256.download"
    mv -- "$name.download" "$name"
    mv -- "$name.sha256.download" "$name.sha256"
    "${compose[@]}" run --rm -T --no-deps backup restore "$name" </dev/null
    ;;
  *)
    echo 'Usage: sentinel-backup.sh backup | restore ARCHIVE' >&2
    exit 2
    ;;
esac
