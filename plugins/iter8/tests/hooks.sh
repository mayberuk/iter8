#!/usr/bin/env bash
set -uo pipefail

PASS=0
FAIL=0
pass() { PASS=$((PASS + 1)); echo "  PASS: $1"; }
fail() { FAIL=$((FAIL + 1)); echo "  FAIL: $1"; }
assert_eq() {
  if [ "$1" = "$2" ]; then pass "$3"; else fail "$3 (expected '$2', got '$1')"; fi
}
assert_contains() {
  if [[ "$1" = *"$2"* ]]; then pass "$3"; else fail "$3 (missing '$2')"; fi
}

SELF="${BASH_SOURCE[0]}"
DIR="${SELF%/*}"
[ "$DIR" = "$SELF" ] && DIR=.
ROOT="$(cd -- "$DIR/.." && pwd)"
for TOOL in jq bash; do
  command -v "$TOOL" >/dev/null 2>&1 || { fail "$TOOL is required"; exit "$FAIL"; }
done
TMP="$(mktemp -d)" || exit 1
cleanup() { find "$TMP" -depth -delete; }
trap cleanup EXIT
export HOME="$TMP/home" XDG_DATA_HOME="$TMP/xdg" TMPDIR="$TMP"
mkdir -p "$HOME" "$XDG_DATA_HOME" "$TMP/tools" "$TMP/no-jq"
ln -s "$ROOT/tests/fixtures/fake-ps" "$TMP/tools/ps"
for TOOL in bash cat ps mkdir wc date mktemp unlink nohup sleep; do
  if [ "$TOOL" = ps ]; then LOCATION="$ROOT/tests/fixtures/fake-ps"; else LOCATION="$(command -v "$TOOL")"; fi
  ln -s "$LOCATION" "$TMP/no-jq/$TOOL"
done
TEST_PATH="$TMP/tools:$PATH"
export ITER8_BIN="$ROOT/tests/fixtures/fake-iter8" FAKE_ITER8_LOG="$TMP/calls" FAKE_PS_TABLE="$TMP/processes"
export CLAUDE_CODE_SESSION_ID='session env label'
unset ITER8_PLUGIN_DATA ITER8_NO_INSTALL FAKE_ITER8_REGISTERED FAKE_ITER8_START FAKE_ITER8_VERSION CLAUDE_CODE_ENTRYPOINT
unset FAKE_ITER8_OWNER_AFTER_WAITS FAKE_ITER8_WAIT_EXIT
DATA="$XDG_DATA_HOME/iter8-claude-plugin"
HOOK="$ROOT/scripts/hook.sh"
WAKE="$ROOT/scripts/wake.sh"
INPUT='{"session_id":"json label","source":"clear","hook_event_name":"SessionStart","reason":"clear"}'
POINTER_ONE='Review round R12 from larkspur · 7 notes — run `iter8 show R12`'
POINTER_TWO='Review round R3 from ab · 1 note — run `iter8 show R3`'
POINTERS="$POINTER_ONE"$'\n'"$POINTER_TWO"
EXPECTED_FIVE='Review round R1 from larkspur · 2 notes — run `iter8 show R1`
Review round R2 from larkspur · 2 notes — run `iter8 show R2`
Review round R3 from larkspur · 2 notes — run `iter8 show R3`
Review round R4 from larkspur · 2 notes — run `iter8 show R4`
Review round R5 from larkspur · 2 notes — run `iter8 show R5`'
normal_ancestry() {
  local pid="${1:-4242}"
  printf '%s\n' "$$ 4101 /bin/-bash" "4101 $pid /bin/sh" "$pid 1 node" > "$FAKE_PS_TABLE"
}
cat > "$TMP/hook-clock" <<'EOF'
# Unsetting SECONDS turns it into a regular variable that cannot tick during a test.
unset SECONDS
SECONDS=0
if [ -z "${HOOK_TEST_CLOCK_PID:-}" ]; then
  if [ -n "${HOOK_TEST_WAIT_SECONDS:-}" ]; then
    trap 'SECONDS=$((SECONDS + HOOK_TEST_WAIT_SECONDS))' USR1
  elif [ -n "${HOOK_TEST_ELAPSED:-}" ]; then
    trap 'SECONDS=$HOOK_TEST_ELAPSED' USR1
  fi
  export HOOK_TEST_CLOCK_PID=$$
fi
EOF
cat > "$TMP/elapsed-iter8" <<'EOF'
#!/usr/bin/env bash
if [ -z "${HOOK_TEST_WAIT_SECONDS:-}" ] || [ "${2:-}" = wait ]; then
  kill -s USR1 "$HOOK_TEST_CLOCK_PID" || exit 1
fi
exec "$TIMED_TEST_ITER8" "$@"
EOF
chmod +x "$TMP/elapsed-iter8"
run() {
  : > "$FAKE_ITER8_LOG"
  printf '%s' "$INPUT" | env PATH="$TEST_PATH" "$@" > "$TMP/stdout" 2> "$TMP/stderr"
  RC=$?
  OUT="$(<"$TMP/stdout")"
  ERR="$(<"$TMP/stderr")"
  CALLS="$(<"$FAKE_ITER8_LOG")"
}
run_timed() {
  run env BASH_ENV="$TMP/hook-clock" "$@"
}
assert_stdout() {
  if cmp -s "$TMP/stdout" <(printf '%s' "$1"); then
    pass "$2"
  else
    fail "$2 (stdout differs byte for byte)"
  fi
}
quiet() {
  assert_eq "$RC" 0 "$1 exits 0"
  assert_stdout '' "$1 stdout is empty"
  assert_eq "$ERR" '' "$1 stderr is empty"
}
assert_log() {
  local log="$1/hooks.log" difference
  if difference="$(diff -u <(if [ -n "$2" ]; then printf '%s\n' "$2"; fi) \
    <(if [ -f "$log" ]; then sed -E 's/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z //' "$log"; fi))"; then
    pass "$3"
  else
    fail "$3"$'\n'"$difference"
  fi
}
await_end() {
  local attempt
  attempt=0
  while [ ! -s "$FAKE_ITER8_LOG" ] && [ "$attempt" -lt 60 ]; do
    sleep 0.1
    attempt=$((attempt + 1))
  done
  sleep 0.1
  CALLS="$(<"$FAKE_ITER8_LOG")"
}

printf '%s\n' 'iter8 hook and wake tests'
normal_ancestry
export FAKE_ITER8_MODE=pointer
run_timed "$HOOK" start
assert_eq "$RC" 0 'start exits 0'
START_CALL=$'hook\tstart\t--pid\t4242\t--label\tsession env label\t--source\tclear\t--agent\tclaude\tITER8_NO_INSTALL=1'
assert_eq "$CALLS" "$START_CALL" 'start preserves flags, label and first non-shell pid'
assert_stdout "$POINTERS"$'\n' 'start relays exactly stdout pointers'
assert_eq "$ERR" '' 'start stderr is empty'
FIRST_REGISTRATION='start registered pid=4242 source=clear exit=0 seconds=0'
assert_log "$DATA" "$FIRST_REGISTRATION" 'fast start logs exactly one registration without labels or pointers'

