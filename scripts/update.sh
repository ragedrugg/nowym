#!/usr/bin/env bash
# автообновление бота с GitHub прямо на сервере. Пригоден для cron: без вопросов
# и read, весь вывод в stdout/stderr с таймстампом. Схема: fetch → fast-forward до
# origin/<ветка> (или точный --sha) → npm ci только если изменился package-lock.json
# → typecheck + npm test → рестарт pm2 → /health. Любой сбой ПОСЛЕ переключения
# дерева — автоматический откат на прежний коммит (с повторным npm ci, если локфайл
# менялся) и рестарт, код возврата ≠ 0.
#
#   ./scripts/update.sh                          # ветка: NOWYM_UPDATE_BRANCH, иначе текущая
#   ./scripts/update.sh gramio                   # конкретная ветка
#   ./scripts/update.sh --sha <commit>           # точный коммит (должен входить в origin/<ветка>)
#   ./scripts/update.sh --sha <commit> --force   # откат на старый коммит руками (не ff)
#
# ключи: --force (грязное дерево ок и затирается; не-ff переключение через
#          reset --hard; уже стоим на цели — всё равно проверки и рестарт),
#        --skip-checks (без typecheck/тестов), --skip-install (не запускать npm ci),
#        --no-snapshot (не делать копию дерева для rollback.sh).
#
# перед переключением кладёт копию дерева <корень>.prev-<STAMP> (формат
# scripts/rollback.sh) и пишет состояние в <корень>.update-state: OLD_SHA/NEW_SHA/STAMP.
# Ручной откат: scripts/update.sh --sha <OLD_SHA> --force или scripts/rollback.sh <STAMP>.
#
# cron (от пользователя, которому принадлежит дерево; PATH нужен, если node/pm2
# стоят не в /usr/bin — nvm и т.п.):
#   */10 * * * * PATH=/usr/local/bin:$PATH /home/rage/nowym/scripts/update.sh >> /var/log/nowym-update.log 2>&1
#
# переменные окружения (все опциональны):
#   NOWYM_UPDATE_BRANCH     ветка по умолчанию, если позиционный аргумент не задан
#   NOWYM_PM2_NAME          имя приложения pm2 (nowym-ts)
#   NOWYM_PM2_USER          под root вызывать `sudo -u <имя> pm2` (по умолчанию пусто:
#                           pm2 от текущего пользователя, у root PM2_HOME=/root/.pm2)
#   NOWYM_HEALTH_URL        готовый URL; по умолчанию считается из .env (WEBAPP_HOST/PORT, TLS)
#   NOWYM_HEALTH_CURL_OPTS  доп. ключи curl для health (например -k уже есть)
#   NOWYM_UPDATE_LOCK       файл блокировки (по умолчанию /run/lock/nowym-update.lock)
#   NOWYM_UPDATE_STATE      файл состояния (по умолчанию <корень>.update-state)
#   NOWYM_UPDATE_KEEP       сколько копий .prev-<STAMP> держать (по умолчанию 2)
#
# код возврата: 0 — стоим на цели (обновлено или уже стояли); 1 — сбой, после
# переключения дерева выполнен откат (в логе строки «ОТКАТ»).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT"

log() { echo "[$(date -Iseconds)] $*"; }
logerr() { echo "[$(date -Iseconds)] $*" >&2; }
die() { logerr "ОШИБКА: $*"; exit 1; }

PM2_NAME="${NOWYM_PM2_NAME:-nowym-ts}"
PM2_USER="${NOWYM_PM2_USER:-}"
PM2_CONFIG="ecosystem.config.cjs"
STATE_FILE="${NOWYM_UPDATE_STATE:-$ROOT.update-state}"
KEEP="${NOWYM_UPDATE_KEEP:-2}"
OLD="" TARGET="" SNAP="" STAMP="" NEW_PID="" HEALTH_URL="" LOG="$(mktemp)"
changed=0      # дерево уже переключено на цель: при сбое нужен откат
installed=0    # npm ci уже запускался: node_modules мог быть пересобран

