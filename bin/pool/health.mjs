// SPDX-FileCopyrightText: Copyright (c) RapierCraft Studios
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";

const sh = (cmd, args) => { const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000 }); return r.status === 0 ? r.stdout : null; };

/** Last exit reason in journal lines, or null. Matches systemd's "Main process exited, code=killed, status=15/TERM" and oom-kill results. */
export function lastExitReason(lines) {
  let reason = null;
  for (const l of lines) {
    const m = /Main process exited, (code=\S+, status=\S+)/.exec(l) || /(Failed with result '(?:oom-kill|signal|exit-code)')/.exec(l);
    if (m) reason = m[1];
  }
  return reason;
}

/**
 * Did a systemd --user unit restart in the last hour? `run(cmd,args)` returns stdout or null (injected for tests).
 * "skip" when the unit is absent or systemd is unavailable. Restarts come from the journal because NRestarts is only cumulative.
 */
export function restartCheck({ unit, run = sh } = {}) {
  const show = run("systemctl", ["--user", "show", unit, "-p", "NRestarts", "-p", "LoadState"]);
  if (!show || /LoadState=not-found/.test(show)) return { status: "skip" };
  const total = Number(/NRestarts=(\d+)/.exec(show)?.[1] ?? 0);
  const lines = (run("journalctl", ["--user", "-u", unit, "--since", "1 hour ago", "--no-pager", "-o", "cat"]) ?? "").split("\n");
  const recent = lines.filter((l) => /Scheduled restart job/.test(l)).length;
  if (recent === 0) return { status: "pass", detail: `no restarts in the last hour (NRestarts=${total})` };
  const why = lastExitReason(lines);
  return { status: "warn", detail: `${unit} restarted ${recent}x in the last hour (NRestarts=${total})${why ? `; last exit: ${why}` : ""}. Check for OOM kills (earlyoom/systemd-oomd) under memory pressure` };
}

const LXSS_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss";
const readRelease = () => readFileSync("/proc/sys/kernel/osrelease", "utf8");
/** reg.exe through the WSL interop socket: systemd services lack WSL_INTEROP (same handling as the agent's resize). */
function winRun(cmd, args, env = process.env) {
  const sock = env.WSL_INTEROP ? null : (() => { try { return readdirSync("/run/WSL").filter((f) => f.endsWith("_interop")).map((f) => join("/run/WSL", f)).sort().pop() ?? null; } catch { return null; } })();
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000, windowsHide: true, env: { ...env, ...(sock ? { WSL_INTEROP: sock } : {}) } });
  return r.status === 0 ? r.stdout : null;
}
/** The /mnt/<letter> drive holding the distro's vhdx: its Lxss BasePath matched by DistributionName, or null. */
function distroDrive(regOut, distro) {
  if (!regOut || !distro) return null;
  for (const block of String(regOut).split(/\r?\n(?=HKEY_)/)) {
    const name = /^\s*DistributionName\s+REG_\w+\s+(.+?)\s*$/m.exec(block)?.[1];
    if (name !== distro) continue;
    const letter = /^\s*BasePath\s+REG_\w+\s+\S*?([A-Za-z]):[\\/]/m.exec(block)?.[1];
    return letter ? `/mnt/${letter.toLowerCase()}` : null;
  }
  return null;
}
/** #6954: docker data root from `docker info`, default /var/lib/docker (the dir must exist for statfs). */
function dockerRootDir(run = sh, env = process.env) {
  let out = ""; try { out = String(run("docker", ["info", "-f", "{{.DockerRootDir}}"], env) ?? "").trim(); } catch { out = ""; }
  return out.startsWith("/") ? out : "/var/lib/docker";
}
/**
 * #5733: free space of the Windows drive that backs this WSL distro's vhdx (lanes grow it; the in-VM statfs only sees
 * the vhdx's virtual size). `{ gb, path }`, or null off WSL or when unreadable (absent means unknown: no gate).
 * Drive: explicit `path` (agent cfg host_disk_path), else the distro's Lxss BasePath, else /mnt/c. All I/O is injectable.
 */