START_WITH_DIAGNOSTIC="$TMP/start-diagnostic"
cat > "$START_WITH_DIAGNOSTIC" <<'EOF'
#!/usr/bin/env bash
FAKE_ITER8_MODE=raw "$START_TEST_ITER8" "$@" >&2 || exit "$?"
exit "$FAKE_ITER8_CODE"
EOF
chmod +x "$START_WITH_DIAGNOSTIC"
printf '%s\n' 'stale installer error' > "$DATA/install-error"
EXPECTED_LOG="$FIRST_REGISTRATION"
for CODE in 5 1; do
  if [ "$CODE" -eq 1 ]; then
    INPUT='{"session_id":"json label","source":"fork","hook_event_name":"SessionStart"}'
    MAPPED=startup
    EXPECTED_CALL="${START_CALL/$'\tclear\t'/$'\tstartup\t'}"
  else
    MAPPED=clear
    EXPECTED_CALL="$START_CALL"
  fi
  run_timed env HOOK_TEST_ELAPSED=12 ITER8_BIN="$TMP/elapsed-iter8" TIMED_TEST_ITER8="$START_WITH_DIAGNOSTIC" \
    START_TEST_ITER8="$ITER8_BIN" FAKE_ITER8_CODE="$CODE" \
    FAKE_ITER8_TEXT=$'Service unavailable\nsecret note content' "$HOOK" start
  quiet "start with diagnostic exit $CODE"
  assert_eq "$CALLS" "$EXPECTED_CALL" "start exit $CODE passes exact argv"
  EXPECTED_LOG+=$'\n'"start missed pid=4242 source=$MAPPED exit=$CODE seconds=12 reason=Service unavailable"
  assert_log "$DATA" "$EXPECTED_LOG" "start exit $CODE logs elapsed seconds and its first diagnostic line despite a stale installer error"
done
unlink "$DATA/install-error"
INPUT='{"session_id":"json label","source":"clear","hook_event_name":"SessionStart","reason":"clear"}'
while IFS='|' read -r NAME CODE DIAGNOSTIC REASON; do
  : > "$DATA/hooks.log"
  run_timed env ITER8_BIN="$START_WITH_DIAGNOSTIC" START_TEST_ITER8="$ITER8_BIN" FAKE_ITER8_CODE="$CODE" \
    FAKE_ITER8_TEXT="$DIAGNOSTIC" "$HOOK" start
  quiet "$NAME"
  assert_log "$DATA" "start missed pid=4242 source=clear exit=$CODE seconds=0${REASON:+ reason=$REASON}" \
    "$NAME logs only the safe reason, if any"
done <<'EOF'
start with failed service connection|5|Cannot reach iter8 service: Connection refused|Cannot reach iter8 service
start with lost control connection|5|Lost iter8 control connection: Control socket disconnected|Lost iter8 control connection
start with invalid round pointer|1|Invalid round pointer: Expected a positive integer|Invalid round pointer
start with short note as its only diagnostic|5|Move this button.|
EOF
for CODE in 1 5; do
  : > "$DATA/hooks.log"
  run_timed env ITER8_BIN="$START_WITH_DIAGNOSTIC" START_TEST_ITER8="$ITER8_BIN" FAKE_ITER8_CODE="$CODE" \
    FAKE_ITER8_TEXT='' "$HOOK" start
  quiet "start exit $CODE without a diagnostic"
  assert_log "$DATA" "start missed pid=4242 source=clear exit=$CODE seconds=0" "start exit $CODE logs its outcome without a reason"
done
: > "$DATA/hooks.log"
run_timed env ITER8_BIN="$START_WITH_DIAGNOSTIC" START_TEST_ITER8="$ITER8_BIN" FAKE_ITER8_CODE=1 \
  FAKE_ITER8_TEXT="$(printf '%0201d' 0)" "$HOOK" start
quiet 'start with a long unterminated diagnostic'
assert_eq "$CALLS" "$START_CALL" 'long diagnostic start passes exact argv'
assert_log "$DATA" 'start missed pid=4242 source=clear exit=1 seconds=0' 'start omits an unrecognised diagnostic'
for LABEL_SOURCE in environment JSON; do
  : > "$DATA/hooks.log"
  case "$LABEL_SOURCE" in
    environment) ENV_LABEL='session env label'; ACTIVE_LABEL="$ENV_LABEL" ;;
    JSON) ENV_LABEL=''; ACTIVE_LABEL='json label' ;;
  esac
  run_timed env CLAUDE_CODE_SESSION_ID="$ENV_LABEL" ITER8_BIN="$START_WITH_DIAGNOSTIC" \
    START_TEST_ITER8="$ITER8_BIN" FAKE_ITER8_CODE=1 FAKE_ITER8_TEXT="Could not register $ACTIVE_LABEL" "$HOOK" start
  quiet "start with a diagnostic containing its $LABEL_SOURCE label"
  assert_eq "$CALLS" "${START_CALL/session env label/$ACTIVE_LABEL}" "start passes the $LABEL_SOURCE label to the CLI"
  assert_log "$DATA" 'start missed pid=4242 source=clear exit=1 seconds=0' "start omits a diagnostic containing its $LABEL_SOURCE label"
done

normal_ancestry 42429
: > "$DATA/hooks.log"
EXPECTED_LOG=''
for SOURCE in fork startup resume compact nonsense ''; do
  INPUT="$(jq -cn --arg source "$SOURCE" '{source:$source,session_id:"json label"}')"
  case "$SOURCE" in fork|nonsense|'') MAPPED=startup ;; *) MAPPED="$SOURCE" ;; esac
  run_timed env HOOK_TEST_ELAPSED=2 ITER8_BIN="$TMP/elapsed-iter8" TIMED_TEST_ITER8="$ITER8_BIN" "$HOOK" start
  assert_eq "$CALLS" "$(printf 'hook\tstart\t--pid\t42429\t--label\tsession env label\t--source\t%s\t--agent\tclaude\tITER8_NO_INSTALL=1' "$MAPPED")" "source '$SOURCE' maps to $MAPPED"
  EXPECTED_LOG="${EXPECTED_LOG:+$EXPECTED_LOG$'\n'}start registered pid=42429 source=$MAPPED exit=0 seconds=2"
  assert_log "$DATA" "$EXPECTED_LOG" "start appends the full pid, mapped source '$MAPPED' and exact elapsed time"
done
normal_ancestry
export CLAUDE_CODE_SESSION_ID=''
: > "$DATA/hooks.log"
run_timed env FAKE_ITER8_MODE=leak "$HOOK" start
assert_eq "$CALLS" $'hook\tstart\t--pid\t4242\t--label\tjson label\t--source\tstartup\t--agent\tclaude\tITER8_NO_INSTALL=1' 'empty environment label falls back to JSON'
assert_stdout "$POINTER_ONE"$'\n' 'start emits the pointer without the note or capture'
assert_log "$DATA" $'start registered pid=4242 source=startup exit=0 seconds=0\ndropped bytes=19\ndropped bytes=30' 'start keeps the JSON label, pointer and note out of the log'
export CLAUDE_CODE_SESSION_ID='session env label'
run "$HOOK" prompt
assert_eq "$CALLS" $'hook\tprompt\t--pid\t4242\tITER8_NO_INSTALL=1' 'prompt argv is exact'
assert_eq "$OUT" "$POINTERS" 'prompt relays exactly stdout pointers'
assert_eq "$ERR" '' 'prompt discards CLI stderr'
export FAKE_ITER8_STDIN="$TMP/stop-stdin"
run "$HOOK" stop
unset FAKE_ITER8_STDIN
quiet stop
assert_eq "$CALLS" $'hook\tstop\t--pid\t4242\tITER8_NO_INSTALL=1' 'stop argv is exact'
assert_eq "$(<"$TMP/stop-stdin")" "$INPUT" 'stop pipes the hook input to the CLI'

: > "$DATA/hooks.log"
for EVENT in SessionStart UserPromptSubmit Stop; do
  INPUT="$(jq -cn --arg event "$EVENT" '{hook_event_name:$event}')"
  export ITER8_NO_INSTALL=1
  run "$WAKE"
  if [ "$EVENT" = SessionStart ]; then FLAG='<unset>'; else FLAG=1; fi
  assert_eq "$CALLS" "$(printf 'hook\twait\t--pid\t4242\t--timeout-seconds\t86100\tITER8_NO_INSTALL=%s' "$FLAG")" "$EVENT wake has exact argv and install flag"
  assert_eq "$RC" 2 "$EVENT wake returns 2"
  assert_eq "$OUT" '' "$EVENT wake stdout is empty"
  assert_eq "$ERR" "$POINTERS" "$EVENT wake relays stderr pointers"
  if [ "$EVENT" = SessionStart ]; then
    assert_log "$DATA" '' 'SessionStart pointer wake leaves hooks.log empty'
  fi
