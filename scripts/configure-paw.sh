#!/usr/bin/env bash
# Stores the Paw API key in the market canister (configurePaw). The key is read
# with a hidden prompt and passed through a temporary owner-only file, never as a
# command-line argument, env var or shell history entry.
#
#   scripts/configure-paw.sh            # mainnet: live key, prod-identity
#   scripts/configure-paw.sh sandbox    # local sandbox env: sk_sandbox_ key, bonsai-sandbox
#
# Overrides: ICP_IDENTITY, ICP_IDENTITY_PASSWORD_FILE (default ~/.identity-pw on ic),
# PAW_ASSET (default usdc_eth: the only asset Paw offers "Pay by card" on), PAW_ORIGIN (default https://icpbonsai.app on ic).
set -euo pipefail
cd "$(dirname "$0")/.."
ICP="$PWD/canisters/backend/node_modules/.bin/icp"
env="${1:-ic}"

case "$env" in
  ic)
    sandbox=false
    identity="${ICP_IDENTITY:-prod-identity}"
    origin="${PAW_ORIGIN-https://icpbonsai.app}"
    pwfile="${ICP_IDENTITY_PASSWORD_FILE:-$HOME/.identity-pw}"
    ;;
  sandbox)
    sandbox=true
    identity="${ICP_IDENTITY:-bonsai-sandbox}"
    # Sandbox has no payable checkout, so no return URL is needed.
    origin="${PAW_ORIGIN-}"
    pwfile="${ICP_IDENTITY_PASSWORD_FILE:-}"
    ;;
  *) echo "usage: $0 [ic|sandbox]" >&2; exit 2 ;;
esac
asset="${PAW_ASSET:-usdc_eth}"
auth=(--identity "$identity")
[[ -n "$pwfile" && -f "$pwfile" ]] && auth+=(--identity-password-file "$pwfile")

echo "Configuring Paw on '$env': asset=$asset origin=${origin:-<none>} sandbox=$sandbox identity=$identity"

umask 077
args_file="$(mktemp)"
trap 'rm -f -- "$args_file"' EXIT
# -c keeps stdin free for getpass when no terminal is attached.
write_args=$(cat <<'PY'
import getpass, sys

def candid_text(value):
    return '"' + ''.join('\\%02x' % b for b in value.encode('utf-8')) + '"'

path, asset, origin, sandbox = sys.argv[1:]
key = getpass.getpass("Paw %s API key: " % ("SANDBOX" if sandbox == "true" else "LIVE")).strip()
if not key:
    raise SystemExit("A nonempty key is required.")
if key.startswith("sk_sandbox_") != (sandbox == "true"):
    raise SystemExit("Key does not match this environment (sandbox keys start with sk_sandbox_).")
with open(path, "w", encoding="ascii") as output:
    output.write("(" + ", ".join(map(candid_text, [key, asset, origin])) + ", " + sandbox + ")")
PY
)
python3 -c "$write_args" "$args_file" "$asset" "$origin" "$sandbox"

result="$("$ICP" canister call market configurePaw --args-file "$args_file" --args-format candid -e "$env" "${auth[@]}")"
echo "$result"
# The CLI exits 0 on a Candid `err`, so check the variant itself.
grep -q "variant { ok }" <<<"$result" || { echo "configurePaw failed" >&2; exit 1; }
"$ICP" canister call market paymentInfo '()' -e "$env" --query --identity anonymous
