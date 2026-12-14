import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";

import * as Server from "./server.ts";

Layer.launch(Server.layer.pipe(Layer.provide(NodeServices.layer))).pipe(NodeRuntime.runMain);