done
unset ITER8_NO_INSTALL
WAIT_SECONDS="$(printf '%s\n' "$CALLS" | jq -Rr 'split("\t") | .[index("--timeout-seconds") + 1]')"

for MODE in leak toolong mismatch plural; do
  export FAKE_ITER8_MODE="$MODE"
  case "$MODE" in leak) EXPECTED="$POINTER_ONE" ;; toolong) EXPECTED="$EXPECTED_FIVE" ;; *) EXPECTED='' ;; esac
  for COMMAND in start prompt wake; do
    if [ "$COMMAND" = wake ]; then run "$WAKE"; else run "$HOOK" "$COMMAND"; fi
    if [ "$COMMAND" = wake ] && [ -n "$EXPECTED" ]; then
      assert_eq "$RC" 2 "$MODE wake returns 2 for surviving pointers"
      assert_eq "$OUT" '' "$MODE wake stdout is empty"
      assert_eq "$ERR" "$EXPECTED" "$MODE wake filters stderr"
    else
      assert_eq "$RC" 0 "$MODE $COMMAND exits 0"
      assert_eq "$OUT" "$EXPECTED" "$MODE $COMMAND filters stdout"
      assert_eq "$ERR" '' "$MODE $COMMAND stderr is empty"
    fi
  done
done
LOG="$(<"$DATA/hooks.log")"
assert_contains "$LOG" 'dropped bytes=19' 'dropped note logs only its byte length'
assert_contains "$LOG" 'dropped bytes=30' 'dropped capture logs only its byte length'
if [[ "$LOG" = *secret* ]] || [[ "$LOG" = *'Review round'* ]]; then fail 'log contains dropped content'; else pass 'log never contains dropped content'; fi
if [[ "$LOG" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z ]]; then pass 'log uses ISO UTC time'; else fail 'log uses ISO UTC time'; fi

export FAKE_ITER8_MODE=raw
for BAD in \
  'Review round R0 from ab · 1 note — run `iter8 show R0`' \
  'Review round R01 from ab · 1 note — run `iter8 show R01`' \
  'Review round R1 from a · 1 note — run `iter8 show R1`' \
  'Review round R1 from Ab · 1 note — run `iter8 show R1`' \
  'Review round R1 from abcdefghijklmnopqrstuvwxyzabcdef · 1 note — run `iter8 show R1`' \
  'Review round R1 from ab · 0 notes — run `iter8 show R1`' \
  'Review round R1 from ab · 01 notes — run `iter8 show R1`' \
  'Review round R1 from ab - 1 note — run `iter8 show R1`' \
  'Review round R1 from ab · 1 note - run `iter8 show R1`' \
  'Review round R1 from ab · 1 note — run `iter8 show R1` extra'; do
  export FAKE_ITER8_TEXT="$BAD"$'\n'
  run "$HOOK" prompt
  quiet 'invalid pointer prompt'
  run "$WAKE"
  quiet 'invalid pointer wake'
done
export FAKE_ITER8_TEXT='Review\000 round R12 from larkspur · 7 notes — run `iter8 show R12`'
run "$HOOK" prompt
quiet 'pointer containing NUL on stdout'
run "$WAKE"
quiet 'pointer containing NUL on stderr'
export FAKE_ITER8_TEXT="$POINTER_ONE"
run "$HOOK" prompt
assert_eq "$OUT" "$POINTER_ONE" 'valid final line without newline survives'
export FAKE_ITER8_TEXT='é'
run "$HOOK" prompt
LOG="$(<"$DATA/hooks.log")"
assert_contains "$LOG" 'dropped bytes=2' 'dropped multibyte text logs byte count'
printf '%1048577s' '' > "$DATA/hooks.log"
run "$HOOK" prompt
LOG="$(<"$DATA/hooks.log")"
assert_eq "$(wc -l < "$DATA/hooks.log" | tr -d ' ')" 1 'oversized log is emptied before append'
assert_contains "$LOG" 'dropped bytes=2' 'rotated log retains new entry'

export FAKE_ITER8_MODE=stdout-wake
run "$WAKE"
quiet 'wake pointers on stdout'
run "$HOOK" prompt
quiet 'nonzero prompt with valid stdout'
: > "$DATA/hooks.log"
run_timed "$HOOK" start
quiet 'nonzero start with valid stdout'
assert_log "$DATA" 'start missed pid=4242 source=startup exit=2 seconds=0' 'failed start with only stdout pointers logs no reason'
run "$HOOK" stop
quiet 'nonzero stop with valid stdout'
export FAKE_ITER8_MODE=silent
run "$WAKE"
quiet 'wake timeout or cancellation'
for ENTRYPOINT in sdk-cli sdk-ts; do
  run env CLAUDE_CODE_ENTRYPOINT="$ENTRYPOINT" "$WAKE"
  quiet "wake under print mode ($ENTRYPOINT)"
  assert_eq "$CALLS" '' "wake under print mode ($ENTRYPOINT) never waits"
done
run env CLAUDE_CODE_ENTRYPOINT=cli "$WAKE"
assert_contains "$CALLS" 'hook	wait' 'wake in an interactive session still waits'
for CODE in 1 4 5 64 127; do
  export FAKE_ITER8_MODE=fail FAKE_ITER8_CODE="$CODE"
  for COMMAND in start prompt stop wake; do
    : > "$DATA/hooks.log"
    if [ "$COMMAND" = wake ]; then run "$WAKE"; else run_timed "$HOOK" "$COMMAND"; fi
    quiet "$COMMAND CLI exit $CODE"
    assert_eq "$(printf '%s\n' "$CALLS" | wc -l | tr -d ' ')" 1 "$COMMAND CLI exit $CODE calls only once"
    if [ "$COMMAND" = start ]; then
      assert_log "$DATA" "start missed pid=4242 source=startup exit=$CODE seconds=0" "start exit $CODE keeps stderr pointers out of its diagnostic"
    fi
  done
done

SAVED_INPUT="$INPUT"
INPUT='{"session_id":"json label","hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"sleep 3"}}'
EXPECTED_SEVEN="$EXPECTED_FIVE"'
Review round R6 from larkspur · 2 notes — run `iter8 show R6`
Review round R7 from larkspur · 2 notes — run `iter8 show R7`'
tool_context() {
  assert_eq "$RC" 0 "$1 tool exits 0"
  assert_eq "$ERR" '' "$1 tool stderr is empty"
  assert_eq "$(printf '%s' "$OUT" | jq -s 'length')" 1 "$1 tool prints one JSON object"
  assert_eq "$(printf '%s' "$OUT" | jq -c '[.hookSpecificOutput | keys[]], (keys)')" $'["additionalContext","hookEventName"]\n["hookSpecificOutput"]' "$1 tool object holds only the hook output"
  assert_eq "$(printf '%s' "$OUT" | jq -r '.hookSpecificOutput.hookEventName')" PostToolUse "$1 tool names PostToolUse"
  assert_eq "$(printf '%s' "$OUT" | jq -r '.hookSpecificOutput.additionalContext')" "$2" "$1 tool context holds the valid pointers"
}
export FAKE_ITER8_MODE=pointer
run "$HOOK" tool
tool_context pointer "$POINTERS"
assert_eq "$CALLS" $'hook\ttool\t--pid\t4242\tITER8_NO_INSTALL=1' 'tool argv is exact'
export FAKE_ITER8_MODE=toolong
run "$HOOK" tool
tool_context toolong "$EXPECTED_SEVEN"
export FAKE_ITER8_MODE=leak
run "$HOOK" tool
tool_context leak "$POINTER_ONE"
if [[ "$OUT" = *secret* ]]; then fail 'leak tool output contains dropped text'; else pass 'leak tool output never contains dropped text'; fi
for MODE in mismatch plural silent; do
  export FAKE_ITER8_MODE="$MODE"
  run "$HOOK" tool
  quiet "$MODE tool"