export function hostDiskFree({ path = null, osrelease = readRelease, statfs = statfsSync, run = winRun, env = process.env, dockerRoot = () => dockerRootDir(run, env) } = {}) {
  try {
    if (!/microsoft/i.test(String(osrelease() ?? ""))) {
      // #6954: bare metal has no vhdx; gate on the filesystem holding host_disk_path, else the docker data root (where DinD volumes land)
      let dir = path; if (!dir) { try { dir = dockerRoot(); } catch { dir = "/var/lib/docker"; } }
      let f = null, at = dir; // an unreadable or not-yet-created data root: measure the nearest readable ancestor, up to /
      for (let d = dir; f === null; d = dirname(d)) {
        try { const r = statfs(d); if (r && Number.isFinite(Number(r.bavail) * Number(r.bsize))) { f = r; at = d; } } catch { /* try the parent */ }
        if (f === null && d === dirname(d)) return null;
      }
      const gb = Math.round((Number(f.bavail) * Number(f.bsize)) / 107374182.4) / 10;
      return Number.isFinite(gb) ? { gb, path: at } : null;
    }
    let drive = path;
    if (!drive) { try { drive = distroDrive(run("/mnt/c/Windows/System32/reg.exe", ["query", LXSS_KEY, "/s"], env), env.WSL_DISTRO_NAME); } catch { drive = null; } }
    drive ??= "/mnt/c";
    const f = statfs(drive);
    const gb = Math.round((Number(f.bavail) * Number(f.bsize)) / 107374182.4) / 10;
    return Number.isFinite(gb) ? { gb, path: drive } : null;
  } catch { return null; }
}

/**
 * #5967: Windows host free physical memory and the vmmem working sets (other WSL/Hyper-V VMs), via powershell.exe over the interop
 * socket. `{ free_gb, vmmem: [{name, gb}] }` (1 decimal), or null off WSL or on any error (absent means unknown: no gate). All I/O injectable.
 */
const PS_MEM = "$f=(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory; $v=@(Get-Process vmmem* -ErrorAction SilentlyContinue | ForEach-Object { @{ name=$_.ProcessName; bytes=$_.WorkingSet64 } }); @{ free_kb=$f; vmmem=$v } | ConvertTo-Json -Compress -Depth 3";
/**
 * #6270: on WSL the guest's page cache holds Windows RAM, so Windows `FreePhysicalMemory` reads 1-2 GB while the guest has 13+ GB
 * reclaimable. `guestReclaimableKb` = MemAvailable - MemFree from /proc/meminfo text (0 when unreadable or inconsistent).
 */
