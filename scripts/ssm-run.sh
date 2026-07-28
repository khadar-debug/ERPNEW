#!/usr/bin/env bash
# Run a shell script on the sahana-erp instance via SSM and print its output.
#   ./scripts/ssm-run.sh 'inline command'
#   ./scripts/ssm-run.sh -f script.sh      (runs the file under bash on the host)
#
# SSM's RunShellScript executes with /bin/sh, and the --parameters shorthand
# mangles embedded newlines, so the script is heredoc'd to a file on the
# instance and executed with bash.
set -euo pipefail
INSTANCE="${INSTANCE:-i-0fd5c7f32fc4bf271}"

if [ "${1:-}" = "-f" ]; then
  SRC="$(cat "$2")"
else
  SRC="$1"
fi

PARAMS="$(SSM_SRC="$SRC" python3 -c '
import json, os
src = os.environ["SSM_SRC"]
lines  = ["cat > /tmp/_ssm_job.sh <<'"'"'__SSM_EOF__'"'"'"]
lines += src.split("\n")
lines += ["__SSM_EOF__", "bash /tmp/_ssm_job.sh; rc=$?; rm -f /tmp/_ssm_job.sh; exit $rc"]
print(json.dumps({"commands": lines}))
')"

PFILE="$(mktemp)"; printf '%s' "$PARAMS" > "$PFILE"
CID="$(aws ssm send-command \
  --instance-ids "$INSTANCE" \
  --document-name AWS-RunShellScript \
  --parameters "file://$PFILE" \
  --query 'Command.CommandId' --output text)"
rm -f "$PFILE"

STATUS=Pending
for _ in $(seq 1 120); do
  STATUS="$(aws ssm get-command-invocation --command-id "$CID" --instance-id "$INSTANCE" \
    --query 'Status' --output text 2>/dev/null || echo Pending)"
  case "$STATUS" in Success|Failed|Cancelled|TimedOut) break ;; esac
  sleep 2
done

aws ssm get-command-invocation --command-id "$CID" --instance-id "$INSTANCE" \
  --query '{Status:Status,Out:StandardOutputContent,Err:StandardErrorContent}' --output json \
  | python3 -c '
import json,sys
d=json.load(sys.stdin)
print("STATUS:", d["Status"])
if d.get("Out"): print(d["Out"].rstrip())
if d.get("Err"): print("--- stderr ---\n" + d["Err"].rstrip())
'
[ "$STATUS" = "Success" ]