done
for CODE in 1 5 69 78; do
  export FAKE_ITER8_MODE=fail FAKE_ITER8_CODE="$CODE"
  run "$HOOK" tool
  quiet "tool CLI exit $CODE"
done
export FAKE_ITER8_MODE=raw FAKE_ITER8_TEXT="$POINTER_ONE"
run "$HOOK" tool
tool_context 'unterminated pointer' "$POINTER_ONE"
export FAKE_ITER8_MODE=pointer
INPUT='{"session_id":"json label","hook_event_name":"PostToolUse","agent_id":"agent-7","agent_type":"Explore"}'
run "$HOOK" tool
quiet 'subagent tool call'
assert_eq "$CALLS" '' 'subagent tool call skips CLI'
INPUT='{"session_id":"json label","hook_event_name":"PostToolUse","agent_type":"reviewer"}'
run "$HOOK" tool
tool_context 'main thread under --agent' "$POINTERS"
INPUT="$SAVED_INPUT"

OWNER_CASE=0
WAIT_CALL=$'hook\twait\t--pid\t4242\t--timeout-seconds\t86100\tITER8_NO_INSTALL=<unset>'
FIRST_RETRY_CALLS="$WAIT_CALL"$'\nsleep\t1\n'"$WAIT_CALL"
TWO_RETRY_CALLS="$FIRST_RETRY_CALLS"$'\nsleep\t1\n'"$WAIT_CALL"
FIVE_RETRY_CALLS="$TWO_RETRY_CALLS"$'\nsleep\t2\n'"$WAIT_CALL"$'\nsleep\t4\n'"$WAIT_CALL"$'\nsleep\t4\n'"$WAIT_CALL"
REGISTER_CALLS="$FIVE_RETRY_CALLS"$'\n'"$START_CALL"$'\n'"$WAIT_CALL"
FIRST_MISSED_RETRY='wake retry 1 of 5 owner missing at SessionStart pid=4242 seconds=0'
FOUR_MISSED_RETRIES="$FIRST_MISSED_RETRY"'
wake retry 2 of 5 owner missing at SessionStart pid=4242 seconds=0
wake retry 3 of 5 owner missing at SessionStart pid=4242 seconds=0
wake retry 4 of 5 owner missing at SessionStart pid=4242 seconds=0'
FIVE_MISSED_RETRIES="$FOUR_MISSED_RETRIES"$'\n''wake retry 5 of 5 owner missing at SessionStart pid=4242 seconds=0'
WAKE_FALLBACK="$FIVE_MISSED_RETRIES"$'\n''wake owner missing at SessionStart; registering pid=4242 seconds=0'
WAKE_REGISTERED='wake registered pid=4242 source=clear'
mkdir "$TMP/wake-tools"
cat > "$TMP/wake-tools/sleep" <<'EOF'
#!/usr/bin/env bash
printf 'sleep\t%s\n' "$@" >> "$FAKE_ITER8_LOG" || exit 1
if [ -n "${SESSION_EXITS:-}" ]; then : > "$FAKE_PS_TABLE"; fi
[[ "$#" -eq 1 && "$1" =~ ^[124]$ ]]
EOF
chmod +x "$TMP/wake-tools/sleep"
run_wake_retry() {
  local TEST_PATH="$TMP/wake-tools:$TEST_PATH"
  run_timed "$@"
}
new_owner_case() {
  OWNER_CASE=$((OWNER_CASE + 1))
  export FAKE_ITER8_REGISTERED="$TMP/owner-$OWNER_CASE" FAKE_ITER8_MODE=silent
  unset FAKE_ITER8_START
  INPUT='{"session_id":"json label","source":"clear","hook_event_name":"SessionStart"}'
  : > "$DATA/hooks.log"
}

for MODE in silent pointer leak stdout-wake; do
  new_owner_case
  case "$MODE" in
    silent|pointer)
      OWNER_AFTER=3
      EXPECTED_CALLS="$TWO_RETRY_CALLS"
      EXPECTED_LOG='wake retry 1 of 5 owner missing at SessionStart pid=4242 seconds=4
wake owner found on retry 2 pid=4242 seconds=6'
      ;;
    leak)
      OWNER_AFTER=6
      EXPECTED_CALLS="$FIVE_RETRY_CALLS"
      EXPECTED_LOG='wake retry 1 of 5 owner missing at SessionStart pid=4242 seconds=4
wake retry 2 of 5 owner missing at SessionStart pid=4242 seconds=6
wake retry 3 of 5 owner missing at SessionStart pid=4242 seconds=8
wake retry 4 of 5 owner missing at SessionStart pid=4242 seconds=10
wake owner found on retry 5 pid=4242 seconds=12
dropped bytes=19
dropped bytes=30'
      ;;
    stdout-wake)
      OWNER_AFTER=2
      EXPECTED_CALLS="$FIRST_RETRY_CALLS"
      EXPECTED_LOG='wake owner found on retry 1 pid=4242 seconds=4'
      ;;
  esac
  CASE="wake finds an owner on wait $OWNER_AFTER in $MODE mode"
  run_wake_retry env HOOK_TEST_WAIT_SECONDS=2 ITER8_BIN="$TMP/elapsed-iter8" TIMED_TEST_ITER8="$ITER8_BIN" \
    FAKE_ITER8_OWNER_AFTER_WAITS="$OWNER_AFTER" FAKE_ITER8_MODE="$MODE" "$WAKE"
  case "$MODE" in
    silent|stdout-wake) quiet "$CASE" ;;
    pointer|leak)
      if [ "$MODE" = pointer ]; then EXPECTED_ERR="$POINTERS"; else EXPECTED_ERR="$POINTER_ONE"; fi
      assert_eq "$RC" 2 "$CASE exits 2"
      assert_stdout '' "$CASE stdout is empty"
      assert_eq "$ERR" "$EXPECTED_ERR" "$CASE relays only the expected stderr pointers"
      ;;
  esac
  assert_eq "$CALLS" "$EXPECTED_CALLS" "$CASE sleeps before each retry and skips registration"
  assert_log "$DATA" "$EXPECTED_LOG" "$CASE logs each retry's outcome and elapsed time"
done

for CODE in 5 1 127; do
  new_owner_case
  case "$CODE" in
    5)
      EXIT_WAIT=2
      EXPECTED_CALLS="$FIRST_RETRY_CALLS"
      EXPECTED_LOG='wake retry 1 ended with exit 5 pid=4242'
      ;;
    1)
      EXIT_WAIT=3
      EXPECTED_CALLS="$TWO_RETRY_CALLS"
      EXPECTED_LOG="$FIRST_MISSED_RETRY"$'\n''wake retry 2 ended with exit 1 pid=4242'
      ;;
    127)
      EXIT_WAIT=6
      EXPECTED_CALLS="$FIVE_RETRY_CALLS"
      EXPECTED_LOG="$FOUR_MISSED_RETRIES"$'\n''wake retry 5 ended with exit 127 pid=4242'
      ;;
  esac
  run_wake_retry env FAKE_ITER8_WAIT_EXIT="$EXIT_WAIT:$CODE" "$WAKE"
  quiet "wake retry exit $CODE"
  assert_eq "$CALLS" "$EXPECTED_CALLS" "wake retry exit $CODE stops at wait $EXIT_WAIT without registering"
  assert_log "$DATA" "$EXPECTED_LOG" "wake logs the retry number, exit $CODE and pid"
done

cat > "$TMP/wake-registration" <<'EOF'
#!/usr/bin/env bash
if [ "$2" = start ] && [ -n "${WAKE_TEST_LOG_SNAPSHOT:-}" ]; then
  cp "$WAKE_TEST_HOOK_LOG" "$WAKE_TEST_LOG_SNAPSHOT" || exit 1
