import {
  discoverLocalRuntimes,
  estimateLocalModel,
  filterLocalModels,
  type HardwareProfile,
  type LocalModelEstimate,
  probeHardware,
} from "@ebbgate/core";

export interface ProbeCommandOptions {
  json?: boolean;
  yaml?: boolean;
  includeSlow?: boolean;
  stdout?: (line: string) => void;
}

/**
 * `ebbgate probe` — print the host hardware profile and discovered local models.
 * Exit 0 even when GPUs / runtimes are missing (degraded profile + notes).
 */
export async function runProbeCommand(argv: string[]): Promise<number> {
  const json = argv.includes("--json");
  const yaml = argv.includes("--yaml");
  const includeSlow = argv.includes("--include-slow");
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`Usage: ebbgate probe [--json|--yaml] [--include-slow]

Probe this machine's compute profile (RAM / GPU / Metal / CUDA / ROCm / CPU),
classify it into hardware tiers t1–t5, and list local models with fit / speed
estimates. Models predicted under 10 tok/s are hidden unless --include-slow.

Never prints secrets. Missing nvidia-smi / rocm-smi / offline Ollama degrade
gracefully (notes on the profile).`);
    return 0;
  }

  const profile = await probeHardware();
  const runtimes = await discoverLocalRuntimes();
  const estimates: LocalModelEstimate[] = [];
  for (const rt of runtimes) {
    for (const modelId of rt.models) {
      estimates.push(estimateLocalModel(modelId, rt.id, profile));
    }
  }
  const models = filterLocalModels(estimates, { includeSlow });

  const payload = {
    hardware: profile,
    runtimes: runtimes.map((r) => ({
      id: r.id,
      kind: r.kind,
      baseUrl: r.baseUrl,
      models: r.models,
    })),
    models,
  };

  if (json) {
    console.log(JSON.stringify(payload, null, 2));
    return 0;
  }
  if (yaml) {
    console.log(formatCapabilityYaml(profile, models));
    return 0;
  }

  printHuman(profile, models, runtimes.length);
  return 0;
}

function printHuman(
  profile: HardwareProfile,
  models: LocalModelEstimate[],
  runtimeCount: number,
): void {
  console.log(
    `hardware tier ${profile.tier}  budget ${profile.modelBudgetGb} GB  ` +
      `${profile.accelerator}/${profile.memory}  RAM ${profile.ramGb} GB` +
      (profile.vramGb > 0 ? `  VRAM ${profile.vramGb} GB` : "") +
      (profile.gpu ? `  (${profile.gpu})` : ""),
  );
  if (profile.notes.length > 0) {
    for (const n of profile.notes) console.log(`  note: ${n}`);
  }
  console.log(`local runtimes discovered: ${runtimeCount}`);
  if (models.length === 0) {
    console.log("local models: (none visible; try --include-slow or start Ollama / LM Studio)");
    return;
  }
  console.log("local models (fit / predicted tok/s):");
  for (const m of models) {
    console.log(
      `  ${m.id}  ~${m.estimatedMemGb} GB  ${m.fits ? "fits" : "no-fit"}  ` +
        `~${m.predictedTokPerSec} tok/s${m.slow ? " (slow)" : ""}  [${m.providerId}]`,
    );
  }
}

/** Diagnostic YAML for AgentBar / operators — not a paste-ready ebbgate.yaml fragment. */
function formatCapabilityYaml(profile: HardwareProfile, models: LocalModelEstimate[]): string {
  const modelList = models
    .filter((m) => m.fits)
    .map((m) => m.id)
    .slice(0, 32);
  const lines = [
    `# Diagnostic output from ebbgate probe (not valid ebbgate.yaml — no hardware: key yet).`,
    `# Use GET /hardware or GET /providers for the AgentBar API shape.`,
    `profile:`,
    `  tier: ${profile.tier}`,
    `  ramGb: ${profile.ramGb}`,
    `  vramGb: ${profile.vramGb}`,
    `  memory: ${profile.memory}`,
    `  accelerator: ${profile.accelerator}`,
    `  modelBudgetGb: ${profile.modelBudgetGb}`,
    ...(profile.gpu ? [`  gpu: ${JSON.stringify(profile.gpu)}`] : []),
    `  models: [${modelList.map((m) => JSON.stringify(m)).join(", ")}]`,
  ];
  return `${lines.join("\n")}\n`;
}
