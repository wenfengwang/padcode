import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";

import * as NetService from "@t3tools/shared/Net";
import packageJson from "../package.json" with { type: "json" };
import { acpMcpBridgeCommand, acpMcpCallCommand } from "./cli/acpMcpBridge.ts";
import { claudeHistoryCommand } from "./cli/claudeHistory.ts";
import { sharedServerCommandFlags } from "./cli/config.ts";
import { doctorCommand } from "./cli/doctor.ts";
import { runDefaultServerCommand, serveCommand } from "./cli/server.ts";
import { runServiceLauncherCli } from "./cli/serviceLauncher.ts";
import { servicePreflightCommand } from "./cli/servicePreflight.ts";
import { speechWorkerCommand } from "./cli/speechWorker.ts";
import { sshHelperCommand } from "./cli/sshHelper.ts";
import { extendConnectionAttemptTimeout, keepOutboundFetchOnHttp1 } from "./outboundHttp.ts";

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer);

const cli = Command.make("t3", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription("Run T3 Code in this terminal and open it in your browser."),
  Command.withHandler(runDefaultServerCommand),
  Command.withSubcommands([
    serveCommand,
    doctorCommand,
    acpMcpBridgeCommand,
    acpMcpCallCommand,
    // bin.ts runs the bare service invocation; this keeps flags and help working like other commands.
    Command.make("__service-launcher").pipe(
      Command.unlisted,
      // The launcher owns shutdown until its child exits; `runMain` would interrupt that shutdown.
      Command.withHandler(() => Effect.sync(() => void runServiceLauncherCli())),
    ),
    claudeHistoryCommand,
    speechWorkerCommand,
    sshHelperCommand,
    servicePreflightCommand,
  ]),
);

export function runCli() {
  extendConnectionAttemptTimeout();
  keepOutboundFetchOnHttp1();
  Command.run(cli, { version: packageJson.version }).pipe(
    Effect.provide(layerCliRuntime),
    NodeRuntime.runMain,
  );
}
