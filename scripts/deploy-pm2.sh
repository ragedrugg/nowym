#!/usr/bin/env bash
# Запускать из чистого клона рядом с рабочим каталогом, не из самого APP.
set -euo pipefail
umask 077
app=/home/rage/nowym
release=$(cd "$(dirname "$0")/.." && pwd -P)
sha=${1:?expected full commit SHA}
[[ $sha =~ ^[0-9a-f]{40}$ && $release == /home/rage/.nowym-stage-* && $release != "$app" ]]
cd /home/rage
exec 9>.nowym-deploy.lock
flock -n 9
[[ -d $app && ! -L $app && -f $app/.env && -f $app/src/main.ts ]]
backup=$(mktemp -d /home/rage/.nowym-backup-XXXXXXXX)
echo "BACKUP: $backup/nowym"
check_tree() {
  test "$(git rev-parse HEAD)" = "$sha"
  git diff --quiet HEAD --
  test -z "$(git ls-files --others -- src assets scripts test)"
}
health() {
  curl -kfSs --max-time 4 -o /dev/null "$url"
}
url=$(cd "$app" && node --env-file=.env --input-type=module -e '
  import {getSettings} from "./src/settings.ts";
  const s=getSettings();
  const host=s.WEBAPP_HOST==="0.0.0.0"?"127.0.0.1":s.WEBAPP_HOST==="::"?"[::1]":s.WEBAPP_HOST;
  console.log(`${s.WEBHOOK_SSL_CERT&&s.WEBHOOK_SSL_KEY?"https":"http"}://${host}:${s.WEBAPP_PORT}/health`);')
health
pid=$(pm2 pid nowym-ts)
[[ $pid =~ ^[1-9][0-9]*$ && $(readlink -f "/proc/$pid/cwd") == "$app" ]]
cd "$release"
check_tree
npm ci --no-fund --no-audit
npm run typecheck
npm run lint >"$backup/lint.log" 2>&1 || { tail -30 "$backup/lint.log"; exit 1; }
npm test >"$backup/tests.log" 2>&1 || { tail -40 "$backup/tests.log"; exit 1; }
tail -9 "$backup/tests.log"
npm run smoke
node --expose-gc scripts/bench-album.mjs
check_tree
cd /home/rage
rollback() {
  trap - EXIT INT TERM HUP
  echo 'ROLLBACK'
  if [[ -d $backup/nowym ]]; then
    if [[ -d $app ]]; then
      pm2 stop nowym-ts || true
      mv -T "$app" "$release"
    fi
    mv -T "$backup/nowym" "$app"
  fi
  cd "$app"
  pm2 restart nowym-ts
  exit 1
}
trap rollback EXIT
trap 'exit 1' INT TERM HUP
pm2 stop nowym-ts
# Локальные настройки, сертификаты и данные вне дерева релиза.
shopt -s dotglob nullglob
for path in "$app"/*; do
  name=${path##*/}
  [[ $name == .git || $name == node_modules || $name == dist || -e $release/$name || -L $release/$name ]] && continue
  cp -a -- "$path" "$release/"
done
cmp -s "$app/.env" "$release/.env"
mv -T "$app" "$backup/nowym"
mv -T "$release" "$app"
cd "$app"
check_tree
pm2 restart nowym-ts
sleep 10
new=$(pm2 pid nowym-ts)
[[ $new =~ ^[1-9][0-9]*$ && $new != "$pid" && $(readlink -f "/proc/$new/cwd") == "$app" ]]
health
sleep 10
test "$(pm2 pid nowym-ts)" = "$new"
health
check_tree
trap - EXIT INT TERM HUP
echo "INSTALLED: $sha PID: $new BACKUP: $backup/nowym"
git status --short --branch --untracked-files=no