fi
"$WAKE_TEST_ITER8" "$@"
code=$?
if [ "$2" = start ]; then
  if [ "$code" -ne 0 ] && [ -n "${WAKE_TEST_POINTER:-}" ]; then
    printf '%s\n' "$WAKE_TEST_POINTER"
  fi
  if [ -n "${WAKE_TEST_NOTE:-}" ]; then
    printf '%s\n' "$WAKE_TEST_NOTE"
  fi
  if [ "$code" -eq 5 ]; then
    printf '%s\n' 'registration fixture diagnostic' >&2
  fi
fi
exit "$code"
EOF
chmod +x "$TMP/wake-registration"

new_owner_case
mkdir "$TMP/registration-start"
run_wake_retry env ITER8_BIN="$TMP/wake-registration" WAKE_TEST_ITER8="$ITER8_BIN" \
  WAKE_TEST_HOOK_LOG="$DATA/hooks.log" WAKE_TEST_LOG_SNAPSHOT="$TMP/registration-start/hooks.log" "$WAKE"
quiet 'wake registers a missing owner'
assert_eq "$CALLS" "$REGISTER_CALLS" 'missing owner retries five times, registers with environment label, then waits once'
if [ -f "$FAKE_ITER8_REGISTERED" ]; then pass 'wake creates the owner'; else fail 'wake creates the owner'; fi
assert_log "$TMP/registration-start" "$WAKE_FALLBACK" 'wake logs all five misses before calling registration'
assert_log "$DATA" "$WAKE_FALLBACK"$'\n'"$WAKE_REGISTERED" 'wake logs the missing owner and registers exactly once'

new_owner_case
run_wake_retry env SESSION_EXITS=1 "$WAKE"
quiet 'wake for a session that exited during the retries'
assert_eq "$(grep -c $'^hook\tstart' <<<"$CALLS")" 0 'wake registers nothing for an exited session'
assert_contains "$(cat "$DATA/hooks.log")" 'wake session exited before registration pid=4242' 'wake logs why it did not register'
normal_ancestry

new_owner_case
run_wake_retry env FAKE_PS_STAT=Z "$WAKE"
quiet 'wake for a session that exited and was not reaped'
assert_eq "$(grep -c $'^hook\tstart' <<<"$CALLS")" 0 'wake registers nothing for a zombie session'

new_owner_case
run_wake_retry env FAKE_ITER8_WAIT_EXIT=7:5 "$WAKE"
quiet 'wake wait exits 5 after successful registration'
assert_eq "$CALLS" "$REGISTER_CALLS" 'wake waits once after successful registration even if that wait fails'
assert_log "$DATA" "$WAKE_FALLBACK"$'\n'"$WAKE_REGISTERED" 'wake log ends at successful registration when the follow-up wait exits 5'

new_owner_case
export FAKE_ITER8_MODE=pointer
run_wake_retry "$WAKE"
assert_eq "$RC" 2 'registered wake returns 2 for wait pointers'
assert_eq "$OUT" '' 'registered wake pointer stdout is empty'
assert_eq "$ERR" "$POINTERS" 'registered wake relays both wait pointers'
assert_eq "$CALLS" "$REGISTER_CALLS" 'pointer wake retries five times, registers, then waits once'
assert_log "$DATA" "$WAKE_FALLBACK"$'\n'"$WAKE_REGISTERED" 'wake retains its registration record when the final wait returns pointers'

new_owner_case
export FAKE_ITER8_START=register-pointer
run_wake_retry env ITER8_BIN="$TMP/wake-registration" WAKE_TEST_ITER8="$ITER8_BIN" \
  WAKE_TEST_NOTE='wake fixture note' "$WAKE"
assert_eq "$RC" 2 'registration pointer returns 2'
assert_eq "$OUT" '' 'registration pointer stdout is empty'
assert_eq "$ERR" "$POINTER_TWO" 'registration relays only its pointer'
assert_eq "$CALLS" "$FIVE_RETRY_CALLS"$'\n'"$START_CALL" 'registration pointer prevents another wait after registration'
if [ -f "$FAKE_ITER8_REGISTERED" ]; then pass 'registration pointer creates the owner'; else fail 'registration pointer creates the owner'; fi
assert_log "$DATA" "$WAKE_FALLBACK"$'\n'"$WAKE_REGISTERED"$'\ndropped bytes=17' 'wake logs registration without exposing the pointer or note'

for CODE in 5 64; do
  new_owner_case
  case "$CODE" in
    5) MODE=fail; FAILURE_POINTER="$POINTER_TWO" ;;
    64) MODE=unsupported; FAILURE_POINTER='' ;;
  esac
  run_wake_retry env FAKE_ITER8_START="$MODE" ITER8_BIN="$TMP/wake-registration" \
    WAKE_TEST_ITER8="$ITER8_BIN" WAKE_TEST_NOTE='wake fixture note' WAKE_TEST_POINTER="$FAILURE_POINTER" "$WAKE"
  quiet "wake registration exit $CODE"
  assert_eq "$CALLS" "$FIVE_RETRY_CALLS"$'\n'"$START_CALL" "registration exit $CODE stops without another wait"
  assert_log "$DATA" "$WAKE_FALLBACK"$'\n'"wake registration failed with exit $CODE pid=4242" "failed wake registration logs exit $CODE and pid without the label, pointer or note"
  if [ ! -e "$FAKE_ITER8_REGISTERED" ]; then pass 'failed registration leaves no owner'; else fail 'failed registration leaves no owner'; fi
done

new_owner_case
export FAKE_ITER8_START=noop
run_wake_retry "$WAKE"
quiet 'owner still missing after registration'
assert_eq "$CALLS" "$REGISTER_CALLS" 'owner still missing stops after one wait following registration'
assert_log "$DATA" "$WAKE_FALLBACK"$'\n'"$WAKE_REGISTERED"$'\n''wake owner still missing after registration pid=4242' 'wake logs successful registration and the pid of the still-missing owner'

for EVENT in UserPromptSubmit Stop; do
  new_owner_case
  INPUT="$(jq -cn --arg event "$EVENT" '{hook_event_name:$event,session_id:"json label",source:"clear"}')"
  run_wake_retry "$WAKE"
  quiet "$EVENT wake with missing owner"
  assert_eq "$CALLS" $'hook\twait\t--pid\t4242\t--timeout-seconds\t86100\tITER8_NO_INSTALL=1' "$EVENT missing owner waits once without sleeping"
  assert_log "$DATA" 'wake owner missing outside SessionStart' "$EVENT logs its missing owner without announcing registration"
done

new_owner_case
export CLAUDE_CODE_SESSION_ID=''
INPUT='{"hook_event_name":"SessionStart","source":"clear"}'
run_wake_retry "$WAKE"
quiet 'missing owner without session label'
assert_eq "$CALLS" "$FIVE_RETRY_CALLS" 'missing label prevents registration after five retries'
assert_log "$DATA" "$WAKE_FALLBACK"$'\n''wake session label is missing' 'wake announces the missing owner before logging the missing label'

new_owner_case
run_wake_retry "$WAKE"
quiet 'wake registration with JSON label'
assert_eq "$CALLS" "$FIVE_RETRY_CALLS"$'\n'$'hook\tstart\t--pid\t4242\t--label\tjson label\t--source\tclear\t--agent\tclaude\tITER8_NO_INSTALL=1'$'\n'"$WAIT_CALL" 'wake falls back to the JSON session label after five retries'
assert_log "$DATA" "$WAKE_FALLBACK"$'\n'"$WAKE_REGISTERED" 'wake keeps the JSON session label out of both registration lines'
export CLAUDE_CODE_SESSION_ID='session env label'

new_owner_case
: > "$FAKE_ITER8_REGISTERED"
run_wake_retry "$WAKE"
quiet 'wake with an existing owner'
assert_eq "$CALLS" "$WAIT_CALL" 'existing owner waits once without sleeping'
assert_log "$DATA" '' 'existing owner needs no registration log'

