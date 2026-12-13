import { chmodSync, existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `ebbgate swiftbar install|uninstall`: link the shipped SwiftBar plugin into the
 * user's plugin folder. Never overwrites a real file without `--force`.
 */

export const SWIFTBAR_PLUGIN_NAME = "ebbgate.30s.sh";
export const DEFAULT_SWIFTBAR_DIR = join(homedir(), "SwiftBar");

export interface SwiftBarInstallDeps {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
  homedir?: () => string;
  /** Override plugin source resolution (tests). */
  resolvePlugin?: () => string;
  existsSync?: typeof existsSync;
  mkdirSync?: typeof mkdirSync;
  symlinkSync?: typeof symlinkSync;
  unlinkSync?: typeof unlinkSync;
  lstatSync?: typeof lstatSync;
  chmodSync?: typeof chmodSync;
}

export class SwiftBarUsageError extends Error {}

/**
 * Resolve the plugin script shipped with the npm package (or the repo copy
 * when developing from a checkout).
 */
export function resolveSwiftBarPluginScript(fromUrl: string = import.meta.url): string {
  const here = dirname(fileURLToPath(fromUrl));
  // Published layout: packages/cli/dist/cli.js → packages/cli/plugins/swiftbar/…
  const packed = join(here, "..", "plugins", "swiftbar", SWIFTBAR_PLUGIN_NAME);
  // Monorepo: packages/cli/src|dist → repo plugins/swiftbar/…
  const repo = join(here, "..", "..", "..", "plugins", "swiftbar", SWIFTBAR_PLUGIN_NAME);
  // From source (vitest / tsx), prefer the repo copy even if a leftover prepack
  // tree exists under packages/cli/plugins (pack tests create that mid-suite).
  const fromSrc = /[/\\]src$/.test(here);
  if (fromSrc && existsSync(repo)) return repo;
  if (existsSync(packed)) return packed;
  if (existsSync(repo)) return repo;
  throw new SwiftBarUsageError(
    `SwiftBar plugin not found next to the CLI (looked for ${packed} and ${repo})`,
  );
}

function parseArgs(argv: string[]): {
  cmd: "install" | "uninstall" | "help";
  dir: string | undefined;
  force: boolean;
} {
  let cmd: "install" | "uninstall" | "help" | undefined;
  let dir: string | undefined;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "install" || a === "uninstall" || a === "help" || a === "--help" || a === "-h") {
      cmd = a === "--help" || a === "-h" ? "help" : a;
      continue;
    }
    if (a === "--force") {
      force = true;
      continue;
    }
    if (a === "--dir") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new SwiftBarUsageError("--dir needs a path");
      dir = v;
      continue;
    }
    if (a.startsWith("--dir=")) {
      dir = a.slice("--dir=".length);
      if (!dir) throw new SwiftBarUsageError("--dir needs a path");
      continue;
    }
    throw new SwiftBarUsageError(`unknown argument ${a}`);
  }
  return { cmd: cmd ?? "help", dir, force };
}

function helpText(): string {
  return `ebbgate swiftbar — install the macOS menu-bar plugin

Usage:
  ebbgate swiftbar install [--dir PATH] [--force]
  ebbgate swiftbar uninstall [--dir PATH]

Links plugins/swiftbar/ebbgate.30s.sh into the SwiftBar plugin folder
(default: ~/SwiftBar; SwiftBar → Settings shows yours). The plugin runs
\`ebbgate status --swiftbar\` every 30s. Set EG_PAPERCLIP_SECRET (or a mode-600
.env that status can load) so the menu can reach the dispatcher.
`;
}

function pluginTarget(dir: string): string {
  return join(dir, SWIFTBAR_PLUGIN_NAME);
}

export async function runSwiftBarCommand(
  argv: string[],
  deps: SwiftBarInstallDeps = {},
): Promise<number> {
  const out = deps.out ?? ((l: string) => process.stdout.write(`${l}\n`));
  const err = deps.err ?? ((l: string) => process.stderr.write(`${l}\n`));
  const exists = deps.existsSync ?? existsSync;
  const mkdir = deps.mkdirSync ?? mkdirSync;
  const symlink = deps.symlinkSync ?? symlinkSync;
  const unlink = deps.unlinkSync ?? unlinkSync;
  const lstat = deps.lstatSync ?? lstatSync;
  const chmod = deps.chmodSync ?? chmodSync;
  const home = deps.homedir ?? homedir;

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    err(`ebbgate swiftbar: ${(e as Error).message}`);
    err(helpText());
    return 2;
  }

  if (parsed.cmd === "help") {
    out(helpText());
    return 0;
  }

  const dir = resolve(parsed.dir ?? join(home(), "SwiftBar"));
  const target = pluginTarget(dir);

  if (parsed.cmd === "uninstall") {
    if (!exists(target)) {
      out(`no plugin at ${target}`);
      return 0;
    }
    try {
      unlink(target);
    } catch (e) {
      err(`ebbgate swiftbar uninstall: ${(e as Error).message}`);
      return 1;
    }
    out(`removed ${target}`);
    return 0;
  }

  // install
  let source: string;
  try {
    source = deps.resolvePlugin?.() ?? resolveSwiftBarPluginScript();
  } catch (e) {
    err(`ebbgate swiftbar install: ${(e as Error).message}`);
    return 1;
  }

  if (!exists(source)) {
    err(`ebbgate swiftbar install: plugin missing at ${source}`);
    return 1;
  }

  mkdir(dir, { recursive: true });

  if (exists(target)) {
    let isLink = false;
    try {
      isLink = lstat(target).isSymbolicLink();
    } catch {
      isLink = false;
    }
    if (!parsed.force && !isLink) {
      err(
        `ebbgate swiftbar install: ${target} already exists (not a symlink); pass --force to replace`,
      );
      return 1;
    }
    try {
      unlink(target);
    } catch (e) {
      err(`ebbgate swiftbar install: could not replace ${target}: ${(e as Error).message}`);
      return 1;
    }
  }

  try {
    symlink(source, target);
    // Ensure the linked script is executable for SwiftBar.
    chmod(target, 0o755);
  } catch (e) {
    err(`ebbgate swiftbar install: ${(e as Error).message}`);
    return 1;
  }

  out(`linked ${target} -> ${source}`);
  out("Open SwiftBar (or refresh plugins). The menu runs `ebbgate status --swiftbar`.");
  out(
    "Tip: export EG_PAPERCLIP_SECRET in SwiftBar's environment, or keep a mode-600 .env where status can find it.",
  );
  return 0;
}