# --- разбор аргументов ---
BRANCH="" SHA="" FORCE=0 SKIP_CHECKS=0 SKIP_INSTALL=0 SNAPSHOT=1
while [ $# -gt 0 ]; do
  case $1 in
    --sha) [ $# -ge 2 ] || die "--sha: нет аргумента"; SHA="$2"; shift 2 ;;
    --sha=*) SHA="${1#--sha=}"; shift ;;
    --force) FORCE=1; shift ;;
    --skip-checks) SKIP_CHECKS=1; shift ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    --no-snapshot) SNAPSHOT=0; shift ;;
    -h|--help) sed -n '2,/^set -euo pipefail/p' "$0" | sed '$d;s/^#//;s/^ //'; exit 0 ;;
    -*) die "неизвестный ключ $1 (--help — справка)" ;;
    *) [ -z "$BRANCH" ] || die "лишний аргумент: $1"; BRANCH="$1"; shift ;;
  esac
done
BRANCH="${BRANCH:-${NOWYM_UPDATE_BRANCH:-}}"

# --- pm2 от нужного пользователя (как в rollback.sh) ---
pm2u() {
  if [ -n "$PM2_USER" ] && [ "$(id -u)" -eq 0 ]; then sudo -u "$PM2_USER" pm2 "$@"
  elif [ "$(id -u)" -eq 0 ]; then PM2_HOME="${PM2_HOME:-/root/.pm2}" pm2 "$@"   # pm2 прода работает от root
  else pm2 "$@"
  fi
}

# --- preflight: ничего ещё не тронуто, можно просто выйти ---
for c in git node npm pm2 curl; do
  command -v "$c" >/dev/null 2>&1 || die "нет $c в PATH (в cron PATH минимален — задайте PATH в crontab)"
done
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "$ROOT — не git-репозиторий"
[ -f "$PM2_CONFIG" ] || die "нет $PM2_CONFIG"
if command -v docker >/dev/null 2>&1 && [ -n "$(docker compose ps -q bot 2>/dev/null || true)" ]; then
  die "бот запущен через docker compose — этот скрипт только для pm2"
fi
if [ "$(id -u)" -eq 0 ] && [ "$(stat -c %u . 2>/dev/null || echo 0)" -ne 0 ]; then
  logerr "ВНИМАНИЕ: запуск от root, дерево принадлежит другому пользователю: git может отказаться (safe.directory), npm ci создаст root-owned node_modules"
fi

# --- защита от параллельного запуска (как в backup.sh) ---
LOCK_FILE="${NOWYM_UPDATE_LOCK:-/run/lock/nowym-update.lock}"
if command -v flock >/dev/null 2>&1; then
  { exec 9>"$LOCK_FILE"; } 2>/dev/null || { LOCK_FILE="${TMPDIR:-/tmp}/nowym-update.lock"; exec 9>"$LOCK_FILE"; }
  flock -n 9 || die "другой update/deploy уже идёт (lock $LOCK_FILE)"
else
  logerr "flock не найден — защита от параллельных запусков отключена"
fi

# --- ветка: аргумент → NOWYM_UPDATE_BRANCH → текущая → (detached) ветка на текущем коммите ---
if [ -z "$BRANCH" ]; then BRANCH="$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)"; fi
if [ -z "$BRANCH" ]; then
  BRANCH="$(git for-each-ref --points-at HEAD --format='%(refname:short)' refs/remotes/origin | grep -v '^origin/HEAD$' | head -n1 || true)"
  BRANCH="${BRANCH#origin/}"
  [ -n "$BRANCH" ] || { BRANCH="$(git symbolic-ref --quiet --short refs/remote/origin/HEAD 2>/dev/null || true)"; BRANCH="${BRANCH#origin/}"; }
fi
[[ $BRANCH =~ ^[A-Za-z0-9._/-]+$ ]] || die "не понял имя ветки «$BRANCH»"