new_owner_case
normal_ancestry 42429
INPUT='{"session_id":"json label","source":"fork","hook_event_name":"SessionStart"}'
run_wake_retry env HOOK_TEST_WAIT_SECONDS=2 ITER8_BIN="$TMP/elapsed-iter8" TIMED_TEST_ITER8="$ITER8_BIN" "$WAKE"
quiet 'wake registration from fork'
FORK_WAIT_CALL="${WAIT_CALL/4242/42429}"
assert_eq "$CALLS" "${FIVE_RETRY_CALLS//4242/42429}"$'\n'$'hook\tstart\t--pid\t42429\t--label\tsession env label\t--source\tstartup\t--agent\tclaude\tITER8_NO_INSTALL=1'$'\n'"$FORK_WAIT_CALL" 'wake maps fork to startup when registering'
FORK_FALLBACK='wake retry 1 of 5 owner missing at SessionStart pid=42429 seconds=4
wake retry 2 of 5 owner missing at SessionStart pid=42429 seconds=6
wake retry 3 of 5 owner missing at SessionStart pid=42429 seconds=8
wake retry 4 of 5 owner missing at SessionStart pid=42429 seconds=10
wake retry 5 of 5 owner missing at SessionStart pid=42429 seconds=12
wake owner missing at SessionStart; registering pid=42429 seconds=12
wake registered pid=42429 source=startup'
assert_log "$DATA" "$FORK_FALLBACK" 'wake logs the elapsed seconds and full pid through retries and registers with the mapped fork source'
normal_ancestry
unset FAKE_ITER8_REGISTERED FAKE_ITER8_START

FIRST_INSTALL="$TMP/first install"
PLUGIN="$FIRST_INSTALL/plugin"
ASSETS="$FIRST_INSTALL/assets"
mkdir -p "$PLUGIN" "$ASSETS" "$FIRST_INSTALL/tools"
cp -R "$ROOT/bin" "$ROOT/scripts" "$PLUGIN/"
cp "$ROOT/tests/fixtures/fake-iter8" "$ASSETS/iter8-linux-x64"
cp "$ROOT/tests/fixtures/fake-iter8" "$ASSETS/iter8-darwin-arm64"
cp "$ROOT/tests/fixtures/fake-curl" "$FIRST_INSTALL/tools/curl"
printf '%s\n' '#!/usr/bin/env bash' 'case "$1" in' '  -s) printf "%s\n" Linux ;;' '  -m) printf "%s\n" x86_64 ;;' '  *) exit 1 ;;' 'esac' > "$FIRST_INSTALL/tools/uname"
chmod 755 "$FIRST_INSTALL/tools/uname"
hash_file() {
  local hash
  if command -v sha256sum >/dev/null 2>&1; then hash="$(sha256sum "$1")"; else hash="$(shasum -a 256 "$1")"; fi
  printf '%s' "${hash%% *}"
}
LINUX_HASH="$(hash_file "$ASSETS/iter8-linux-x64")"
DARWIN_HASH="$(hash_file "$ASSETS/iter8-darwin-arm64")"
printf '%s  iter8-linux-x64\n%s  iter8-darwin-arm64\n' "$LINUX_HASH" "$DARWIN_HASH" > "$ASSETS/SHA256SUMS"
jq -n --arg linux "$LINUX_HASH" --arg darwin "$DARWIN_HASH" '{repo:"mayberuk/iter8",version:"9.9.9",sha256:{"iter8-linux-x64":$linux,"iter8-darwin-arm64":$darwin}}' > "$PLUGIN/release.json"
export ITER8_PLUGIN_DATA="$FIRST_INSTALL/data" FAKE_ITER8_REGISTERED="$FIRST_INSTALL/owner" FAKE_ITER8_MODE=silent
export FAKE_ASSETS="$ASSETS" FAKE_CURL_LOG="$FIRST_INSTALL/curl.log" FAKE_CURL_REPO=mayberuk/iter8 FAKE_CURL_VERSION=9.9.9
unset ITER8_BIN ITER8_NO_INSTALL FAKE_DELAY FAKE_DOWNLOAD
TEST_PATH="$FIRST_INSTALL/tools:$TMP/tools:$PATH"
INPUT='{"session_id":"json label","source":"clear","hook_event_name":"SessionStart"}'
INSTALLED="$ITER8_PLUGIN_DATA/releases/v9.9.9/iter8"
run_timed "$PLUGIN/scripts/hook.sh" start
quiet 'start before the first install'
assert_eq "$CALLS" '' 'start before install never executes the release binary'
if [ ! -e "$INSTALLED" ]; then pass 'start leaves the first installation to wake'; else fail 'start leaves the first installation to wake'; fi
MISSING_RELEASE="iter8: pinned binary is missing at $INSTALLED (ITER8_NO_INSTALL=1)"
MISSING_RELEASE_RECORD="start missed pid=4242 source=clear exit=69 seconds=0 reason=${MISSING_RELEASE:0:200}"
assert_log "$ITER8_PLUGIN_DATA" "$MISSING_RELEASE_RECORD" 'first start logs the launcher diagnostic before any install error exists'
LONG_DATA="$FIRST_INSTALL/$(printf '%0200d' 0)"
run_timed env ITER8_PLUGIN_DATA="$LONG_DATA" "$PLUGIN/scripts/hook.sh" start
quiet 'start with a long launcher diagnostic'
LONG_MISSING_RELEASE="iter8: pinned binary is missing at $LONG_DATA/releases/v9.9.9/iter8 (ITER8_NO_INSTALL=1)"
assert_log "$LONG_DATA" "start missed pid=4242 source=clear exit=69 seconds=0 reason=${LONG_MISSING_RELEASE:0:200}" 'start caps the missing-release diagnostic at 200 characters'
printf '%s\n' 'unreadable installer diagnostic' > "$ITER8_PLUGIN_DATA/install-error"
chmod 000 "$ITER8_PLUGIN_DATA/install-error"
if [ -r "$ITER8_PLUGIN_DATA/install-error" ]; then
  printf '%s\n' '  SKIP: this user can read a mode-000 installer diagnostic'
else
  run_timed "$PLUGIN/scripts/hook.sh" start
  quiet 'start with an unreadable installer diagnostic'
  assert_eq "$CALLS" '' 'start with an unreadable diagnostic never executes the release binary'
  assert_log "$ITER8_PLUGIN_DATA" "$MISSING_RELEASE_RECORD"$'\n'"$MISSING_RELEASE_RECORD" 'start falls back to the launcher diagnostic when the saved error is unreadable'
