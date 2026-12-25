import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { hostname } from "os";
import { getIntercomDirPath } from "./broker/paths.ts";
import { defaultMachineName } from "./cross-machine-envelope.ts";
import { validateRemoteArgv } from "./cross-machine-discovery.ts";

const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;
const INTERCOM_SCOPE_ID_ENV = "PI_INTERCOM_SCOPE_ID";

export function getAskTimeoutMs(): number {
  const raw = process.env.PI_INTERCOM_ASK_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_ASK_TIMEOUT_MS;
  }

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("PI_INTERCOM_ASK_TIMEOUT_MS must be a positive integer number of milliseconds");
  }
  return value;
}

export function getIntercomScopeId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const scopeId = env[INTERCOM_SCOPE_ID_ENV]?.trim();
  return scopeId ? scopeId : undefined;
}

/** Sets this process's broker routing scope. Children launched afterwards inherit it. */
export function setIntercomScopeId(scopeId: string | undefined): void {
  if (scopeId) process.env[INTERCOM_SCOPE_ID_ENV] = scopeId;
  else delete process.env[INTERCOM_SCOPE_ID_ENV];
}

export type InboundTriggerPolicy = "always" | "replies" | "never";
export type BusyDeliveryPolicy = "steer" | "human-first";

export interface CrossMachineConfig {
  /** Name peers use for this host in their Herdr saved-machine lists. */
  machineName: string;
  /** Command invoked through SSH on remote machines (herdr transport only). */
  remoteCommand: string;
  /** How cross-machine sends reach other machines: Herdr saved machines over SSH, or herdr-core's `hc`. */
  transport: "herdr" | "hc";
  /** The `hc` executable (hc transport). The HC_BIN environment variable overrides it. */
  hcBin: string;
  /** Program and leading arguments run on the remote machine through `hc exec`, without a shell (hc transport). */
  remoteArgv: string[];
  /** Per-machine relay argv, keyed by the machine name `hc` knows; an entry wins over `remoteArgv` (hc transport). */
  machines?: Record<string, { remoteArgv: string[] }>;
}

export type ProjectPlacement = "pane" | "tab" | "space";

/** How the intercom tool reaches the model: declared, or deferred for codemode scripts. */
export type ToolExposure = "direct" | "deferred";

export interface HerdrConfig {
  /** Herdr app only: the older placement setting, used when the top-level projectPlacement is unset. */
  projectPlacement: Exclude<ProjectPlacement, "tab">;
}

export interface IntercomConfig {
  /** Broker command used to spawn the broker process (e.g. "npx" or "bun") */
  brokerCommand: string;

  /** Arguments passed to the broker command before the broker script path */
  brokerArgs: string[];

  /** Require confirmation before non-reply sends from interactive sessions */
  confirmSend: boolean;

  /** Controls whether inbound broker messages may automatically trigger a model turn */
  inboundTrigger: InboundTriggerPolicy;

  /** Delivery priority for peers arriving during interactive agent runs */
  busyDelivery: BusyDeliveryPolicy;

  /**
   * How long an idle session waits before a message sent with noWake starts a turn anyway, unless a turn read it by
   * then. Unset: a noWake message never starts a turn. 0: it starts one at once.
   */
  noWakeDelayMs?: number;

  /** Optional custom status suffix shown after automatic lifecycle status */
  status?: string;

  /** Optional stable intercom session ID for restart-stable addressing */
  stableId?: string;
  
  /** Enable/disable intercom (default: true) */
  enabled: boolean;
  
  /** Show reply hint in incoming messages (default: true) */
  replyHint: boolean;

  /**
   * Register the intercom tool without declaring it, so it costs no prompt space and is
   * called from codemode scripts instead (default: direct).
   */
  toolExposure: ToolExposure;

  /** Cross-machine discovery and SSH relay settings. */
  crossMachine: CrossMachineConfig;

  /** Where a project pane opens; a host that can't open it there fails. Unset: beside the caller, or herdr.projectPlacement in the Herdr app. */
  projectPlacement?: ProjectPlacement;

  herdr: HerdrConfig;
}

export function getConfigPath(intercomDir: string = getIntercomDirPath()): string {
  return join(intercomDir, "config.json");
}

const defaults: IntercomConfig = {
  brokerCommand: "npx",
  brokerArgs: ["--no-install", "tsx"],
  confirmSend: false,
  inboundTrigger: "always",
  busyDelivery: "steer",
  enabled: true,
  replyHint: true,
  toolExposure: "direct",
  crossMachine: {
    machineName: defaultMachineName(hostname()),
    remoteCommand: "pi-intercom",
    transport: "herdr",
    hcBin: "hc",
    remoteArgv: ["pi-intercom"],
  },
  herdr: { projectPlacement: "pane" },
};

function withEnvHcBin(crossMachine: CrossMachineConfig): CrossMachineConfig {
  const hcBin = process.env.HC_BIN?.trim();
  return hcBin ? { ...crossMachine, hcBin } : crossMachine;
}