# --- fetch и цель ---
log "fetch origin/$BRANCH"
git fetch --quiet --prune origin "+refs/heads/$BRANCH:refs/remotes/origin/$BRANCH" \
  || die "fetch origin/$BRANCH не удался (сеть, доступ, имя ветки?)"
REMOTE="origin/$BRANCH"
git rev-parse --verify --quiet "$REMOTE^{commit}" >/dev/null || die "после fetch нет $REMOTE"
if [ -n "$SHA" ]; then
  TARGET="$(git rev-parse --verify --quiet "$SHA^{commit}")" || die "--sha $SHA: коммит не найден после fetch"
  git merge-base --is-ancestor "$TARGET" "$REMOTE" || die "--sha ${TARGET:0:7} не входит в $REMOTE"
else
  TARGET="$(git rev-parse "$REMOTE")"
fi
OLD="$(git rev-parse HEAD)"

# untracked-файлы (бэкапы конфигов и т.п.) fast-forward не трогает и не требует --force;
# если такой файл столкнётся с входящим из ветки, merge --ff-only сам откажется — дерево не изменится
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  [ "$FORCE" = 1 ] || { git status --short | head -20 >&2; die "рабочее дерево грязное (изменены отслеживаемые файлы), локальные правки затрутся. Поправьте/закоммитьте или запустите с --force"; }
  logerr "ВНИМАНИЕ: дерево грязное, --force: локальные правки будут затёрты"
fi
if [ "$OLD" = "$TARGET" ] && [ "$FORCE" = 0 ]; then
  log "уже на ${TARGET:0:7} (ветка $BRANCH) — ничего не делаю"
  exit 0
fi

# --- health URL из .env (как deploy-pm2.sh) — считаем до изменений, чтобы не искать виноватых после ---
if [ -n "${NOWYM_HEALTH_URL:-}" ]; then
  HEALTH_URL="$NOWYM_HEALTH_URL"
else
  HEALTH_URL="$(node --env-file=.env --input-type=module -e '
    import {getSettings} from "./src/settings.ts";
    const s=getSettings();
    const host=s.WEBAPP_HOST==="0.0.0.0"?"127.0.0.1":s.WEBAPP_HOST==="::"?"[::1]":s.WEBAPP_HOST;
    console.log(`${s.WEBHOOK_SSL_CERT&&s.WEBHOOK_SSL_KEY?"https":"http"}://${host}:${s.WEBAPP_PORT}/health`);')" \
    || die "не удалось посчитать health URL из .env (нет .env / неполный / сломан src/settings.ts) — задайте NOWYM_HEALTH_URL"
fi
health() { curl -kfs --max-time 5 ${NOWYM_HEALTH_CURL_OPTS:-} "$HEALTH_URL" >/dev/null; }  # shellcheck disable=SC2086 — молча: URL печатаем в своей ошибке
if health; then log "до обновления: health OK ($HEALTH_URL)"
else logerr "до обновления бот НЕ отвечает на health ($HEALTH_URL) — обновляю всё равно"; fi

