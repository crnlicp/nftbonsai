# Sourced by the scripts that start the local network (shared ICP rules,
# "Local deploy script"): the gateway uses icp-cli's default port 8000. When
# 8000 is taken, the first free port above it is written to `gateway.port` in
# icp.yaml (the only place icp-cli reads it). icp-cli reads it only while
# starting, so start_local_network removes it right after and icp.yaml stays
# unchanged in git.

# The pinned CLI (see CLAUDE.md), not whatever `icp` is on PATH.
ICP="${ICP:-$PWD/canisters/backend/node_modules/.bin/icp}"

port_free() { ! (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

# Writes `gateway.port: <port>` into icp.yaml, or removes it for 8000.
set_gateway_port() {
  sed -i '/^    gateway:$/d; /^      port: [0-9]*.*$/d' icp.yaml
  if [[ "$1" != 8000 ]]; then
    sed -i "/^    mode: managed$/a\\    gateway:\\n      port: $1 # 8000 was taken (scripts/network-port.sh)" icp.yaml
  fi
}

# Starts the local network in the background unless it already runs
# (extra args go to `icp network start`). A running network keeps its port.
start_local_network() {
  "$ICP" network status >/dev/null 2>&1 && return 0
  local port=8000
  while ! port_free "$port"; do port=$((port + 1)); done
  [[ "$port" == 8000 ]] || echo "note: port 8000 is taken; the local network uses $port"
  set_gateway_port "$port"
  local rc=0
  "$ICP" network start -d "$@" || rc=$?
  set_gateway_port 8000
  return "$rc"
}