fi
unlink "$ITER8_PLUGIN_DATA/install-error"
: > "$ITER8_PLUGIN_DATA/install-error"
: > "$ITER8_PLUGIN_DATA/hooks.log"
run_timed "$PLUGIN/scripts/hook.sh" start
assert_eq "$RC" 0 'start with a readable empty install-error exits 0'
assert_stdout $'iter8 is not installed: \n' 'start with a readable empty install-error preserves the stdout notice'
assert_eq "$ERR" '' 'start with a readable empty install-error suppresses launcher stderr'
assert_log "$ITER8_PLUGIN_DATA" 'start missed pid=4242 source=clear exit=69 seconds=0' 'start with a readable empty install-error logs the miss without a reason'
unlink "$ITER8_PLUGIN_DATA/install-error"
run env FAKE_DOWNLOAD=fail "$PLUGIN/scripts/wake.sh"
quiet 'wake after a failed first download'
assert_eq "$CALLS" '' 'failed download never executes the release binary'
INSTALL_REASON='release download failed: https://github.com/mayberuk/iter8/releases/download/v9.9.9/iter8-linux-x64'
assert_eq "$(<"$ITER8_PLUGIN_DATA/install-error")" "$INSTALL_REASON" 'first download failure saves the installer diagnostic'
: > "$ITER8_PLUGIN_DATA/hooks.log"
run_timed "$PLUGIN/scripts/hook.sh" start
assert_eq "$RC" 0 'start after failed download exits 0'
assert_stdout "iter8 is not installed: $INSTALL_REASON"$'\n' 'start after failed download reports the saved diagnostic on stdout'
assert_eq "$ERR" '' 'start after failed download suppresses launcher stderr'
assert_eq "$CALLS" '' 'start after failed download never executes the release binary'
assert_log "$ITER8_PLUGIN_DATA" "start missed pid=4242 source=clear exit=69 seconds=0 reason=$INSTALL_REASON" 'start exit 69 prefers the saved installer diagnostic'
assert_installer_log_privacy() {
  local code="$1" detail diagnostic name
  for detail in 'session label' 'round pointer'; do
    case "$detail" in
      'session label') diagnostic="Installation failed for $CLAUDE_CODE_SESSION_ID" ;;
      'round pointer') diagnostic="Installation failed: $POINTER_ONE" ;;
    esac
    name="start exit $code with $detail on the first install-error line"
    printf '%s\n%s\n' "$diagnostic" 'second line must stay private' > "$ITER8_PLUGIN_DATA/install-error"
    : > "$ITER8_PLUGIN_DATA/hooks.log"
    run_timed "$PLUGIN/scripts/hook.sh" start
    assert_eq "$RC" 0 "$name exits 0"
    assert_stdout "iter8 is not installed: $diagnostic"$'\n' "$name preserves the stdout notice"
    assert_eq "$ERR" '' "$name suppresses launcher stderr"
    assert_log "$ITER8_PLUGIN_DATA" "start missed pid=4242 source=clear exit=$code seconds=0" "$name omits the saved reason from the log"
  done
}
assert_installer_log_privacy 69
mv "$PLUGIN/release.json" "$FIRST_INSTALL/release.json"
: > "$ITER8_PLUGIN_DATA/hooks.log"
LONG_INSTALL_REASON="Installation failed: $(printf '%0200dx' 0)"
printf '%s\n%s\n' "$LONG_INSTALL_REASON" 'second line must stay private' > "$ITER8_PLUGIN_DATA/install-error"
run_timed "$PLUGIN/scripts/hook.sh" start
assert_eq "$RC" 0 'start without a release pin exits 0'
assert_stdout "iter8 is not installed: $LONG_INSTALL_REASON"$'\n' 'start without a release pin prints the complete first saved diagnostic line and one newline'
assert_eq "$ERR" '' 'start without a release pin suppresses launcher stderr'
assert_eq "$CALLS" '' 'start without a release pin never executes the release binary'
assert_log "$ITER8_PLUGIN_DATA" "start missed pid=4242 source=clear exit=78 seconds=0 reason=${LONG_INSTALL_REASON:0:200}" 'start exit 78 bounds the saved diagnostic in the log'
run_timed env ITER8_PLUGIN_DATA="$FIRST_INSTALL/unpinned-data" "$PLUGIN/scripts/hook.sh" start
quiet 'start without a release pin or saved diagnostic'
assert_eq "$CALLS" '' 'start without a release pin or saved diagnostic never executes the release binary'
assert_log "$FIRST_INSTALL/unpinned-data" 'start missed pid=4242 source=clear exit=78 seconds=0 reason=iter8: no iter8 release is pinned yet — run scripts/pin-release.sh <version>' 'start exit 78 falls back to the launcher diagnostic'
assert_installer_log_privacy 78
printf '%s\n' "$INSTALL_REASON" > "$ITER8_PLUGIN_DATA/install-error"
mv "$FIRST_INSTALL/release.json" "$PLUGIN/release.json"
: > "$ITER8_PLUGIN_DATA/hooks.log"
run_wake_retry "$PLUGIN/scripts/wake.sh"
quiet 'wake after the first uninstalled start'
if [ -x "$INSTALLED" ]; then pass 'wake installs the pinned binary'; else fail 'wake installs the pinned binary'; fi
assert_eq "$CALLS" "$REGISTER_CALLS" 'first installed wake retries five times, registers, then waits with exact flags'
if [ -f "$FAKE_ITER8_REGISTERED" ]; then pass 'first installed wake creates the owner'; else fail 'first installed wake creates the owner'; fi
assert_log "$ITER8_PLUGIN_DATA" "$WAKE_FALLBACK"$'\n'"$WAKE_REGISTERED" 'first installed wake logs every retry and the registration'
unset ITER8_PLUGIN_DATA FAKE_ITER8_REGISTERED FAKE_ASSETS FAKE_CURL_LOG FAKE_CURL_REPO FAKE_CURL_VERSION
export ITER8_BIN="$ROOT/tests/fixtures/fake-iter8"
TEST_PATH="$TMP/tools:$PATH"

INPUT='{"hook_event_name":"SessionEnd","session_id":"json end","reason":"clear"}'
export FAKE_ITER8_MODE=sleep FAKE_ITER8_SLEEP=3
SECONDS=0
run "$HOOK" end
ELAPSED="$SECONDS"
quiet 'detached end'
# SECONDS counts clock ticks, so a hook of a few milliseconds can read 1.
assert_eq "$([ "$ELAPSED" -lt 3 ] && echo yes)" yes "end returns before a three-second CLI does (took $ELAPSED)"
assert_eq "$CALLS" '' 'sleeping end has not recorded when hook returns'
await_end
assert_eq "$CALLS" $'hook\tend\t--pid\t4242\t--label\tsession env label\t--reason\tclear\tITER8_NO_INSTALL=1' 'detached end still completes with exact argv'
export FAKE_ITER8_MODE=silent CLAUDE_CODE_SESSION_ID=''
for REASON in clear resume logout prompt_input_exit other unknown ''; do
  INPUT="$(jq -cn --arg reason "$REASON" '{session_id:"json end",reason:$reason}')"
  case "$REASON" in unknown|'') MAPPED=other ;; *) MAPPED="$REASON" ;; esac
  run "$HOOK" end
  quiet "end reason '$REASON'"
  await_end
  assert_eq "$CALLS" "$(printf 'hook\tend\t--pid\t4242\t--label\tjson end\t--reason\t%s\tITER8_NO_INSTALL=1' "$MAPPED")" "end maps '$REASON' to $MAPPED and uses fallback label"
done
INPUT='{}'
for COMMAND in start end; do
  run "$HOOK" "$COMMAND"
  quiet "$COMMAND without label"
  assert_eq "$CALLS" '' "$COMMAND without label skips CLI"
done
export CLAUDE_CODE_SESSION_ID=label
printf '%s\n' "$$ 4101 /bin/sh" '4101 4102 /bin/bash' '4102 4103 -zsh' '4103 4104 dash' '4104 4105 ksh' '4105 4106 fish' '4106 4107 sh' '4107 4242 bash' '4242 1 bun' > "$FAKE_PS_TABLE"
for COMMAND in start prompt tool stop end wake; do
  if [ "$COMMAND" = wake ]; then run "$WAKE"; else run "$HOOK" "$COMMAND"; fi
  quiet "$COMMAND with eight shell ancestors"
  assert_eq "$CALLS" '' "$COMMAND ancestry is capped at eight"
done
printf '%s\n' "$$ 4101 sh" '4101 4102 bash' '4102 4103 zsh' '4103 4104 dash' '4104 4105 ksh' '4105 4106 fish' '4106 4242 sh' '4242 1 bun' > "$FAKE_PS_TABLE"
run "$HOOK" prompt
assert_eq "$CALLS" $'hook\tprompt\t--pid\t4242\tITER8_NO_INSTALL=1' 'eighth ancestor can be non-shell and bun is accepted'
: > "$FAKE_PS_TABLE"
run "$HOOK" prompt
quiet 'missing process table entry'
assert_eq "$CALLS" '' 'missing process skips CLI'
normal_ancestry

