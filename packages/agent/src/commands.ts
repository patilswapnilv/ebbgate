import { resolve } from "node:path";
import { loadAgentRuntime, readAgentLocalFile, resolveConfigPath } from "./config.js";
import { runDaemon } from "./daemon.js";
import { inferNodeId, installAgent, type ServiceManager, uninstallAgent } from "./install.js";
import { busyArgToMode, writeMode } from "./mode.js";
import { DEFAULT_RUNNER_PORT } from "./paths.js";
import { startRunnerShim } from "./runner.js";
import { printStatus } from "./status.js";

export async function main(argv: string[]): Promise<void> {
  const [cmd, sub, ...rest] = argv;

  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return;
  }

  if (cmd === "agent") {
    if (sub === "install") {
      const opts = parseFlags(rest);
      const configPath = opts.config ? resolve(opts.config) : undefined;
      // One node in the config (the `ebbgate init` default)? Then --node is optional.
      const node =
        opts.node ??
        process.env.EBBGATE_NODE ??
        inferNodeId(configPath ?? resolveConfigPath(process.env, readAgentLocalFile()));
      const result = await installAgent({
        node,
        ...(opts.dispatcher ? { dispatcherUrl: opts.dispatcher } : {}),
        ...(opts.gateway ? { gatewayUrl: opts.gateway } : {}),
        ...(configPath ? { configPath } : {}),
        ...(opts.runnerHost ? { runnerHost: opts.runnerHost } : {}),
        ...(opts.envFile ? { envFile: resolve(opts.envFile) } : {}),
        ...(opts.serviceManager ? { serviceManager: opts.serviceManager } : {}),
      });
      if (result.kind === "systemd") {
        console.log(`installed systemd user service → ${result.path}`);
        console.log(`node=${node} dispatcher=${result.settings.dispatcherUrl}`);
        console.log(`config=${result.settings.configPath}`);
        console.log("check it: systemctl --user status ebbgate-agent.service");
        console.log("          ebbgate status");
      } else if (result.kind === "schtasks") {
        console.log(`installed Task Scheduler task → ${result.path}`);
        console.log(`node=${node} dispatcher=${result.settings.dispatcherUrl}`);
        console.log(`config=${result.settings.configPath}`);
        console.log("check it: schtasks /Query /TN EbbgateAgent");
        console.log("          ebbgate status");
      } else {
        console.log(`installed launch agent → ${result.path}`);
        console.log(`node=${node} dispatcher=${result.settings.dispatcherUrl}`);
        console.log(`config=${result.settings.configPath}`);
        console.log("check it: ebbgate doctor   (logs: /tmp/ebbgate-agent.err.log)");
      }
      if (/[/\\]_npx[/\\]/.test(process.argv[1] ?? "")) {
        console.log(
          "note: running from the npx cache, which can be cleared. For a stable path: " +
            "npm i -g ebbgate && ebbgate agent install",
        );
      }
      return;
    }
    if (sub === "uninstall") {
      const result = await uninstallAgent({});
      const label =
        result.kind === "systemd"
          ? "systemd user service"
          : result.kind === "schtasks"
            ? "Task Scheduler task"
            : "launch agent";
      console.log(
        result.removed
          ? `uninstalled ${label} (removed ${result.path})`
          : `${label} was not installed`,
      );
      return;
    }
    if (sub === "run") {
      const opts = parseFlags(rest);
      // Honour --node the same way install does (EBBGATE_NODE / saved node otherwise).
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...(opts.node ? { EBBGATE_NODE: opts.node } : {}),
        ...(opts.dispatcher ? { EBBGATE_DISPATCHER_URL: opts.dispatcher } : {}),
        ...(opts.config ? { EBBGATE_CONFIG: resolve(opts.config) } : {}),
        ...(opts.envFile ? { EBBGATE_ENV_FILE: resolve(opts.envFile) } : {}),
      };
      const config = loadAgentRuntime(env);
      console.error(`ebbgate agent running for node=${config.node} → ${config.dispatcherUrl}`);
      await runDaemon({ config });
      return;
    }
    throw new Error("usage: ebbgate agent install|uninstall|run");
  }

  if (cmd === "busy") {
    if (!sub) throw new Error("usage: ebbgate busy on|off|auto");
    const mode = busyArgToMode(sub);
    writeMode(mode);
    console.log(`mode=${mode}`);
    return;
  }

  if (cmd === "status") {
    console.log(await printStatus());
    return;
  }

  if (cmd === "runner") {
    const config = loadAgentRuntime();
    const port = Number(
      process.env.EBBGATE_RUNNER_PORT ?? config.runnerPort ?? DEFAULT_RUNNER_PORT,
    );
    const server = await startRunnerShim({
      port,
      host: config.runnerHost,
      gatewayUrl: config.gatewayUrl,
      timeoutMs: config.runnerTimeoutMs,
    });
    console.error(
      `ebbgate runner listening on ${config.runnerHost}:${port} → ${config.gatewayUrl}`,
    );
    if (isLoopback(config.runnerHost)) {
      console.error(
        "ebbgate runner: bound to loopback; a dispatcher on another machine cannot reach it. " +
          "Set EBBGATE_RUNNER_HOST (e.g. your VPN/Tailscale IP or 0.0.0.0).",
      );
    }
    await new Promise<void>((resolvePromise) => {
      server.on("close", () => resolvePromise());
    });
    return;
  }

  throw new Error(`unknown command: ${cmd}\n\n${helpText()}`);
}

/** True for addresses only reachable from this machine. */
export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

function parseFlags(args: string[]): {
  node?: string;
  dispatcher?: string;
  gateway?: string;
  config?: string;
  runnerHost?: string;
  envFile?: string;
  serviceManager?: ServiceManager;
} {
  const out: {
    node?: string;
    dispatcher?: string;
    gateway?: string;
    config?: string;
    runnerHost?: string;
    envFile?: string;
    serviceManager?: ServiceManager;
  } = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = args[i + 1];
    if (a === "--node" && next) {
      out.node = next;
      i++;
    } else if (a === "--dispatcher" && next) {
      out.dispatcher = next;
      i++;
    } else if (a === "--gateway" && next) {
      out.gateway = next;
      i++;
    } else if (a === "--env-file" && next) {
      out.envFile = next;
      i++;
    } else if (a === "--runner-host" && next) {
      out.runnerHost = next;
      i++;
    } else if (a === "--config" && next) {
      out.config = next;
      i++;
    } else if (a === "--systemd") {
      out.serviceManager = "systemd";
    } else if (a === "--launchd") {
      out.serviceManager = "launchd";
    } else if (a === "--schtasks") {
      out.serviceManager = "schtasks";
    }
  }
  return out;
}

function helpText(): string {
  return `ebbgate — local presence agent and runner shim

Usage:
  ebbgate agent install [--node <id>] [--dispatcher URL] [--gateway URL] [--config PATH]
                        [--runner-host HOST] [--env-file PATH] [--systemd|--schtasks|--launchd]
                        (macOS launchd; Linux systemd — default on Linux / --systemd;
                         Windows Task Scheduler — default on Windows / --schtasks)
  ebbgate agent uninstall
  ebbgate agent run [--node <id>]   presence loop (infers node from a one-node config)
  ebbgate busy on|off|auto
  ebbgate status                    idle/battery via ioreg+pmset (macOS), loginctl+upower
                                    (Linux), or Win32 last-input+CIM (Windows); mode-only
                                    fallback when collectors are missing
  ebbgate runner
`;
}

function printHelp(): void {
  console.log(helpText());
}
