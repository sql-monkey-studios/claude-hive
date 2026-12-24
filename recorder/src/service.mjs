#!/usr/bin/env node
// `npm run helper:install` and `helper:remove`: the call recorder helper (helper.mjs) at login, as a launchd agent (macOS), a systemd
// user unit (Linux) or a Task Scheduler task (Windows), the way core/src/boot.ts installs the hive's daemon.
//
// Its names must not have "hive" in them: check M01 wants exactly one `dev.claude-hive.*` agent, and the scan for the old system
// (core/src/remnants.ts) removes what else is called hive.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dataDir, loadConfig } from "./config.mjs";

export const LABEL = "dev.call-recorder.helper";
export const UNIT = "call-recorder-helper.service";
export const TASK = "Call recorder helper";
/** a crashed helper is started again at most this often (its logins slow down by themselves: helper.mjs keepConnected) */
const AGAIN_S = 30;
/** set in the shell of whoever installs it, a service would not have them */
const KEPT_ENV = ["PATH", "HIVE_RECORDER_DIR", "HIVE_RECORDER_CONFIG", "HIVE_HUB_URL", "HIVE_WHISPER_MODEL"];

/** the node to run with: Homebrew removes the versioned folder of `process.execPath` at its next upgrade, but not its link */
export function stableNode({ exec = process.execPath, links = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"], real = realpathSync, exists = existsSync } = {}) {
  const there = links.filter((l) => exists(l));
  // the upgrade happened while this process ran: its own node is gone
  if (!exists(exec)) return there[0] ?? exec;
  return there.find((l) => real(l) === real(exec)) ?? exec;
}

const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** t: {node, script, logFile, env: {NAME: value}} */
export const launchdPlist = (t) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(t.node)}</string><string>${xml(t.script)}</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>${AGAIN_S}</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(t.env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join("")}</dict>
  <key>StandardErrorPath</key><string>${xml(t.logFile)}</string>
</dict>
</plist>
`;

const unitValue = (s) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
/** KillMode=process: a recording it started must not end with it */
export const systemdUnit = (t) => `[Unit]
Description=Call recorder helper

[Service]
ExecStart="${unitValue(t.node)}" "${unitValue(t.script)}"
${Object.entries(t.env).map(([k, v]) => `Environment="${k}=${unitValue(v)}"`).join("\n")}
Restart=on-failure
RestartSec=${AGAIN_S}
KillMode=process
StandardError=append:${t.logFile}

[Install]
WantedBy=default.target
`;

const psq = (s) => `'${s.replace(/'/g, "''")}'`;
/** a task cannot carry an environment, so node reads the HIVE_ ones from a file; PATH is the member's own there */
export const envFile = (env) => Object.entries(env).filter(([k]) => k !== "PATH").map(([k, v]) => `${k}='${v}'\n`).join("");
/** as the daemon's task: at logon, no window, and again every 5 minutes, when a second copy finds the lock taken and ends */
export const windowsTask = (t) =>
  [
    `$ErrorActionPreference = "Stop"`,
    `$a = New-ScheduledTaskAction -Execute "conhost.exe" -Argument ${psq(`--headless "${t.node}" "--env-file=${t.envPath}" "${t.script}"`)}`,
    `$logon = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME`,
    `$every5 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)`,
    `$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero)`,
    `Register-ScheduledTask -TaskName ${psq(TASK)} -Action $a -Trigger @($logon, $every5) -Settings $s -Force | Out-Null`,
    `Start-ScheduledTask -TaskName ${psq(TASK)}`,
    "",
  ].join("\r\n");

const run = (bin, args) => execFileSync(bin, args, { stdio: ["ignore", "pipe", "pipe"] }).toString();
/** whether it worked; the reason it did not does not matter where this is used */
const works = (bin, args) => {
  try {
    run(bin, args);
    return true;
  } catch {
    return false;
  }
};
const plist = () => join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const unit = () => join(homedir(), ".config", "systemd", "user", UNIT);
const domain = () => `gui/${process.getuid()}`;
const write = (path, text) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, text));

const installed = () => {
  if (process.platform === "darwin") return works("launchctl", ["print", `${domain()}/${LABEL}`]);
  if (process.platform === "win32") return works("schtasks", ["/Query", "/TN", TASK]);
  return works("systemctl", ["--user", "is-active", UNIT]);
};

async function remove() {
  if (process.platform === "darwin") {
    works("launchctl", ["bootout", `${domain()}/${LABEL}`]);
    rmSync(plist(), { force: true });
  } else if (process.platform === "win32") {
    works("schtasks", ["/End", "/TN", TASK]);
    works("schtasks", ["/Delete", "/F", "/TN", TASK]);
  } else {
    works("systemctl", ["--user", "disable", "--now", UNIT]);
    rmSync(unit(), { force: true });
  }
  // it can take a moment to be gone
  for (let i = 0; installed(); i++) {
    if (i === 20) throw new Error("the helper is still installed: the system refused to remove it");
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function install() {
  await loadConfig(); // says what is missing now, not in a log nobody reads
  await remove();
  rmSync(join(dataDir(), "helper-logins.json"), { force: true }); // somebody is here: no waiting for earlier failures
  const node = stableNode();
  const env = Object.fromEntries(KEPT_ENV.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
  const t = { node, script: fileURLToPath(new URL("./helper.mjs", import.meta.url)), logFile: join(dataDir(), "helper.log"), env };
  if (process.platform === "darwin") {
    write(plist(), launchdPlist(t));
    run("launchctl", ["bootstrap", domain(), plist()]);
  } else if (process.platform === "win32") {
    const file = join(dataDir(), "helper-task.ps1");
    // with a BOM: Windows PowerShell 5.1 reads a script without one in the ANSI code page
    const envPath = join(dataDir(), "helper.env");
    write(envPath, envFile(env));
    write(file, `\uFEFF${windowsTask({ ...t, envPath })}`);
    run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file]);
  } else {
    write(unit(), systemdUnit(t));
    run("systemctl", ["--user", "daemon-reload"]);
    run("systemctl", ["--user", "enable", "--now", UNIT]);
  }
  console.log(`The call recorder helper runs now and from every login on. In a voice channel, type /record on Discord. Its log: ${t.logFile}`);
  if (process.platform === "darwin") console.log('macOS may ask to let "node" record the screen: allow it, so that the bot can see your game.');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const what = { install, remove: () => remove().then(() => console.log("The call recorder helper is removed.")) }[process.argv[2]];
  if (!what) throw new Error("usage: service.mjs install|remove");
  await Promise.resolve(what()).catch((e) => {
    console.error(`[helper] ${e.message}`);
    process.exitCode = 1;
  });
}
