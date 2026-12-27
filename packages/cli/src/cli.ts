#!/usr/bin/env node
import { isEntrypoint, runAgentCli } from "@ebbgate/agent";
import { runAdmit } from "./admit.js";
import { runAwayCommand, runBackCommand } from "./away.js";
import { runConnectPaperclip } from "./connect-paperclip.js";

import { runDemoCommand } from "./demo.js";
import { runDoctorCommand } from "./doctor.js";
import { runDecisions, runStatusCommand, runWhy } from "./explain.js";
import { runInit } from "./init.js";
import { runProbeCommand } from "./probe.js";
import { runBudgetCommand, runProxyCommand } from "./proxy.js";
import { runServeCommand } from "./serve.js";
import { runSwiftBarCommand } from "./swiftbar.js";
import { runTaskCommand } from "./task.js";
import { runTryCommand } from "./try.js";

async function main(argv: string[]): Promise<void> {
  // Run in the directory the user invoked from. Via `pnpm ebbgate ...` the script
  // runs in the repo root, and pnpm/npm record the caller's directory in INIT_CWD.
  if (process.env.INIT_CWD && process.env.INIT_CWD !== process.cwd()) {
    process.chdir(process.env.INIT_CWD);
  }

  const [cmd] = argv;

  if (cmd === "init") {
    const args = argv.slice(1);
    const yes = args.includes("--yes") || args.includes("-y");
    const force = args.includes("--force");
    const node = flag(args, "--node");
    const publicUrl = flag(args, "--public-url");
    const cloudRunner = flag(args, "--cloud-runner");
    const paperclipApiUrl = flag(args, "--paperclip-url");
    const model = flag(args, "--model");
    const skipSmoke = args.includes("--skip-smoke") || process.env.EBBGATE_SKIP_SMOKE === "1";
    const result = await runInit({
      yes,
      force,
      ollama: ollamaMode(args, yes),
      ...(skipSmoke ? { smoke: false } : {}),
      answers: {
        ...(node ? { nodes: [{ id: node, prefer: true }] } : {}),
        ...(publicUrl ? { publicUrl } : {}),
        ...(cloudRunner ? { cloudRunner } : {}),
        ...(paperclipApiUrl ? { paperclipApiUrl } : {}),
        ...(model ? { model } : {}),
      },
    });
    if (yes) {
      // Secrets stay in the 0600 file; the summary masks them.
      console.log(`wrote:\n${result.files.map((f) => `  ${f}`).join("\n")}\n`);
      console.log(result.summary);
    }
    return;
  }

  if (cmd === "doctor") {
    process.exitCode = await runDoctorCommand(argv.slice(1));
    return;
  }

  if (cmd === "probe") {
    process.exitCode = await runProbeCommand(argv.slice(1));
    return;
  }

  if (cmd === "serve") {
    // Stays up until SIGINT/SIGTERM; exit explicitly once shutdown has finished.
    process.exit(await runServeCommand(argv.slice(1)));
  }

  if (cmd === "admit") {
    process.exitCode = await runAdmit(argv.slice(1));
    return;
  }

  if (cmd === "connect") {
    process.exitCode = await runConnectPaperclip(argv.slice(1));
    return;
  }

  if (cmd === "task") {
    process.exitCode = await runTaskCommand(argv.slice(1));
    return;
  }

  if (cmd === "status") {
    process.exitCode = await runStatusCommand(argv.slice(1));
    return;
  }

  if (cmd === "why") {
    process.exitCode = await runWhy(argv.slice(1));
    return;
  }

  if (cmd === "decisions") {
    process.exitCode = await runDecisions(argv.slice(1));
    return;
  }

  if (cmd === "proxy") {
    process.exitCode = await runProxyCommand(argv.slice(1));
    return;
  }

  if (cmd === "budget") {
    process.exitCode = await runBudgetCommand(argv.slice(1));
    return;
  }

  if (cmd === "demo") {
    await runDemoCommand(argv.slice(1));
    return;
  }

  if (cmd === "try") {
    // Stays up until SIGINT/SIGTERM; exit explicitly once shutdown has finished.
    process.exit(await runTryCommand(argv.slice(1)));
  }

  if (cmd === "away") {
    process.exitCode = await runAwayCommand(argv.slice(1));
    return;
  }

  if (cmd === "back") {
    process.exitCode = await runBackCommand(argv.slice(1));
    return;
  }

  if (cmd === "swiftbar") {
    process.exitCode = await runSwiftBarCommand(argv.slice(1));
    return;
  }

  if (cmd === "help" || cmd === "--help" || cmd === "-h" || !cmd) {
    console.log(`ebbgate — presence-aware task dispatcher for Paperclip agents

Usage:
  ebbgate try [--echo]           playground: dispatcher + mock Paperclip + local runner
                                 (Ollama or labelled echo) + in-process presence; no config
  ebbgate demo [--fast]          60-second simulation, no setup needed
  ebbgate init [--yes] [--force] [--node ID] [--public-url URL] [--cloud-runner URL]
               [--paperclip-url URL] [--model NAME] [--no-ollama] [--skip-smoke]
                                 write ebbgate.yaml + .env (secrets, mode 600); offers to
                                 install Ollama and pull a small model (--yes accepts);
                                 probes installed-but-stopped runtimes and 1-token smokes
  ebbgate serve [--config PATH] [--env PATH] [--with-runner [--gateway URL]]
               [--with-agent] [--node ID] [--json-logs]
                                 run the dispatcher here (loads ./ebbgate.yaml + ./.env);
                                 --with-runner also runs the runner shim (one machine);
                                 --with-agent also runs presence in-process (any OS)
  ebbgate doctor [--json] [--fix] [--config PATH] [--skip-smoke]
                                 check the setup (read-only); --fix applies safe
                                 repairs (chmod 600 on .env, create SQLite dirs);
                                 distinguishes installed-but-stopped runtimes; 1-token
                                 smokes (opt out with --skip-smoke / EBBGATE_SKIP_SMOKE);
                                 exit 1 on any failure after optional fixes
  ebbgate probe [--json|--yaml] [--include-slow]
                                 hardware tier + local model fit/speed (AgentBar)
  ebbgate admit --node <id> | --remote [--agent <id>] [--private]
                                 experimental admission probe for paperclip#17402
                                 (exit 0 admit, non-zero refuse; see admit --help)
  ebbgate connect paperclip [--yes] [--company ID] [--agent ID] [--name NAME]
                                 hire/patch the http agent, test-environment, sample issue
                                 (prints manual steps if the API is not permitted)
  ebbgate agent install [--node ID] [--dispatcher URL] [--systemd|--schtasks]
                                 macOS launchd / Linux systemd / Windows Task Scheduler
                                 presence agent (uninstall|run); dispatcher defaults to
                                 server.publicUrl in ebbgate.yaml
  ebbgate task add "<text>" [--agent ID] [--label L]... [--dispatcher URL] [--env PATH]
                                 submit a task like Paperclip would (secret from ./.env);
                                 prints the decision and the outcome; works with \`try\`
  ebbgate away [--dispatcher URL] [--env PATH]
                                 playground: mark the node offline immediately (no 90 s wait)
  ebbgate back [--dispatcher URL] [--env PATH]
                                 playground: clear away and drain the deferred queue


  ebbgate busy on|off|auto
  ebbgate status [--json|--swiftbar]
                                 presence, queue, and why each waiting task waits
                                 (secret from ./.env like serve); --swiftbar prints a
                                 SwiftBar / xbar menu (always exit 0)
  ebbgate swiftbar install [--dir PATH] [--force]
                                 link the macOS menu-bar plugin into ~/SwiftBar
  ebbgate swiftbar uninstall [--dir PATH]
  ebbgate why <taskId> [--json]  every routing decision for a task, outcome, and why
  ebbgate decisions [--task ID] [--agent ID] [--kind route|admission] [--limit N] [--json]
                                 the decision audit log, newest first
  ebbgate proxy [status|spend|events|pause|stop|resume] [--project NAME] [--oneline] [--abort] [--json]
                                 inspect and steer the localhost proxy via the dispatcher
                                 control plane (spend, live events, pause/stop/resume);
                                 status --oneline prints one statusline; secret from ./.env like serve
  ebbgate budget [--json]        daily/monthly spend vs caps, warnAt, per-provider/agent
  ebbgate runner
`);
    return;
  }

  // Delegate local node commands to @ebbgate/agent
  await runAgentCli(argv);
}

/**
 * Ollama setup: --no-ollama skips, --yes accepts (except a remote install script,
 * which always needs an interactive yes), a terminal asks, and anything else
 * (pipes, CI) skips with a message.
 */
export function ollamaMode(
  args: string[],
  yes: boolean,
  interactive: boolean = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CI,
): { mode: "ask" | "accept" | "skip"; skipReason?: string } {
  if (args.includes("--no-ollama")) {
    return { mode: "skip", skipReason: "Skipping Ollama setup (--no-ollama)." };
  }
  if (yes) return { mode: "accept" };
  if (interactive) return { mode: "ask" };
  return {
    mode: "skip",
    skipReason:
      "Not an interactive terminal, so init won't install anything. Re-run with --yes to accept.",
  };
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  const v = i >= 0 ? args[i + 1] : undefined;
  return v && !v.startsWith("--") ? v : undefined;
}

if (isEntrypoint(import.meta.url)) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

export { main };