export function loadConfig(): IntercomConfig {
  const configPath = getConfigPath();
  if (!existsSync(configPath)) {
    return { ...defaults, crossMachine: withEnvHcBin({ ...defaults.crossMachine, remoteArgv: [...defaults.crossMachine.remoteArgv] }), herdr: { ...defaults.herdr } };
  }
  
  try {
    const raw = readFileSync(configPath, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Config must be a JSON object");
    }

    const parsedConfig = parsed as Record<string, unknown>;
    const config: IntercomConfig = {
      ...defaults,
      crossMachine: { ...defaults.crossMachine, remoteArgv: [...defaults.crossMachine.remoteArgv] },
      herdr: { ...defaults.herdr },
    };

    if (Object.hasOwn(parsedConfig, "brokerCommand")) {
      if (typeof parsedConfig.brokerCommand !== "string") {
        throw new Error(`"brokerCommand" must be a string`);
      }
      const brokerCommand = parsedConfig.brokerCommand.trim();
      if (!brokerCommand) {
        throw new Error(`"brokerCommand" must not be empty`);
      }
      config.brokerCommand = brokerCommand;
    }

    if (Object.hasOwn(parsedConfig, "brokerArgs")) {
      if (!Array.isArray(parsedConfig.brokerArgs)) {
        throw new Error(`"brokerArgs" must be an array`);
      }
      const brokerArgs: string[] = [];
      for (const arg of parsedConfig.brokerArgs) {
        if (typeof arg !== "string") {
          throw new Error(`"brokerArgs" items must be strings`);
        }
        brokerArgs.push(arg);
      }
      config.brokerArgs = brokerArgs;
    }

    if (Object.hasOwn(parsedConfig, "confirmSend")) {
      if (typeof parsedConfig.confirmSend !== "boolean") {
        throw new Error(`"confirmSend" must be a boolean`);
      }
      config.confirmSend = parsedConfig.confirmSend;
    }

    if (Object.hasOwn(parsedConfig, "enabled")) {
      if (typeof parsedConfig.enabled !== "boolean") {
        throw new Error(`"enabled" must be a boolean`);
      }
      config.enabled = parsedConfig.enabled;
    }

    if (Object.hasOwn(parsedConfig, "inboundTrigger")) {
      if (
        parsedConfig.inboundTrigger !== "always"
        && parsedConfig.inboundTrigger !== "replies"
        && parsedConfig.inboundTrigger !== "never"
      ) {
        throw new Error(`"inboundTrigger" must be "always", "replies", or "never"`);
      }
      config.inboundTrigger = parsedConfig.inboundTrigger;
    }

    if (Object.hasOwn(parsedConfig, "busyDelivery")) {
      if (parsedConfig.busyDelivery !== "steer" && parsedConfig.busyDelivery !== "human-first") {
        throw new Error(`"busyDelivery" must be "steer" or "human-first"`);
      }
      config.busyDelivery = parsedConfig.busyDelivery;
    }

    if (Object.hasOwn(parsedConfig, "noWakeDelayMs")) {
      const value = parsedConfig.noWakeDelayMs;
      // setTimeout fires at once for a delay that does not fit a 32-bit signed integer.
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
        throw new Error(`"noWakeDelayMs" must be a non-negative integer number of milliseconds`);
      }
      config.noWakeDelayMs = value;
    }

    if (Object.hasOwn(parsedConfig, "replyHint")) {
      if (typeof parsedConfig.replyHint !== "boolean") {
        throw new Error(`"replyHint" must be a boolean`);
      }
      config.replyHint = parsedConfig.replyHint;
    }

    if (Object.hasOwn(parsedConfig, "toolExposure")) {
      if (parsedConfig.toolExposure !== "direct" && parsedConfig.toolExposure !== "deferred") {
        throw new Error(`"toolExposure" must be "direct" or "deferred"`);
      }
      config.toolExposure = parsedConfig.toolExposure;
    }

    if (Object.hasOwn(parsedConfig, "status")) {
      if (typeof parsedConfig.status !== "string") {
        throw new Error(`"status" must be a string`);
      }
      config.status = parsedConfig.status;
    }

    if (Object.hasOwn(parsedConfig, "stableId")) {
      if (typeof parsedConfig.stableId !== "string") {
        throw new Error(`"stableId" must be a string`);
      }
      const stableId = parsedConfig.stableId.trim();
      if (!stableId) {
        throw new Error(`"stableId" must not be empty`);
      }
      config.stableId = stableId;
    }

    if (Object.hasOwn(parsedConfig, "crossMachine")) {
      const value = parsedConfig.crossMachine;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(`"crossMachine" must be an object`);
      }
      const crossMachine = value as Record<string, unknown>;
      if (Object.hasOwn(crossMachine, "machineName")) {
        if (typeof crossMachine.machineName !== "string" || !crossMachine.machineName.trim()) {
          throw new Error(`"crossMachine.machineName" must be a non-empty string`);
        }
        config.crossMachine.machineName = crossMachine.machineName.trim();
      }
      if (Object.hasOwn(crossMachine, "remoteCommand")) {
        if (typeof crossMachine.remoteCommand !== "string" || !crossMachine.remoteCommand.trim()) {
          throw new Error(`"crossMachine.remoteCommand" must be a non-empty string`);
        }
        config.crossMachine.remoteCommand = crossMachine.remoteCommand.trim();
      }
      if (Object.hasOwn(crossMachine, "transport")) {
        if (crossMachine.transport !== "herdr" && crossMachine.transport !== "hc") {
          throw new Error(`"crossMachine.transport" must be "herdr" or "hc"`);
        }
        config.crossMachine.transport = crossMachine.transport;
      }
      if (Object.hasOwn(crossMachine, "hcBin")) {
        if (typeof crossMachine.hcBin !== "string" || !crossMachine.hcBin.trim()) {
          throw new Error(`"crossMachine.hcBin" must be a non-empty string`);
        }
        config.crossMachine.hcBin = crossMachine.hcBin.trim();
      }
      if (Object.hasOwn(crossMachine, "remoteArgv")) {
        const problem = validateRemoteArgv(crossMachine.remoteArgv);
        if (problem) throw new Error(`"crossMachine.remoteArgv" ${problem}`);
        config.crossMachine.remoteArgv = [...(crossMachine.remoteArgv as string[])];
      }
      if (Object.hasOwn(crossMachine, "machines")) {
        const machinesValue = crossMachine.machines;
        if (typeof machinesValue !== "object" || machinesValue === null || Array.isArray(machinesValue)) {
          throw new Error(`"crossMachine.machines" must be an object`);
        }
        const machines: Record<string, { remoteArgv: string[] }> = {};
        for (const [name, entry] of Object.entries(machinesValue as Record<string, unknown>)) {
          if (name === "__proto__" || name === "constructor" || name === "prototype") {
            throw new Error(`"crossMachine.machines" name ${JSON.stringify(name)} is reserved`);
          }
          if (!name.trim() || name.includes("@")) {
            throw new Error(`"crossMachine.machines" name ${JSON.stringify(name)} must be non-empty and must not contain "@"`);
          }
          if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
            throw new Error(`"crossMachine.machines.${name}" must be an object`);
          }
          const argv = (entry as Record<string, unknown>).remoteArgv;
          const problem = validateRemoteArgv(argv);
          if (problem) throw new Error(`"crossMachine.machines.${name}.remoteArgv" ${problem}`);
          machines[name] = { remoteArgv: [...(argv as string[])] };
        }
        config.crossMachine.machines = machines;
      }
    }

    config.crossMachine = withEnvHcBin(config.crossMachine);

    if (Object.hasOwn(parsedConfig, "herdr")) {
      const value = parsedConfig.herdr;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error(`"herdr" must be an object`);
      }
      const herdr = value as Record<string, unknown>;
      if (Object.hasOwn(herdr, "projectPlacement")) {
        if (herdr.projectPlacement !== "pane" && herdr.projectPlacement !== "space") {
          throw new Error(`"herdr.projectPlacement" must be "pane" or "space"`);
        }
        config.herdr.projectPlacement = herdr.projectPlacement;
      }
    }

    if (Object.hasOwn(parsedConfig, "projectPlacement")) {
      const placement = parsedConfig.projectPlacement;
      if (placement !== "pane" && placement !== "tab" && placement !== "space") {
        throw new Error(`"projectPlacement" must be "pane", "tab", or "space"`);
      }
      config.projectPlacement = placement;
    }

    return config;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to load intercom config at ${configPath}: ${message}`, { cause: error });
  }
}

/** The config file mtime in ms, or undefined when it cannot be read. Take it before loadConfig() and pass it to the reloader. */
export function configMtime(configPath: string): number | undefined {
  try {
    return statSync(configPath).mtimeMs;
  } catch {
    return undefined;
  }
}

export interface CrossMachineConfigReloader {
  /** Re-reads the config file when its mtime changed since the last read. A load error keeps the previous settings and is returned in `error`. */
  refresh(): { crossMachine: CrossMachineConfig; error?: string };
}

export function createCrossMachineConfigReloader(initial: CrossMachineConfig, initialMtime: number | undefined = configMtime(getConfigPath())): CrossMachineConfigReloader {
  let current = initial;
  let seenMtime = initialMtime;
  return {
    refresh() {
      const mtime = configMtime(getConfigPath());
      if (mtime === seenMtime) return { crossMachine: current };
      try {
        current = loadConfig().crossMachine;
        seenMtime = mtime;
        return { crossMachine: current };
      } catch (error) {
        // seenMtime stays, so the next send retries and reports again until the file is fixed.
        return { crossMachine: current, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
