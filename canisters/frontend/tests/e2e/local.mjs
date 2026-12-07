import { execFileSync } from "node:child_process";

// The local gateway port is picked at network start (scripts/network-port.sh), so read it instead of hard-coding it.
export function appOrigin(env = "local") {
  const icp = new URL("../../../backend/node_modules/.bin/icp", import.meta.url).pathname;
  const origin = new URL(JSON.parse(execFileSync(icp, ["network", "status", "--json"], { encoding: "utf8" })).gateway_url);
  origin.hostname = `app.${env}.localhost`;
  return origin.origin;
}
