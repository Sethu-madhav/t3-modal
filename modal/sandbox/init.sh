#!/bin/sh
# The machine's supervisor (implementation.md §7.2). It runs under tini as the sandbox's first
# process and never exits, because the sandbox ends without a snapshot when its first process exits.
#
# It supervises three loops:
# - T3 as the user t3 on port 3773. T3 needs both --host and --port: without --port it picks the
#   first free port from 3773, and without --host it doesn't listen on the sandbox's interface.
# - The daemon as t3 on port 3774, from ~/.t3modal/daemon.mjs once provisioning installs one, or
#   /opt/t3modal/daemon.mjs before. It gets only the variables it reads from this script's
#   environment: the machine's T3MODAL_ variables and MODAL_SANDBOX_ID. T3 gets only
#   CLAUDE_CODE_OAUTH_TOKEN and GH_TOKEN (§11.3, §12.2), so its agents don't get the machine secret
#   or an ANTHROPIC_API_KEY by accident. They run as t3 with sudo, so this is no wall.
# - dockerd as root, with only PATH. T3 doesn't wait for it.
# Each loop records its process's PID in ~/.t3modal/<name>.pid, so the daemon can stop T3 by PID
# (§7.2), and leaves the process stopped while ~/.t3modal/<name>.hold exists. A process that keeps
# crashing restarts with backoff up to 60 s. A stop under a hold is deliberate, so it resets the
# backoff and logs no crash.
#
# Before the loops start, it sets up git's identity and GitHub credentials (§12.2).
set -u

T3_USER=t3
T3_HOME=/home/t3
STATE="$T3_HOME/.t3modal"
T3_DB="$T3_HOME/.t3/userdata/statev2.sqlite"
DB_BACKUP_MARKER="$STATE/db-backup.marker"
LOGS=/var/log/t3modal
DOCKER_PID=/var/run/docker.pid
LOG_MAX_BYTES=1048576

mkdir -p "$STATE" "$LOGS"
chown "$T3_USER:$T3_USER" "$STATE"

# T3_KEEPS: the variables T3 gets from this script's environment.
T3_KEEPS="CLAUDE_CODE_OAUTH_TOKEN GH_TOKEN"
# DAEMON_KEEPS: the variables the daemon reads, the names in apps/daemon/src/main.ts. Neither token
# is among them, so a sign-in the daemon runs, such as gh auth login, never meets GH_TOKEN.
DAEMON_KEEPS="T3MODAL_MACHINE_ID T3MODAL_MACHINE_SECRET T3MODAL_CONTROLLER_URL T3MODAL_STARTED_AT T3MODAL_RERUN_COMMANDS MODAL_SANDBOX_ID"

# keep_only <name...>: unsets every exported variable but these. It handles names only, so no value
# reaches a command line. env -0 ends each variable with a NUL, and tr turns the newlines inside
# values into spaces, so a line in a value can't pass for a variable and unset one of this script's.
keep_only() {
  for v in $(env -0 | tr '\n\0' ' \n' | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'); do
    case " $* " in
      *" $v "*) ;;
      *) unset "$v" ;;
    esac
  done
}

# run_as <how> <command...>: replaces this shell with the command. how is root for root with only
# PATH, or t3, daemon or gh for t3 with only PATH and the T3_KEEPS, the DAEMON_KEEPS or GH_TOKEN.
# Secrets never go in argv. LANG is C.UTF-8, which Debian ships, so shells in T3's terminal and
# agents' tools handle UTF-8.
run_as() {
  how=$1
  shift
  case $how in
    root) keep_only PATH; exec "$@" ;;
    t3) keep_only PATH $T3_KEEPS ;;  # PATH finds setpriv, and env below replaces it
    daemon) keep_only PATH $DAEMON_KEEPS ;;
    gh) keep_only PATH GH_TOKEN ;;
    *) echo "run_as: unknown $how" >&2; exit 1 ;;
  esac
  exec setpriv --reuid="$T3_USER" --regid="$T3_USER" --init-groups \
    env HOME="$T3_HOME" USER="$T3_USER" LOGNAME="$T3_USER" SHELL=/bin/bash LANG=C.UTF-8 \
    PATH="$T3_HOME/.local/bin:/usr/local/bin:/usr/bin:/bin" "$@"
}

