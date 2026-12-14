# Where this session's credential lives. Sourced, never run.
#
# Two processes have to agree on one filename: the hook that writes the watch
# URL after a claim, and the monitor that reads it to keep the lease alive. They
# worked it out separately, and disagreed -- the hook used the session id Claude
# Code actually sets, the monitor read a variable that does not exist and fell
# back to a file called `default.watch` that nothing ever writes. The monitor ran,
# found no credential, kept nothing alive, and reported success. Measured
# 2026-08-10: the state directory was empty in a box that had claimed an item
# that session and been handed a watch URL in the reply.
#
# The same decision made in two places is a missing primitive, so it is made
# here, once. Neither caller may compute this path itself.
#
# ── READ THIS BEFORE CHANGING THE CREDENTIAL FILE ────────────────────────────
#
# The watch file is a mutable protocol shared between processes that are NOT
# necessarily the same version, and that is not a theoretical worry:
#
#   Hooks resolve the installed plugin on every invocation, so they are always
#   current. A monitor is started once per session with its path frozen, so it
#   keeps running the version that was installed when the session began. An
#   update therefore leaves current hooks talking to a stale monitor for as long
#   as that session lives, and observed on 2026-08-10, monitors from versions
#   four releases apart running at the same time.
#
# sync-monitor now stops when it notices it has been superseded, which bounds
# this — but only for versions that have that check. Anything older keeps going,
# and you cannot patch a process that is already running.
#
# So: a change to the FORMAT or the ROTATION SEMANTICS of this file must stay
# readable and writable by the previous release, for one cycle. If it cannot,
# change the FILENAME instead — an old monitor polling a file nobody writes keeps
# nothing alive, which is bad; an old monitor corrupting the credential the
# current hooks depend on reports "your work is no longer yours" and stops an
# agent pushing correct work, which is worse. That was the eeee49c failure, and
# it is the direction this design must never fail in.

# Where the helper scripts beside this one live.
#
# Callers set SYNC_BIN before sourcing. This used to read $(dirname "$0"), which
# is right only when the sourcing script IS the running program -- source it from
# anything else and it silently resolved to that program's directory instead,
# so the rotation below was written by a sync-json that did not exist and the
# credential was never updated. Silent, naturally.
sync_bin() {
  printf '%s' "${SYNC_BIN:-$(dirname "$0")}"
}

# The directory. Overridable because the tests need somewhere that is not $HOME.
sync_state_dir() {
  printf '%s' "${SYNC_STATE_DIR:-$HOME/.claude/sync}"
}

# Everything written under that directory is private to this user.
#
# Set here, once, because every process that writes there sources this file. It
# used to be set in exactly one place -- the harvest that writes the credential --
# while each poll's response body, which carries the NEXT credential, went to
# `.poll.$$` / `.fence.$$` / `.report.$$` / `.postpush.$$` under whatever umask the
# session happened to have: 0644 on an ordinary box, so the capability URL the
# 0600 file was protecting was readable by every local user for the length of
# each poll. Top level rather than inside a function, because the functions here
# are called in $(...) and a umask set in a subshell is gone when it returns.
#
# Anything that sources this file and writes files meant for other people must
# do so from a subshell; sync-connect does, for that reason.
umask 077

# This session's id, or empty if it cannot be known.
#
#   $1  session id lifted from hook stdin, when the caller has stdin at all.
#       The monitor does not, which is exactly why the environment has to be the
#       common ground: it is the only thing both callers can see.
#
# Empty is a real answer and callers must handle it. There used to be a fallback
# to the literal string `default`, which is worse than no answer twice over: it
# turns "I do not know which session this is" into a valid-looking filename, and
# it gives every session on the box the same one -- merging the state of windows
# that have nothing to do with each other, which is the confusion this file
# exists to prevent.
sync_session_id() {
  _s="${1:-}"
  case "$_s" in
    '' | null) _s="${CLAUDE_CODE_SESSION_ID:-}" ;;
  esac
  printf '%s' "$_s"
}

# The credential file for a session id, which callers pass from sync_session_id.
sync_watch_file() {
  printf '%s/%s.watch' "$(sync_state_dir)" "$1"
}

