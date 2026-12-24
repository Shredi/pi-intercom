import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeMessage } from "./framing.ts";
import { getBrokerConnectTarget } from "./paths.ts";
import { getBrokerLaunchSpec, getBrokerSpawnOptions, probeBrokerEndpoint } from "./spawn.ts";

type StdStreamName = "stdout" | "stderr";

const brokerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "broker.ts");
const SOCKET_ERRORS = 4;

/**
 * Loaded into the real broker before broker.ts. Blocks the broker inside the health reply to a
 * "hold-*" request until the test releases it, throws after the reply to a "throw-*" request, and
 * records the outcome of every write to the stream under test. It adds no "error" listener.
 * The broker logs socket errors to stderr; for stdout the same line is sent through console.log.
 */
function preloadSource(streamName: StdStreamName): string {
  return `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";

const dir = process.env.PI_CODING_AGENT_DIR;
const socketWrite = net.Socket.prototype.write;
net.Socket.prototype.write = function (chunk, ...rest) {
  const requestId = /"requestId":"((?:hold|throw)-\\d+)"/.exec(String(chunk))?.[1];
  if (requestId?.startsWith("hold-")) {
    writeFileSync(join(dir, requestId + ".held"), "");
    const cell = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(join(dir, requestId + ".release"))) Atomics.wait(cell, 0, 0, 5);
  } else if (requestId) {
    setImmediate(() => { throw new Error("genuine uncaught exception"); });
  }
  return socketWrite.call(this, chunk, ...rest);
};

const stream = process.${streamName};
const streamWrite = stream.write;
stream.write = function (chunk, callback) {
  return streamWrite.call(this, chunk, (error) => {
    appendFileSync(join(dir, "writes.jsonl"), JSON.stringify({ text: String(chunk), code: error?.code ?? null }) + "\\n");
    callback?.(error);
  });
};
${streamName === "stdout" ? "console.error = console.log;" : ""}
`;
}

async function withBroker(
  streamName: StdStreamName,
  run: (broker: ChildProcess, agentDir: string, env: NodeJS.ProcessEnv) => Promise<void>,
): Promise<void> {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-io-"));
  // Empty transport variables keep Windows on the default named pipe.
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_INTERCOM_TRANSPORT: "", PI_INTERCOM_TCP: "" };
  let broker: ChildProcess | undefined;
  try {
    mkdirSync(path.join(agentDir, "intercom"));
    const preloadPath = path.join(agentDir, "preload.mjs");
    writeFileSync(preloadPath, preloadSource(streamName));
    const launch = getBrokerLaunchSpec(brokerPath, "npx", ["--no-install", "tsx"]);
    const options = getBrokerSpawnOptions(env, launch.captureStartupStderr);
    broker = spawn(launch.command, ["--import", pathToFileURL(preloadPath).href, ...launch.args], {
      ...options,
      stdio: streamName === "stdout" ? ["ignore", "pipe", "ignore"] : options.stdio,
    });
    await waitForBrokerHealth(broker, env);
    await run(broker, agentDir, env);
  } finally {
    if (broker?.pid !== undefined && broker.exitCode === null && broker.signalCode === null) {
      const exited = once(broker, "exit");
      broker.kill("SIGKILL");
      await exited;
    }
    rmSync(agentDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function waitUntil(
  broker: ChildProcess,
  description: string,
  predicate: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!await predicate()) {
    if (broker.exitCode !== null || broker.signalCode !== null) {
      throw new Error(`Broker exited (code=${broker.exitCode}, signal=${broker.signalCode}) while waiting for ${description}`);
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function waitForBrokerHealth(broker: ChildProcess, env: NodeJS.ProcessEnv): Promise<void> {
  return waitUntil(broker, "a broker health reply", async () =>
    await probeBrokerEndpoint(getBrokerConnectTarget(process.platform, env)) === "broker");
}

async function requestHealth(env: NodeJS.ProcessEnv, requestId: string): Promise<net.Socket> {
  const target = getBrokerConnectTarget(process.platform, env);
  assert.ok(typeof target === "string");
  const socket = net.connect(target);
  await once(socket, "connect");
  socket.on("error", () => {});
  writeMessage(socket, { type: "health", requestId });
  return socket;
}

for (const streamName of ["stderr", "stdout"] as const) {
  test(`broker survives logging socket errors to a closed ${streamName}`, { timeout: 60_000 }, async () => {
    await withBroker(streamName, async (broker, agentDir, env) => {
      const failedSocketErrorLogs = () => {
        const writesPath = path.join(agentDir, "writes.jsonl");
        if (!existsSync(writesPath)) return 0;
        return readFileSync(writesPath, "utf8").split("\n").slice(0, -1)
          .map((line) => JSON.parse(line) as { text: string; code: string | null })
          .filter((write) => write.text.startsWith("Socket error:") && write.code !== null)
          .length;
      };

      // More than one, because Node's console absorbs the first failed write by itself.
      for (let index = 0; index < SOCKET_ERRORS; index++) {
        const client = await requestHealth(env, `hold-${index}`);
        await waitUntil(broker, `held reply ${index}`, () => existsSync(path.join(agentDir, `hold-${index}.held`)));
        client.destroy();
        await once(client, "close");
        if (index === 0) {
          const reader = broker[streamName]!;
          reader.destroy();
          await once(reader, "close");
        }
        writeFileSync(path.join(agentDir, `hold-${index}.release`), "");
        // Proves the log line was written and that the write failed on the closed pipe.
        await waitUntil(broker, `failed socket error log ${index}`, () => failedSocketErrorLogs() > index);
        await waitForBrokerHealth(broker, env);
      }

      assert.equal(broker.exitCode, null);
      assert.equal(broker.signalCode, null);
    });
  });
}

test("a genuine uncaught exception still ends the broker", { timeout: 60_000 }, async () => {
  await withBroker("stderr", async (broker, _agentDir, env) => {
    let stderr = "";
    broker.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    const closed = once(broker, "close");
    const client = await requestHealth(env, "throw-0");
    assert.deepEqual(await closed, [1, null]);
    client.destroy();
    assert.match(stderr, /genuine uncaught exception/);
  });
});

test("spawnBrokerIfNeeded reports the real broker's own startup failure", { timeout: 60_000 }, async () => {
  const agentDir = mkdtempSync(path.join(tmpdir(), "pi-io-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  try {
    mkdirSync(path.join(agentDir, "intercom"));
    // A file where the broker needs a directory makes its constructor throw.
    writeFileSync(path.join(agentDir, "intercom", "pending-asks"), "");
    process.env.PI_CODING_AGENT_DIR = agentDir;
    // spawn.ts reads the agent directory at import time, so load a fresh copy.
    const imported = await import(`${new URL("./spawn.ts", import.meta.url).href}?case=${Date.now()}`) as typeof import("./spawn.ts");
    await assert.rejects(
      () => imported.spawnBrokerIfNeeded("npx", ["--no-install", "tsx"]),
      /Intercom broker exited before startup with code 1\nBroker stderr:\n[^]*EEXIST[^]*pending-asks/,
    );
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(agentDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