# --- откат: срабатывает на любой ненулевой выход после changed=1, сам не рекурсивирует ---
wait_health() {  # $1 — секунд, $2 — pid, который должен смениться (пусто — любой)
  local deadline=$(( $(date +%s) + $1 )) pid
  while :; do
    pid="$(pm2u pid "$PM2_NAME" 2>/dev/null || echo 0)"
    if [[ $pid =~ ^[1-9][0-9]*$ ]] && [ "$pid" != "${2:-}" ] && health; then NEW_PID="$pid"; return 0; fi
    [ "$(date +%s)" -lt "$deadline" ] || return 1
    sleep 3
  done
}
need_install() {  # $1 — от, $2 — к: npm ci нужен, если локфайл отличается или node_modules нет
  [ "$SKIP_INSTALL" = 0 ] || return 1
  [ -d node_modules ] || return 0
  ! git diff --quiet "$1" "$2" -- package-lock.json
}
rollback() {
  changed=0   # второй раз сюда не зайдём, даже если откат сам упадёт
  set +e
  logerr "ОТКАТ: сбой после переключения на ${TARGET:0:7} — возвращаю ${OLD:0:7}"
  if git reset --quiet --hard "$OLD"; then
    if [ "$installed" = 1 ] || need_install "$TARGET" "$OLD"; then
      logerr "откат: npm ci по прежнему package-lock.json"
      npm ci --no-fund --no-audit || logerr "откат: npm ci упал — node_modules может быть битый"
    fi
    if [[ "$(pm2u pid "$PM2_NAME" 2>/dev/null)" =~ ^[1-9][0-9]*$ ]]; then pm2u restart "$PM2_NAME" >/dev/null 2>&1
    else pm2u start "$PM2_CONFIG" >/dev/null 2>&1; fi
    if wait_health 90 ""; then
      logerr "ОТКАТ ВЫПОЛНЕН: обновление на ${TARGET:0:7} НЕ установлено, работает прежний ${OLD:0:7}. Причина — выше в логе. Копия дерева: ${SNAP:-нет}"
    else
      logerr "ОТКАТ НЕ ЗАВЕРШЁН: ${OLD:0:7} не отвечает на health — разберитесь руками: pm2 logs $PM2_NAME; копия дерева: ${SNAP:-нет} (scripts/rollback.sh $STAMP)"
    fi
  else
    logerr "ОТКАТ НЕ ЗАВЕРШЁН: git reset на $OLD упал — дерево в неизвестном состоянии, чините руками; копия дерева: ${SNAP:-нет}"
  fi
}
on_exit() {
  local code=$?
  trap - EXIT INT TERM HUP
  rm -f "$LOG"
  if [ "$changed" = 1 ]; then
    [ "$code" -ne 0 ] || code=1
    rollback
  elif [ -n "$SNAP" ] && [ "$code" -ne 0 ]; then
    rm -rf -- "$SNAP"   # до переключения не дошли — копия не нужна
  fi
  exit "$code"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# --- снимок и состояние ДО переключения: rollback.sh ждёт <корень>.prev-<STAMP> ---
STAMP="$(date +%Y%m%d-%H%M%S)"
if [ "$SNAPSHOT" = 1 ] && [ "$OLD" != "$TARGET" ]; then
  SNAP="$ROOT.prev-$STAMP"
  if cp -a "$ROOT" "$SNAP" && touch "$SNAP/.nowym-update-snapshot"; then
    log "копия дерева для rollback.sh: $SNAP"
  else
    rm -rf -- "$SNAP"; SNAP=""
    logerr "не смог скопировать дерево — rollback.sh <STAMP> после этого обновления не сработает, откат только git-ом"
  fi
fi
( umask 077; printf 'OLD_SHA=%s\nNEW_SHA=%s\nBRANCH=%s\nSTAMP=%s\nSNAPSHOT=%s\nAT=%s\n' \
  "$OLD" "$TARGET" "$BRANCH" "$STAMP" "$SNAP" "$(date -Iseconds)" ) >"$STATE_FILE" 2>/dev/null \
  || logerr "не смог записать $STATE_FILE — продолжаю"

# --- переключение дерева: без --force только fast-forward, с --force reset --hard ---
log "обновление: ${OLD:0:7} → ${TARGET:0:7} (ветка $BRANCH)"
if git show-ref --verify --quiet "refs/heads/$BRANCH"; then
  if [ "$FORCE" = 1 ]; then git checkout --quiet -f "$BRANCH" || die "checkout $BRANCH упал"
  else git checkout --quiet "$BRANCH" || die "checkout $BRANCH упал (локальные правки мешают?)"; fi
else
  git checkout --quiet -b "$BRANCH" --track "origin/$BRANCH" || die "не смог создать ветку $BRANCH"
fi
if [ "$(git rev-parse HEAD)" != "$TARGET" ]; then
  if [ "$FORCE" = 1 ]; then
    git reset --quiet --hard "$TARGET" || die "git reset --hard упал"
  else
    # merge --ff-only на предка молча ничего не делает, поэтому проверяем явно
    git merge-base --is-ancestor HEAD "$TARGET" \
      || die "$BRANCH не fast-forward до ${TARGET:0:7} (переписанная история, локальные коммиты или откат на старый коммит) — нужен --force"
    git merge --quiet --ff-only "$TARGET" 2>&1 || die "git merge --ff-only упал"
  fi
fi
[ "$(git rev-parse HEAD)" = "$TARGET" ] || die "после переключения HEAD не на цели"
git branch --quiet --set-upstream-to="origin/$BRANCH" "$BRANCH" 2>/dev/null || true
changed=1

# --- зависимости: только если package-lock.json изменился ---
if need_install "$OLD" "$TARGET"; then
  log "package-lock.json изменился → npm ci"
  installed=1
  npm ci --no-fund --no-audit || die "npm ci упал"
else
  log "npm ci пропускаю: $([ "$SKIP_INSTALL" = 1 ] && echo '--skip-install' || echo 'package-lock.json не менялся')"
fi

# --- проверки ---
if [ "$SKIP_CHECKS" = 0 ]; then
  [ -x node_modules/.bin/tsc ] || die "нет node_modules/.bin/tsc (devDependencies не установлены: npm ci --include=dev) или запустите с --skip-checks"
  log "typecheck"
  npm run --silent typecheck || die "typecheck упал"
  log "npm test"
  npm run --silent test >"$LOG" 2>&1 || { tail -40 "$LOG" >&2; die "тесты упали"; }
  tail -9 "$LOG"
else
  log "проверки пропущены (--skip-checks)"
fi

# --- рестарт и health (как deploy-pm2.sh: новый pid, health, 10с устояться, health ещё раз) ---
OLD_PID="$(pm2u pid "$PM2_NAME" 2>/dev/null || true)"
if [[ $OLD_PID =~ ^[1-9][0-9]*$ ]]; then
  log "pm2 restart $PM2_NAME"
  pm2u restart "$PM2_NAME" >"$LOG" 2>&1 || { tail -20 "$LOG" >&2; die "pm2 restart упал"; }
else
  log "pm2 start $PM2_CONFIG (процесс $PM2_NAME ещё не зарегистрирован)"
  pm2u start "$PM2_CONFIG" >"$LOG" 2>&1 || { tail -20 "$LOG" >&2; die "pm2 start упал"; }
fi
wait_health 90 "$OLD_PID" || die "бот не поднялся за 90с после рестарта: health $HEALTH_URL не отвечает или pid не сменился — pm2 logs $PM2_NAME"
sleep 10
[ "$(pm2u pid "$PM2_NAME")" = "$NEW_PID" ] || die "бот перезапускается (crash-loop?) — pm2 logs $PM2_NAME"
health || die "health отвалился через 10с после старта — pm2 logs $PM2_NAME"
cwd="$(readlink -f "/proc/$NEW_PID/cwd" 2>/dev/null || true)"
[ -z "$cwd" ] || [ "$cwd" = "$ROOT" ] || logerr "ВНИМАНИЕ: pm2-процесс $PM2_NAME работает из $cwd, а не из $ROOT"

# --- успех ---
changed=0
shopt -s nullglob
snaps=()
for d in "$ROOT".prev-*; do
  if [ -f "$d/.nowym-update-snapshot" ]; then snaps+=("$d"); fi   # чужие .prev-* не трогаем
done
shopt -u nullglob
if [ "${#snaps[@]}" -gt "$KEEP" ]; then
  for d in "${snaps[@]:0:$(( ${#snaps[@]} - KEEP ))}"; do log "удаляю старую копию $d"; rm -rf -- "$d"; done
fi
log "health: OK ($HEALTH_URL), pid $NEW_PID"
log "DEPLOYED: ${BRANCH}@${TARGET:0:7} PID: $NEW_PID${SNAP:+ BACKUP: $SNAP}"