# Poll the watch credential, keeping the replacement it hands back.
#
#   $1  the watch file
#   $2  where to write the response body
#   ->  the HTTP status on stdout, or 000 if the gateway could not be reached
#
# Every GET rotates: the gateway retires the URL that was used and returns its
# successor in the body. That makes every reader a writer, and for as long as
# three callers polled this only one of them kept the new value. The other two
# left the file holding a credential the gateway had already retired, and the
# next poll of it came back 410 — which is the same answer the gateway gives when
# somebody else really has taken the item, because no record of the superseded
# hash is kept.
#
# What that produced, measured live 2026-08-10 within a minute of a good claim:
# the push fence refused with "this work is no longer yours", the monitor
# announced the claim lost and deleted the credential, and the lease then stopped
# being extended and genuinely lapsed. Nobody had touched the item. An agent was
# told to discard correct work and stopped from pushing it — the worst direction
# this could fail in.
#
# So the rotation is persisted here, once, and all three callers poll through it.
# $3 names the caller, and the gateway acts on it.
#
# Three things poll this endpoint -- the monitor, the push fence and the resume
# report -- and only the monitor's poll says anything about whether liveness is
# working. They were indistinguishable on the wire, so the gateway read "something
# polled" as "the monitor is running" and stayed quiet about sessions whose
# monitor was dead while their hooks fired. Measured 2026-08-10: that session
# existed, with the monitor latched in a 900s backoff.
#
# Sent as a User-Agent rather than a query parameter because the credential is in
# the path, and query strings are the part of a URL most likely to be logged or
# copied. Default is deliberately not the monitor: a caller that forgets to say
# what it is must not be counted as proof of liveness.
sync_poll() {
  _file=$1
  _body=$2
  _who=${3:-sync-hook}
  # $4 is the URL to poll, for a caller that has already read the file and is
  # going to act on the answer: the verdict is about THAT credential, so it must
  # be the one asked about, not whatever the file holds a moment later.
  _url=${4:-$(cat "$_file" 2>/dev/null || true)}
  [ -n "$_url" ] || { printf '000'; return 1; }

  _code=$(curl -sS -m 20 -A "$_who" -o "$_body" -w '%{http_code}' "$_url" 2>/dev/null) || _code=000

  # Written before the caller is told anything, so a crash mid-poll costs a
  # message rather than the credential. Only if the file still holds what was
  # polled -- see sync_watch_swap.
  if [ "$_code" = "200" ]; then
    _next=$("$(sync_bin)/sync-json" watchUrl < "$_body" 2>/dev/null || true)
    [ -n "$_next" ] && sync_watch_swap "$_file" "$_url" "$_next"
  fi

  printf '%s' "$_code"
}

# ── changing the credential file ─────────────────────────────────────────────
#
# Every writer goes through the three functions below, and none of them may
# write or remove the file any other way.
#
# The file has several writers that do not know about each other: the harvest
# hook after a claim, and every poller, each of which reads a URL, spends up to
# twenty seconds asking the gateway about it, and then acts on the answer. Each
# used to act on the FILE rather than on what it had read. So a claim landing
# during a poll lost its credential two ways: the poll's rotation of the OLD
# URL overwrote the new one, or the monitor, told 410/401/retired about the old
# one, deleted the new one. Either leaves a fresh lease with nothing keeping it
# alive, and nothing says so.
#
# A verdict is about the credential that was asked about. So a poller's change
# is conditional on the file still holding exactly that, and if it does not,
# somebody newer has written and theirs stands.
#
# The comparison and the change are made under a lock, because compare-then-act
# without one only narrows the window. `mkdir` is the lock: it is atomic on
# every filesystem and needs nothing installed (flock is not on macOS).
#
# The lock is a sibling directory, so a previous release's monitor, which knows
# nothing about it, still reads and writes the same file in the same format.
# That release is simply not protected -- it is no worse off than before.
_sync_watch_lock() {
  _lock="$1.lock"
  _tries=0
  until mkdir "$_lock" 2>/dev/null; do
    _tries=$((_tries + 1))
    # What is held is a read, a compare and a rename: microseconds. A lock still
    # there after two seconds belongs to a process that was killed holding it,
    # and waiting on it forever would wedge every hook in every session. Break
    # it once; if mkdir still fails the directory is not writable, and the
    # caller's own write is about to fail for the same reason.
    if [ "$_tries" -ge 20 ]; then
      rmdir "$_lock" 2>/dev/null
      mkdir "$_lock" 2>/dev/null
      return
    fi
    sleep 0.1 2>/dev/null || sleep 1
  done
}

_sync_watch_unlock() {
  rmdir "$1.lock" 2>/dev/null || true
}

# Replaced by rename, never written in place: a reader must see the old URL or
# the new one, and `>` leaves a window where it sees an empty file and concludes
# there is no lease to keep alive. 0600 by the umask above.
_sync_watch_write() {
  _tmp="$1.new.$$"
  printf '%s' "$2" > "$_tmp" && mv -f "$_tmp" "$1" || { rm -f "$_tmp"; return 1; }
}

# A new credential from a claim. Unconditional: it is the newest thing anybody
# knows, whatever the file held.
#
#   $1  the watch file      $2  the URL
sync_watch_put() {
  _sync_watch_lock "$1"
  _sync_watch_write "$1" "$2"; _rc=$?
  _sync_watch_unlock "$1"
  return "$_rc"
}

# Replace the credential, only if the file still holds the one this caller read.
#
#   $1  the watch file      $2  the URL that was read      $3  its successor
sync_watch_swap() {
  _sync_watch_lock "$1"
  _rc=0
  if [ "$(cat "$1" 2>/dev/null || true)" = "$2" ]; then
    _sync_watch_write "$1" "$3" || _rc=$?
  fi
  _sync_watch_unlock "$1"
  return "$_rc"
}

# Remove the credential, only if the file still holds the one this caller read.
#
#   $1  the watch file      $2  the URL the verdict was about
sync_watch_drop() {
  _sync_watch_lock "$1"
  [ "$(cat "$1" 2>/dev/null || true)" = "$2" ] && rm -f "$1"
  _sync_watch_unlock "$1"
  return 0
}