# The identity the image sets in the system git config (§7.1).
GIT_PLACEHOLDER_NAME=t3modal
GIT_PLACEHOLDER_EMAIL=t3modal@localhost
# GH_TIMEOUT_S: how long gh auth setup-git may take. A wake fails if the daemon doesn't answer within
# 60 s, and the daemon starts after it.
GH_TIMEOUT_S=10

# set_up_github: writes the commit name and email from the GitHub Secret to the system git config,
# or the placeholder without the Secret. A sleep saves /etc/gitconfig with the rest of the disk, so a
# boot after the Secret is deleted must write the placeholder back. --replace-all also fixes a key set
# twice. A git config --global that the user sets as t3 still wins. Then it runs gh auth setup-git as
# t3, so git asks gh for GitHub credentials. gh gets GH_TOKEN and no other secret, no stdin, and
# GH_TIMEOUT_S seconds. gh 2.23 refuses when no GitHub host is logged in. Each step that fails logs
# one line, and the boot goes on. The name and email are not secrets, so they may go in git's
# arguments, after -- so a leading dash can't pass for an option.
set_up_github() {
  git config --system --replace-all -- user.name "${GIT_USER_NAME:-$GIT_PLACEHOLDER_NAME}" >/dev/null 2>&1 ||
    echo "$(date -u +%FT%TZ) git config --system user.name exited with $?" >>"$LOGS/supervisor.log"
  git config --system --replace-all -- user.email "${GIT_USER_EMAIL:-$GIT_PLACEHOLDER_EMAIL}" >/dev/null 2>&1 ||
    echo "$(date -u +%FT%TZ) git config --system user.email exited with $?" >>"$LOGS/supervisor.log"
  (cd "$T3_HOME" && run_as gh timeout "$GH_TIMEOUT_S" gh auth setup-git) </dev/null >/dev/null 2>&1 ||
    echo "$(date -u +%FT%TZ) gh auth setup-git exited with $?" >>"$LOGS/supervisor.log"
}