export function guestReclaimableKb(text) {
  const kb = (k) => { const m = new RegExp(`^${k}:\\s+(\\d+)\\s*kB`, "m").exec(String(text ?? "")); return m ? Number(m[1]) : null; };
  const avail = kb("MemAvailable"), free = kb("MemFree");
  return avail !== null && free !== null && avail > free ? avail - free : 0;
}
const readMeminfo = () => { try { return readFileSync("/proc/meminfo", "utf8"); } catch { return ""; } };
export function hostMemFree({ osrelease = readRelease, run = winRun, env = process.env, meminfo = readMeminfo } = {}) {
  try {
    if (!/microsoft/i.test(String(osrelease() ?? ""))) return null;
    const out = run("/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PS_MEM], env);
    if (!out) return null;
    const j = JSON.parse(String(out).trim());
    const kb = Number(j?.free_kb);
    if (!Number.isFinite(kb) || kb < 0) return null;
    const vm = j.vmmem == null ? [] : Array.isArray(j.vmmem) ? j.vmmem : [j.vmmem];
    let reclaim = 0; try { reclaim = guestReclaimableKb(meminfo()); } catch { reclaim = 0; }
    const win = Math.round(kb / 104857.6) / 10, guest = Math.round(reclaim / 104857.6) / 10; // #6270: effective free = Windows free + the guest's reclaimable cache
    return { free_gb: Math.round((kb + reclaim) / 104857.6) / 10, win_free_gb: win, guest_reclaimable_gb: guest, vmmem: vm.filter((p) => Number.isFinite(Number(p?.bytes))).map((p) => ({ name: String(p.name ?? "vmmem"), gb: Math.round(Number(p.bytes) / 107374182.4) / 10 })) };
  } catch { return null; }
}

/**
 * #6518: host power state. `{ on_battery, percent, source }`, or null when unknown or no battery (absent means unknown: no gate).
 * WSL: Win32_Battery over powershell.exe (BatteryStatus 1/4/5 = discharging), falling back to the /sys passthrough; Linux: /sys/class/power_supply
 * (a Mains `online` of 1 means AC; a Battery `status` of Discharging means on battery). `readSys(path)` returns file text, or newline-joined names for a directory.
 */
const PS_POWER = "$b=Get-CimInstance Win32_Battery | Select-Object -First 1; if ($b) { @{ status=$b.BatteryStatus; pct=$b.EstimatedChargeRemaining } | ConvertTo-Json -Compress }";
const PS_DISCHARGING = new Set([1, 4, 5]);
const SYS_POWER = "/sys/class/power_supply";
const readSysDefault = (p) => { try { return readdirSync(p).join("\n"); } catch { return readFileSync(p, "utf8"); } };
function sysPower(readSys) {
  let names; try { names = String(readSys(SYS_POWER) ?? "").split("\n").filter(Boolean); } catch { return null; }
  let bat = null, ac = false;
  for (const n of names) {
    const get = (f) => { try { return String(readSys(`${SYS_POWER}/${n}/${f}`) ?? "").trim(); } catch { return ""; } };
    const type = get("type");
    if (type === "Battery") { if (!bat) bat = { status: get("status"), pct: Number(get("capacity")) }; }
    else if (type === "Mains" && get("online") === "1") ac = true;
  }
  if (!bat) return null;
  return { on_battery: !ac && /^discharging$/i.test(bat.status), percent: Number.isFinite(bat.pct) ? bat.pct : null, source: "sys" };
}
export function hostPower({ osrelease = readRelease, run = winRun, env = process.env, readSys = readSysDefault } = {}) {
  try {
    if (/microsoft/i.test(String(osrelease() ?? ""))) {
      try {
        const out = run("/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PS_POWER], env);
        const j = out ? JSON.parse(String(out).trim()) : null;
        const st = Number(j?.status);
        if (j && Number.isFinite(st)) { const pct = Number(j.pct); return { on_battery: PS_DISCHARGING.has(st), percent: Number.isFinite(pct) ? pct : null, source: "win32_battery" }; }
      } catch { /* fall through to the /sys passthrough */ }
    }
    return sysPower(readSys);
  } catch { return null; }
}

/** #5923: WSL mirrored networking gives the guest a narrow source-port slice; docker MASQUERADE must stay inside it or replies drop. */
const DEFAULT_RANGE = [32768, 60999];
const NAT_BRIDGE_FMT = '{{.Name}}|{{index .Options "com.docker.network.bridge.name"}}|{{range .IPAM.Config}}{{.Subnet}} {{end}}';
const parseRange = (s) => { const m = /(\d+)\s+(\d+)/.exec(String(s ?? "")); return m ? [Number(m[1]), Number(m[2])] : null; };
const narrow = (r) => Boolean(r) && (r[0] > DEFAULT_RANGE[0] || r[1] < DEFAULT_RANGE[1]);

/** iptables arg lists (tcp and udp per subnet) pinning NAT source ports to `range` ([lo, hi]); subnets are {subnet, bridge}. */
export function natPinRules(range, subnets) {
  const [lo, hi] = range;
  return subnets.flatMap(({ subnet, bridge }) => ["tcp", "udp"].map((proto) => ["-t", "nat", "-I", "POSTROUTING", "1", "-s", subnet, "!", "-o", bridge, "-p", proto, "-j", "MASQUERADE", "--to-ports", `${lo}-${hi}`]));
}
const checkArgs = (rule) => ["-t", "nat", "-C", "POSTROUTING", ...rule.slice(5)];

/** Same rules as the installed script: the script text below is embedded verbatim in pool/install/install-agent.sh. */
export function natPinScript() {
  return `#!/bin/sh
# cs-nat-portrange: pin docker NAT source ports to the guest ip_local_port_range (WSL mirrored networking)
set -eu
set -- $(sysctl -n net.ipv4.ip_local_port_range) || exit 0
lo=$1; hi=$2
[ "$lo" -gt 32768 ] || [ "$hi" -lt 60999 ] || exit 0
docker network ls --filter driver=bridge -q | while read -r id; do
  info=$(docker network inspect -f '${NAT_BRIDGE_FMT}' "$id") || continue
  name=\${info%%|*}; rest=\${info#*|}; bridge=\${rest%%|*}; subnets=\${rest#*|}
  if [ -z "$bridge" ]; then if [ "$name" = bridge ]; then bridge=docker0; else bridge="br-$(echo "$id" | cut -c1-12)"; fi; fi
  for subnet in $subnets; do
    case "$subnet" in *:*) continue ;; esac
    for proto in tcp udp; do
      iptables -t nat -C POSTROUTING -s "$subnet" ! -o "$bridge" -p "$proto" -j MASQUERADE --to-ports "$lo-$hi" 2>/dev/null ||
        iptables -t nat -I POSTROUTING 1 -s "$subnet" ! -o "$bridge" -p "$proto" -j MASQUERADE --to-ports "$lo-$hi"
    done
  done
done
`;
}
export function natPinUnit() {
  return `[Unit]
Description=Pin docker NAT source ports to the WSL guest port range
After=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/cs-nat-portrange

[Install]
WantedBy=docker.service
`;
}

/** Every bridge network docker has (default 172.17.0.0/16 plus each custom one) as [{subnet, bridge}] (IPv4 only). */
export function bridgeSubnets({ run = sh } = {}) {
  const out = [];
  const ids = (run("docker", ["network", "ls", "--filter", "driver=bridge", "-q"]) ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  for (const id of ids) {
    const info = (run("docker", ["network", "inspect", "-f", NAT_BRIDGE_FMT, id]) ?? "").trim();
    const [name, opt, subs] = info.split("|");
    if (subs === undefined) continue;
    const bridge = opt || (name === "bridge" ? "docker0" : `br-${id.slice(0, 12)}`);
    for (const subnet of subs.split(/\s+/).filter((s) => s && !s.includes(":"))) out.push({ subnet, bridge });
  }
  if (!out.length) out.push({ subnet: "172.17.0.0/16", bridge: "docker0" });
  return out;
}

const guestRange = (run, read) => parseRange(run("sysctl", ["-n", "net.ipv4.ip_local_port_range"])) ?? (() => { try { return parseRange(read("/proc/sys/net/ipv4/ip_local_port_range")); } catch { return null; } })();
const isWsl = (osrelease) => { try { return /microsoft/i.test(String(osrelease() ?? "")); } catch { return false; } };
const isMirrored = (run, range) => { const m = run("wslinfo", ["--networking-mode"]); return m !== null ? /mirrored/i.test(m) : narrow(range); };

/** Idempotent: `iptables -C` before `-I`, per rule. `{ applied, range }`, or null when not a mirrored WSL guest. */
export function ensureNatPin({ run = sh, read = (p) => readFileSync(p, "utf8"), osrelease = readRelease } = {}) {
  if (!isWsl(osrelease)) return null;
  const range = guestRange(run, read);
  if (!range || !isMirrored(run, range)) return null;
  let applied = 0;
  for (const rule of natPinRules(range, bridgeSubnets({ run }))) {
    if (run("iptables", checkArgs(rule)) !== null) continue;
    if (run("iptables", rule) !== null) applied++;
  }
  return { applied, range: `${range[0]}-${range[1]}` };
}

/** `/health` net block: `{ mirrored, port_range, nat_pin, degraded }`; degraded = mirrored without the pin. Off WSL: not mirrored, not degraded. */
export function netState({ osrelease = readRelease, read = (p) => readFileSync(p, "utf8"), run = sh } = {}) {
  const off = { mirrored: false, port_range: null, nat_pin: null, degraded: false };
  try {
    if (!isWsl(osrelease)) return off;
    const range = guestRange(run, read);
    if (!isMirrored(run, range)) return { ...off, port_range: range ? `${range[0]}-${range[1]}` : null };
    const pinned = Boolean(range) && natPinRules(range, bridgeSubnets({ run })).every((r) => run("iptables", checkArgs(r)) !== null);
    return { mirrored: true, port_range: range ? `${range[0]}-${range[1]}` : null, nat_pin: pinned, degraded: !pinned };
  } catch { return off; }
}

/** #6530: lanes reach the agent at host.docker.internal = host-gateway = the default bridge's gateway (IPv4). Falls back to docker0's usual address. */
export function bridgeGateways({ run = sh } = {}) {
  const out = (run("docker", ["network", "inspect", "-f", "{{range .IPAM.Config}}{{.Gateway}} {{end}}", "bridge"]) ?? "").split(/\s+/).filter((g) => /^\d+\.\d+\.\d+\.\d+$/.test(g));
  return out.length ? out : ["172.17.0.1"];
}

export const isLoopbackHost = (h) => !h || h === "localhost" || h === "::1" || /^127\./.test(h);

/** Can a sandbox reach the agent? GET /health on each bridge gateway from the host; `{ ok, host, error? }`. `get` is injectable for tests. */
export async function probeSandboxReach({ gateways, port, get }) {
  let last = { ok: false, host: null, error: "no bridge gateway" };
  for (const host of gateways) {
    try {
      const r = await get(`http://${host}:${port}`, "GET", "/health", { timeoutMs: 3000 });
      if (r?.status === 200) return { ok: true, host };
      last = { ok: false, host, error: `HTTP ${r?.status}` };
    } catch (e) { last = { ok: false, host, error: String(e?.code ?? e?.message ?? e).slice(0, 120) }; }
  }
  return last;
}