unset ITER8_BIN
printf '%s\n%s\n' 'release download failed' 'second line must stay private' > "$DATA/install-error"
: > "$DATA/hooks.log"
run_timed "$HOOK" start
assert_eq "$RC" 0 'missing pinned release exits 0'
assert_stdout $'iter8 is not installed: release download failed\n' 'missing release reports only first install-error line'
assert_eq "$ERR" '' 'missing release suppresses launcher stderr'
assert_log "$DATA" 'start missed pid=4242 source=startup exit=69 seconds=0 reason=release download failed' 'start logs only the first line of a saved install error'
run "$WAKE"
quiet 'missing binary wake'
unlink "$DATA/install-error"
run "$HOOK" start
quiet 'missing binary without install-error'
export ITER8_BIN="$ROOT/tests/fixtures/fake-iter8" FAKE_ITER8_MODE=fail FAKE_ITER8_CODE=69
printf '%s\n' 'pinned binary is missing' > "$DATA/install-error"
run "$HOOK" start
assert_stdout $'iter8 is not installed: pinned binary is missing\n' 'launcher exit 69 reports saved error'
unlink "$DATA/install-error"
run "$HOOK" start
quiet 'launcher exit 69 without saved error'
export ITER8_BIN="$TMP/nonexistent"
: > "$DATA/hooks.log"
run_timed "$HOOK" start
quiet 'invalid executable override start'
assert_log "$DATA" 'start missed pid=4242 source=startup exit=127 seconds=0' \
  'invalid executable override start logs exit 127 and drops the unrecognised launcher diagnostic'
run "$WAKE"
quiet 'invalid executable override wake'
export ITER8_BIN="$ROOT/tests/fixtures/fake-iter8" FAKE_ITER8_MODE=pointer
TEST_PATH="$TMP/no-jq"
run "$HOOK" start
assert_eq "$RC" 0 'missing jq start exits 0'
assert_eq "$OUT" 'iter8 hooks are off: jq is not installed.' 'missing jq start explains hooks are off'
assert_eq "$ERR" '' 'missing jq start stderr is empty'
assert_eq "$CALLS" '' 'missing jq start skips CLI'
for COMMAND in prompt tool stop end wake; do
  if [ "$COMMAND" = wake ]; then run "$WAKE"; else run "$HOOK" "$COMMAND"; fi
  quiet "$COMMAND without jq"
  assert_eq "$CALLS" '' "$COMMAND without jq skips CLI"
done
TEST_PATH="$TMP/tools:$PATH"
export ITER8_PLUGIN_DATA="$TMP/override-data" FAKE_ITER8_MODE=mismatch
run "$HOOK" prompt
if [ -f "$ITER8_PLUGIN_DATA/hooks.log" ]; then pass 'explicit data directory holds hook log'; else fail 'explicit data directory holds hook log'; fi
assert_eq "$(find "$TMP" -name 'hook-output.*' -o -name 'wake-errors.*' -o -name 'wake-start.*')" '' 'hook temporary files are cleaned'

WIRING="$(jq -r '.hooks | to_entries[] | .key as $event | .value[].hooks[] | [$event, .command, (.timeout|tostring), (.async // false|tostring), (.asyncRewake // false|tostring)] | @tsv' "$ROOT/hooks/hooks.json")"
EXPECTED_WIRING='SessionStart\t"${CLAUDE_PLUGIN_ROOT}/scripts/hook.sh" start\t10\tfalse\tfalse
SessionStart\t"${CLAUDE_PLUGIN_ROOT}/scripts/wake.sh"\t86400\ttrue\ttrue
UserPromptSubmit\t"${CLAUDE_PLUGIN_ROOT}/scripts/hook.sh" prompt\t5\tfalse\tfalse
UserPromptSubmit\t"${CLAUDE_PLUGIN_ROOT}/scripts/wake.sh"\t86400\ttrue\ttrue
PostToolUse\t"${CLAUDE_PLUGIN_ROOT}/scripts/hook.sh" tool\t5\tfalse\tfalse
Stop\t"${CLAUDE_PLUGIN_ROOT}/scripts/hook.sh" stop\t5\tfalse\tfalse
Stop\t"${CLAUDE_PLUGIN_ROOT}/scripts/wake.sh"\t86400\ttrue\ttrue
SessionEnd\t"${CLAUDE_PLUGIN_ROOT}/scripts/hook.sh" end\t2\tfalse\tfalse'
assert_eq "$WIRING" "$(printf '%b' "$EXPECTED_WIRING")" 'hook table matches every event, command, timeout, async flag and wake mode'
assert_eq "$(jq '[.hooks[][] | has("matcher")] | any' "$ROOT/hooks/hooks.json")" false 'hook table has no matchers'
assert_eq "$(jq '[.hooks[][].hooks[] | select(.type == "command") | has("timeout")] | all' "$ROOT/hooks/hooks.json")" true 'every command has explicit timeout'
assert_eq "$(jq --argjson seconds "$WAIT_SECONDS" '[.hooks[][].hooks[] | select(.asyncRewake == true) | .timeout == 86400 and .timeout > $seconds] | length == 3 and all' "$ROOT/hooks/hooks.json")" true 'three wake timeouts exceed recorded CLI deadline'
assert_eq "$(jq -r '[.hooks[][].hooks[] | select(has("statusMessage")) | .command] | join("\n")' "$ROOT/hooks/hooks.json")" '"${CLAUDE_PLUGIN_ROOT}/scripts/hook.sh" start' 'only sync start declares statusMessage'
assert_eq "$(jq 'has("description") and has("hooks")' "$ROOT/hooks/hooks.json")" true 'hook configuration has description and wrapper'
unset FAKE_ITER8_TEXT ITER8_PLUGIN_DATA
for EVENT_NAME in prompt tool stop; do
  : > "$DATA/hooks.log"
  for ELAPSED in 0 1; do
    run_timed env HOOK_TEST_ELAPSED="$ELAPSED" ITER8_BIN="$TMP/elapsed-iter8" TIMED_TEST_ITER8="$ITER8_BIN" \
      FAKE_ITER8_MODE=silent "$HOOK" "$EVENT_NAME"
    assert_log "$DATA" '' "a successful $EVENT_NAME hook at $ELAPSED seconds logs nothing"
    run_timed env HOOK_TEST_ELAPSED="$ELAPSED" ITER8_BIN="$TMP/elapsed-iter8" TIMED_TEST_ITER8="$ITER8_BIN" \
      FAKE_ITER8_MODE=fail FAKE_ITER8_CODE=5 "$HOOK" "$EVENT_NAME"
    assert_log "$DATA" '' "a $EVENT_NAME hook finding no service at $ELAPSED seconds logs nothing"
  done
  run_timed env FAKE_ITER8_MODE=fail FAKE_ITER8_CODE=1 "$HOOK" "$EVENT_NAME"
  assert_log "$DATA" "$EVENT_NAME exit=1 seconds=0 reason=$POINTER_ONE" "a failing $EVENT_NAME hook logs its exit code and first stderr line"
  : > "$DATA/hooks.log"
  run_timed env HOOK_TEST_ELAPSED=2 ITER8_BIN="$TMP/elapsed-iter8" TIMED_TEST_ITER8="$ITER8_BIN" \
    FAKE_ITER8_MODE=silent "$HOOK" "$EVENT_NAME"
  assert_log "$DATA" "$EVENT_NAME exit=0 seconds=2" "a slow $EVENT_NAME hook logs its duration"
  run_timed env HOOK_TEST_ELAPSED=2 ITER8_BIN="$TMP/elapsed-iter8" TIMED_TEST_ITER8="$ITER8_BIN" \
    FAKE_ITER8_MODE=fail FAKE_ITER8_CODE=5 "$HOOK" "$EVENT_NAME"
  assert_log "$DATA" "$EVENT_NAME exit=0 seconds=2"$'\n'"$EVENT_NAME exit=5 seconds=2 reason=$POINTER_ONE" \
    "a $EVENT_NAME hook finding no service at 2 seconds logs its exit and duration"
done
unset FAKE_ITER8_MODE FAKE_ITER8_CODE FAKE_ITER8_SLEEP
printf '\niter8 hooks: %s passed, %s failed\n' "$PASS" "$FAIL"
exit "$FAIL"
