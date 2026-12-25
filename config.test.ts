import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { configMtime, createCrossMachineConfigReloader, getConfigPath, loadConfig } from "./config.ts";

async function withAgentDir<T>(agentDir: string, fn: () => T | Promise<T>): Promise<T> {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await fn();
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
}

test("getConfigPath uses the centralized intercom runtime directory", () => {
  assert.equal(getConfigPath("/tmp/pi-agent/intercom"), join("/tmp/pi-agent", "intercom", "config.json"));
});

test("loadConfig reads config below PI_CODING_AGENT_DIR", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));

  try {
    const intercomDir = join(root, "intercom");
    mkdirSync(intercomDir, { recursive: true });
    writeFileSync(join(intercomDir, "config.json"), JSON.stringify({ status: "platform-test" }));

    await withAgentDir(root, () => {
      assert.equal(loadConfig().status, "platform-test");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig defaults inboundTrigger to current auto-trigger behavior", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    await withAgentDir(root, () => {
      assert.equal(loadConfig().inboundTrigger, "always");
      assert.equal(loadConfig().busyDelivery, "steer");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig defaults cross-machine routing", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    await withAgentDir(root, () => {
      const config = loadConfig().crossMachine;
      assert.equal(config.remoteCommand, "pi-intercom");
      assert.equal(config.machineName.length > 0, true);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig accepts cross-machine overrides", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ crossMachine: {
      machineName: "laptop",
      remoteCommand: "/opt/tools/pi-intercom",
    } }));
    await withAgentDir(root, () => {
      assert.deepEqual(loadConfig().crossMachine, {
        machineName: "laptop",
        remoteCommand: "/opt/tools/pi-intercom",
        transport: "herdr",
        hcBin: process.env.HC_BIN?.trim() || "hc",
        remoteArgv: ["pi-intercom"],
      });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

async function withCrossMachine<T>(crossMachine: unknown, fn: () => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ crossMachine }));
    return await withAgentDir(root, fn);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("loadConfig defaults the hc transport keys and accepts overrides", async () => {
  const previous = process.env.HC_BIN;
  delete process.env.HC_BIN;
  try {
    const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
    try {
      await withAgentDir(root, () => {
        const config = loadConfig().crossMachine;
        assert.equal(config.transport, "herdr");
        assert.equal(config.hcBin, "hc");
        assert.deepEqual(config.remoteArgv, ["pi-intercom"]);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const remoteArgv = ["C:/Program Files/nodejs/node.exe", "C:\\tools\\pi-intercom\\cli.mjs"];
    await withCrossMachine({ transport: "hc", hcBin: "/opt/bin/hc", remoteArgv }, () => {
      const config = loadConfig().crossMachine;
      assert.deepEqual([config.transport, config.hcBin, config.remoteArgv], ["hc", "/opt/bin/hc", remoteArgv]);
    });
    process.env.HC_BIN = "/env/hc";
    await withCrossMachine({ hcBin: "/opt/bin/hc" }, () => assert.equal(loadConfig().crossMachine.hcBin, "/env/hc"));
  } finally {
    if (previous === undefined) delete process.env.HC_BIN;
    else process.env.HC_BIN = previous;
  }
});

test("loadConfig rejects invalid hc transport keys by name", async () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ transport: "ssh" }, /"crossMachine.transport" must be "herdr" or "hc"/],
    [{ hcBin: " " }, /"crossMachine.hcBin" must be a non-empty string/],
    [{ remoteArgv: [] }, /"crossMachine.remoteArgv" must be an array of 1 to 8 words/],
    [{ remoteArgv: "pi-intercom" }, /"crossMachine.remoteArgv" must be an array/],
    [{ remoteArgv: Array.from({ length: 9 }, () => "a") }, /"crossMachine.remoteArgv" must be an array of 1 to 8 words/],
    [{ remoteArgv: ["node", "a;b"] }, /"crossMachine.remoteArgv" words must be strings/],
    [{ remoteArgv: ["node", 7] }, /"crossMachine.remoteArgv" words must be strings/],
    [{ remoteArgv: ["-x"] }, /"crossMachine.remoteArgv" first word must not start with -/],
  ];
  for (const [crossMachine, pattern] of cases) {
    await withCrossMachine(crossMachine, () => assert.throws(() => loadConfig(), pattern));
  }
  await withCrossMachine({ remoteArgv: Array.from({ length: 8 }, () => "a") }, () => assert.equal(loadConfig().crossMachine.remoteArgv.length, 8));
});

