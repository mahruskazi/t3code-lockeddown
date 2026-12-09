import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { VendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const isTerminal = (state: ProviderInstallState) =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";

const claudeCli = `#!/bin/sh\nprintf '%s\\n' '2.1.400 (Claude Code)'\n`;

/** A temp HOME whose PATH holds only the vendor install folders and a few shell tools. */
const makeHarness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vendor-install-" });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spawned: Array<string> = [];
  const recording = ChildProcessSpawner.make((command) => {
    if (command._tag === "StandardCommand")
      spawned.push([command.command, ...command.args].join(" "));
    return spawner.spawn(command);
  });
  const service = yield* VendorCliInstallation.make().pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, recording),
  );
  // Only the tools the fixtures use, so a real CLI on this machine never answers the verify.
  const tools = `${home}/tools`;
  yield* fs.makeDirectory(tools);
  for (const tool of ["cat", "chmod", "mkdir", "sleep", "touch"]) {
    const target = (yield* fs.exists(`/bin/${tool}`)) ? `/bin/${tool}` : `/usr/bin/${tool}`;
    yield* fs.symlink(target, `${tools}/${tool}`);
  }
  const env = yield* withVendorCliInstallPath({ HOME: home, PATH: tools }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
  );
  const finished = (driver: VendorCliInstallDriver, operationId: string | null) =>
    service.changes(driver).pipe(
      Stream.filter((state) => state.operationId === operationId && isTerminal(state)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  return { fs, home, service, env, finished, spawned };
});

// Every case runs a POSIX shell script.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("VendorCliInstallation", () => {
  // [fork:lockdown] Tripwire: a missing CLI is never installed by piping a vendor script from the
  // network into a shell. Nothing is spawned, and the user is asked to install it.
  it.live.each(["claudeAgent", "codex"] as const)(
    "never runs the vendor install script for %s",
    (driver) =>
      Effect.gen(function* () {
        const { service, env, finished, spawned } = yield* makeHarness;
        const started = yield* service.start({ driver, env });
        const done = yield* finished(driver, started.operationId);
        assert.strictEqual(done.phase, "failed");
        assert.include(done.message, "does not run the");
        assert.deepEqual(spawned, []);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("uses a CLI already on PATH", () =>
    Effect.gen(function* () {
      const { fs, home, service, env, finished, spawned } = yield* makeHarness;
      yield* fs.makeDirectory(`${home}/.local/bin`, { recursive: true });
      yield* fs.writeFileString(`${home}/.local/bin/claude`, claudeCli, { mode: 0o755 });
      const started = yield* service.start({ driver: "claudeAgent", env });
      assert.deepInclude(yield* finished("claudeAgent", started.operationId), {
        phase: "succeeded",
        source: "local",
        executablePath: `${home}/.local/bin/claude`,
        installedVersion: "2.1.400",
      });
      assert.isFalse(spawned.some((command) => /curl|install\.sh|irm /u.test(command)));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("hands a missing CLI to the fallback under the same operation", () =>
    Effect.gen(function* () {
      const { service, env, finished } = yield* makeHarness;
      const fallbackState = yield* SubscriptionRef.make<ProviderInstallState>({
        driver: ProviderDriverKind.make("antigravity"),
        operationId: null,
        phase: "idle",
        downloadedBytes: 0,
        totalBytes: null,
        version: null,
        installedVersion: null,
        canRemove: false,
        message: null,
      });
      const fallback: VendorCliInstallation.VendorCliFallback = {
        start: SubscriptionRef.updateAndGet(fallbackState, (state) => ({
          ...state,
          operationId: "managed-1",
          phase: "downloading" as const,
        })).pipe(
          Effect.tap(() =>
            SubscriptionRef.update(fallbackState, (state) => ({
              ...state,
              phase: "succeeded" as const,
              source: "managed" as const,
              installedVersion: "1.5.8",
              executablePath: "/managed/agy",
              canRemove: true,
            })).pipe(Effect.forkDetach),
          ),
        ),
        state: SubscriptionRef.get(fallbackState),
        changes: SubscriptionRef.changes(fallbackState),
        cancel: () => Effect.void,
      };
      const started = yield* service.start({
        driver: "antigravity",
        env,
        verify: Effect.fail(
          new VendorCliInstallation.VendorCliInstallationError({
            driver: "antigravity",
            operation: "verify",
            detail: "No compatible CLI.",
          }),
        ),
        fallback,
      });
      const done = yield* finished("antigravity", started.operationId);
      assert.deepInclude(done, {
        phase: "succeeded",
        source: "managed",
        installedVersion: "1.5.8",
        executablePath: "/managed/agy",
        canRemove: true,
      });
      const supersededBy = Effect.fnUntraced(function* (
        operationId: string | null,
        change: (state: ProviderInstallState) => ProviderInstallState,
      ) {
        yield* finished("antigravity", operationId);
        const idle = yield* service.changes("antigravity").pipe(
          Stream.filter((state) => state.phase === "idle"),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* SubscriptionRef.update(fallbackState, change);
        yield* Fiber.join(idle);
      });
      // A later managed remove supersedes the result, so Settings stops offering Remove.
      yield* supersededBy(started.operationId, (state) => ({
        ...state,
        operationId: null,
        phase: "idle" as const,
        canRemove: false,
      }));
      // The same holds for a script install next to an older managed runtime, whose remove and
      // update checks leave its operation id unchanged.
      yield* SubscriptionRef.update(fallbackState, (state) => ({
        ...state,
        canRemove: true,
        installedVersion: "1.5.7",
      }));
      const verify = Effect.succeed({ executablePath: "/usr/local/bin/agy", version: "1.6.0" });
      const local = yield* service.start({
        driver: "antigravity",
        env: { ...env, RUN: "local" },
        verify,
        fallback,
      });
      yield* supersededBy(local.operationId, (state) => ({
        ...state,
        canRemove: false,
        installedVersion: null,
      }));
      const checked = yield* service.start({
        driver: "antigravity",
        env: { ...env, RUN: "checked" },
        verify,
        fallback,
      });
      yield* supersededBy(checked.operationId, (state) => ({ ...state, version: "1.6.1" }));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
