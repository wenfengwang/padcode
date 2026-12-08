import { PaddockDriver, type PaddockDriverEnv } from "@t3tools/provider-paddock/server";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";

export type BuiltInDriversEnv = PaddockDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  PaddockDriver,
];

export const workOutlivesServer = (driver: string): boolean =>
  BUILT_IN_DRIVERS.some(
    (candidate) =>
      candidate.driverKind === driver && candidate.metadata.workOutlivesServer === true,
  );