test("loadConfig refuses a remoteArgv first word starting with - after leading spaces", async () => {
  await withCrossMachine({ remoteArgv: [" -x"] }, () =>
    assert.throws(() => loadConfig(), /"crossMachine.remoteArgv" first word must not start with -/));
  await withCrossMachine({ remoteArgv: ["C:/Program Files/x.exe"] }, () =>
    assert.deepEqual(loadConfig().crossMachine.remoteArgv, ["C:/Program Files/x.exe"]));
});

test("loadConfig accepts inboundTrigger replies policy", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ inboundTrigger: "replies", busyDelivery: "human-first" }));
    await withAgentDir(root, () => {
      assert.equal(loadConfig().inboundTrigger, "replies");
      assert.equal(loadConfig().busyDelivery, "human-first");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig ignores obsolete toolVisibility values", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ toolVisibility: "lazy", replyHint: false }));
    await withAgentDir(root, () => {
      assert.equal(loadConfig().replyHint, false);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig accepts a restart-stable intercom id", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ stableId: " pinned-worker " }));
    await withAgentDir(root, () => {
      assert.equal(loadConfig().stableId, "pinned-worker");
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig rejects invalid inboundTrigger values", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ inboundTrigger: "prompt" }));

    await withAgentDir(root, () => {
      assert.throws(
        () => loadConfig(),
        /Failed to load intercom config.*"inboundTrigger" must be "always", "replies", or "never"/,
      );
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig rejects empty cross-machine strings", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ crossMachine: { remoteCommand: "  " } }));
    await withAgentDir(root, () => {
      assert.throws(() => loadConfig(), /"crossMachine.remoteCommand" must be a non-empty string/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig rejects invalid busyDelivery values", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ busyDelivery: "prompt" }));
    await withAgentDir(root, () => {
      assert.throws(() => loadConfig(), /"busyDelivery" must be "steer" or "human-first"/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig reads per-machine relay argv and ignores unknown sub-keys", async () => {
  await withCrossMachine({ machines: { alpha: { remoteArgv: ["node", "a b/cli.mjs"], extra: 1 }, beta: { remoteArgv: ["pi-intercom"] } }, unknownKey: true }, () => {
    const config = loadConfig().crossMachine;
    assert.deepEqual(config.machines, { alpha: { remoteArgv: ["node", "a b/cli.mjs"] }, beta: { remoteArgv: ["pi-intercom"] } });
    assert.deepEqual(config.remoteArgv, ["pi-intercom"]);
  });
  await withCrossMachine({}, () => assert.equal(loadConfig().crossMachine.machines, undefined));
});

test("loadConfig rejects bad per-machine entries and names the key", async () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ machines: [] }, /"crossMachine.machines" must be an object/],
    [{ machines: { alpha: [] } }, /"crossMachine.machines.alpha" must be an object/],
    [{ machines: { alpha: {} } }, /"crossMachine.machines.alpha.remoteArgv" must be an array/],
    [{ machines: { alpha: { remoteArgv: ["-x"] } } }, /"crossMachine.machines.alpha.remoteArgv" first word must not start with -/],
    [{ machines: { alpha: { remoteArgv: [] } } }, /"crossMachine.machines.alpha.remoteArgv" must be an array of 1 to 8 words/],
    [{ machines: { "": { remoteArgv: ["x"] } } }, /"crossMachine.machines" name "" must be non-empty/],
    [JSON.parse('{"machines":{"__proto__":{"remoteArgv":["x"]}}}'), /"crossMachine.machines" name "__proto__" is reserved/],
    [{ machines: { constructor: { remoteArgv: ["x"] } } }, /name "constructor" is reserved/],
    [{ machines: { "a@b": { remoteArgv: ["x"] } } }, /"crossMachine.machines" name "a@b" must be non-empty and must not contain "@"/],
  ];
  for (const [crossMachine, pattern] of cases) {
    await withCrossMachine(crossMachine, () => assert.throws(() => loadConfig(), pattern));
  }
});

test("the cross-machine reloader picks up an mtime change and keeps the old config on a bad file", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    const file = join(root, "intercom", "config.json");
    const write = (text: string, seconds: number) => {
      writeFileSync(file, text);
      utimesSync(file, seconds, seconds);
    };
    write(JSON.stringify({ crossMachine: { machines: { alpha: { remoteArgv: ["one"] } } } }), 1_000_000);
    await withAgentDir(root, () => {
      const reloader = createCrossMachineConfigReloader(loadConfig().crossMachine);
      assert.deepEqual(reloader.refresh().crossMachine.machines, { alpha: { remoteArgv: ["one"] } });
      write(JSON.stringify({ crossMachine: { machines: { alpha: { remoteArgv: ["two"] } } } }), 1_000_100);
      assert.deepEqual(reloader.refresh().crossMachine.machines, { alpha: { remoteArgv: ["two"] } });
      write("{ not json", 1_000_200);
      const failed = reloader.refresh();
      assert.deepEqual(failed.crossMachine.machines, { alpha: { remoteArgv: ["two"] } });
      assert.match(failed.error ?? "", /Failed to load intercom config/);
      assert.match(reloader.refresh().error ?? "", /Failed to load intercom config/, "still reported until fixed");
      write(JSON.stringify({ crossMachine: { machines: { alpha: { remoteArgv: ["three"] } } } }), 1_000_300);
      const fixed = reloader.refresh();
      assert.equal(fixed.error, undefined);
      assert.deepEqual(fixed.crossMachine.machines, { alpha: { remoteArgv: ["three"] } });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig reads noWakeDelayMs, unset by default", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    await withAgentDir(root, () => {
      assert.equal(loadConfig().noWakeDelayMs, undefined);
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ noWakeDelayMs: 15000 }));
      assert.equal(loadConfig().noWakeDelayMs, 15000);
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ noWakeDelayMs: 0 }));
      assert.equal(loadConfig().noWakeDelayMs, 0);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig rejects a noWakeDelayMs that is not a non-negative integer", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    await withAgentDir(root, () => {
      for (const value of [-1, 1.5, "15s", null, 2_147_483_648]) {
        writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ noWakeDelayMs: value }));
        assert.throws(() => loadConfig(), /"noWakeDelayMs" must be a non-negative integer/, String(value));
      }
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig reads herdr.projectPlacement, defaulting to pane", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    await withAgentDir(root, () => {
      assert.equal(loadConfig().herdr.projectPlacement, "pane");
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ herdr: { projectPlacement: "space" } }));
      assert.equal(loadConfig().herdr.projectPlacement, "space");
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ herdr: { projectPlacement: "tab" } }));
      assert.throws(() => loadConfig(), /"herdr.projectPlacement" must be "pane" or "space"/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the cross-machine reloader reloads when the file changed after the mtime taken before the first load", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    const file = join(root, "intercom", "config.json");
    writeFileSync(file, JSON.stringify({ crossMachine: { machines: { alpha: { remoteArgv: ["one"] } } } }));
    utimesSync(file, 1_000_000, 1_000_000);
    await withAgentDir(root, () => {
      const before = configMtime(getConfigPath());
      const loaded = loadConfig().crossMachine;
      // An edit lands between the first mtime and the first load.
      writeFileSync(file, JSON.stringify({ crossMachine: { machines: { alpha: { remoteArgv: ["two"] } } } }));
      utimesSync(file, 1_000_100, 1_000_100);
      const reloader = createCrossMachineConfigReloader(loaded, before);
      assert.deepEqual(reloader.refresh().crossMachine.machines, { alpha: { remoteArgv: ["two"] } });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig reads a top-level projectPlacement next to herdr.projectPlacement, unset by default", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    await withAgentDir(root, () => {
      assert.equal(loadConfig().projectPlacement, undefined);
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ projectPlacement: "tab", herdr: { projectPlacement: "space" } }));
      assert.deepEqual([loadConfig().projectPlacement, loadConfig().herdr.projectPlacement], ["tab", "space"]);
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ projectPlacement: "window" }));
      assert.throws(() => loadConfig(), /"projectPlacement" must be "pane", "tab", or "space"/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadConfig defaults toolExposure to direct and accepts deferred", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-intercom-config-"));
  try {
    mkdirSync(join(root, "intercom"), { recursive: true });
    await withAgentDir(root, () => {
      assert.equal(loadConfig().toolExposure, "direct");
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ toolExposure: "deferred" }));
      assert.equal(loadConfig().toolExposure, "deferred");
      writeFileSync(join(root, "intercom", "config.json"), JSON.stringify({ toolExposure: "lazy" }));
      assert.throws(() => loadConfig(), /"toolExposure" must be "direct" or "deferred"/);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