# clean_boot_state: prepares a fresh boot from a saved disk snapshot (§7.2). A disk sleep snapshots
# the disk while t3.hold, docker.pid and PID files exist, and logs grow across snapshots. Remove
# stale hold, PID, and temp backup files and keep the last 1 MiB of each log before starting the loops.
clean_boot_state() {
  rm -f "$STATE"/*.hold "$STATE"/*.pid "$STATE"/*.pid.tmp \
    "$STATE"/statev2.backup.sqlite.*.tmp* "$STATE"/db-backup.marker.*.tmp "$DOCKER_PID"
  for f in "$LOGS"/*.log; do
    [ -f "$f" ] || continue
    size=$(wc -c <"$f" | tr -d ' ')
    if [ "$size" -gt "$LOG_MAX_BYTES" ]; then
      tail -c "$LOG_MAX_BYTES" "$f" >"$f.tmp" && mv -f "$f.tmp" "$f"
    fi
  done
}

# restore_db_backup: on a fresh boot from an image taken while T3 kept running (a memory sleep or
# checkpoint, §4.4, §9.7), replaces statev2.sqlite with the SQLite online backup named in
# db-backup.marker before T3 starts, and deletes stale -wal, -shm, and -journal sidecars.
restore_db_backup() {
  if [ ! -e "$DB_BACKUP_MARKER" ] && [ ! -L "$DB_BACKUP_MARKER" ]; then
    return 0
  fi
  # A controller takeover that couldn't remove the marker sets this. Its backup may be a
  # checkpoint's, older than the live database, which survives the snapshot as after a power cut.
  if [ "${T3MODAL_DB_BACKUP_STALE:-}" = 1 ]; then
    echo "$(date -u +%FT%TZ) ignoring the database backup, which the controller marked stale" >>"$LOGS/supervisor.log"
    rm -f "$DB_BACKUP_MARKER"
    return 0
  fi
  if [ -L "$DB_BACKUP_MARKER" ] || [ ! -f "$DB_BACKUP_MARKER" ]; then
    echo "$(date -u +%FT%TZ) ignoring invalid database backup marker" >>"$LOGS/supervisor.log"
    rm -f "$DB_BACKUP_MARKER"
    return 0
  fi
  name=$(head -n 1 "$DB_BACKUP_MARKER" | tr -d '\r')
  lines=$(awk 'END { print NR }' "$DB_BACKUP_MARKER")
  # The marker holds exactly 1 line naming a *.sqlite file in $STATE. Anything else, such as a
  # second line, a path, or a name like config.json or db-backup.marker, is ignored.
  case "$name" in
    ""|.sqlite|*[!A-Za-z0-9._-]*) valid=0 ;;
    *.sqlite) valid=1 ;;
    *) valid=0 ;;
  esac
  if [ "$valid" -ne 1 ] || [ "$lines" -gt 1 ]; then
    echo "$(date -u +%FT%TZ) ignoring invalid database backup marker" >>"$LOGS/supervisor.log"
    rm -f "$DB_BACKUP_MARKER"
    return 0
  fi
  backup="$STATE/$name"
  if [ -L "$backup" ] || [ ! -f "$backup" ] || [ ! -s "$backup" ]; then
    echo "$(date -u +%FT%TZ) ignoring missing or invalid database backup $name" >>"$LOGS/supervisor.log"
    rm -f "$DB_BACKUP_MARKER"
    return 0
  fi
  db_dir=$(dirname "$T3_DB")
  if [ ! -d "$db_dir" ]; then
    if ! mkdir -p "$db_dir" 2>/dev/null; then
      echo "$(date -u +%FT%TZ) database restore from $name failed" >>"$LOGS/supervisor.log"
      return 0
    fi
    # Chown right away, so a failed mv below never leaves root-owned directories for T3.
    chown "$T3_USER:$T3_USER" "$T3_HOME/.t3" "$db_dir" 2>/dev/null ||
      echo "$(date -u +%FT%TZ) chown $db_dir exited with $?" >>"$LOGS/supervisor.log"
  fi
  if [ -d "$T3_DB" ] || ! mv -f "$backup" "$T3_DB" 2>/dev/null; then
    echo "$(date -u +%FT%TZ) database restore from $name failed" >>"$LOGS/supervisor.log"
    return 0
  fi
  rm -f "$T3_DB-wal" "$T3_DB-shm" "$T3_DB-journal" "$DB_BACKUP_MARKER"
  chown "$T3_USER:$T3_USER" "$T3_DB" 2>/dev/null ||
    echo "$(date -u +%FT%TZ) chown $T3_DB exited with $?" >>"$LOGS/supervisor.log"
  echo "$(date -u +%FT%TZ) restored database from $name" >>"$LOGS/supervisor.log"
}

# supervise <name> <how> <command...>: runs the command, as run_as describes, until the sandbox ends.
supervise() {
  name=$1
  how=$2
  shift 2
  delay=1
  while true; do
    if [ -e "$STATE/$name.hold" ]; then
      sleep 2
      continue
    fi
    started=$(date +%s)
    (cd "$T3_HOME" && run_as "$how" "$@") >>"$LOGS/$name.log" 2>&1 &
    pid=$!
    printf '%s\n' "$pid" >"$STATE/$name.pid.tmp" && mv -f "$STATE/$name.pid.tmp" "$STATE/$name.pid"
    wait "$pid"
    code=$?
    rm -f "$STATE/$name.pid"
    if [ -e "$STATE/$name.hold" ]; then
      echo "$(date -u +%FT%TZ) $name stopped with $code under a hold" >>"$LOGS/supervisor.log"
      delay=1
      continue
    fi
    if [ $(($(date +%s) - started)) -ge 60 ]; then
      delay=1
    else
      delay=$((delay * 2 > 60 ? 60 : delay * 2))
    fi
    echo "$(date -u +%FT%TZ) $name exited with $code, restarting in ${delay}s" >>"$LOGS/supervisor.log"
    sleep "$delay"
  done
}

clean_boot_state
restore_db_backup
set_up_github
supervise t3 t3 t3 serve --host 0.0.0.0 --port 3773 &
# The sh picks the daemon file at each start, so a provisioned daemon replaces the image's one at
# its next restart. It execs node, so the recorded PID is node's.
supervise daemon daemon sh -c 'f="$HOME/.t3modal/daemon.mjs"; [ -e "$f" ] || f=/opt/t3modal/daemon.mjs; exec node "$f"' &
supervise dockerd root dockerd &

while true; do
  wait
  sleep 3600
done
