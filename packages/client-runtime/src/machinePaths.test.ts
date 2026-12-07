import { findProjectByPath } from "./state/projects.ts";
import { describe, expect, it } from "vite-plus/test";

import {
  defaultMachineId,
  machineIdOfPath,
  machinePath,
  workspaceMachineLabel,
} from "./machinePaths.ts";

const DIRECTORY = "/home/user/workspace/";
const LAPTOP = "agt_01kdvdna00ez2s2shpna0s9f01";
const GPU = "agt_01kdvdna00ez2s2shpna0s9f02";

describe("machinePath", () => {
  it("puts a typed path on the machine and keeps a kept root as it is", () => {
    expect(machinePath("demo", LAPTOP, DIRECTORY)).toBe(
      `/sandboxes/${LAPTOP}/home/user/workspace/demo`,
    );
    expect(machinePath("~/src/x", GPU, DIRECTORY)).toBe(`/sandboxes/${GPU}/home/user/src/x`);
    expect(machinePath("~", GPU, DIRECTORY)).toBe(`/sandboxes/${GPU}/home/user`);
    expect(machinePath("/tmp/../srv/", GPU, DIRECTORY)).toBe(`/sandboxes/${GPU}/srv/`);
    expect(machinePath("", GPU, DIRECTORY)).toBe(`/sandboxes/${GPU}/home/user/workspace/`);
    expect(machinePath(` /sandboxes/${LAPTOP}/home/user/x `, GPU, DIRECTORY)).toBe(
      `/sandboxes/${LAPTOP}/home/user/x`,
    );
  });

  it("tells the same directory on two machines apart", () => {
    const workspaces = [{ workspaceRoot: `/sandboxes/${LAPTOP}/home/user/workspace/demo` }];
    expect(findProjectByPath(workspaces, machinePath("demo", GPU, DIRECTORY))).toBeUndefined();
    expect(findProjectByPath(workspaces, machinePath("demo/", LAPTOP, DIRECTORY))).toBe(
      workspaces[0],
    );
  });
});

describe("machines of workspaces", () => {
  const machines = [
    { id: LAPTOP, name: "Laptop" },
    { id: GPU, name: "GPU box" },
  ];

  it("reads the machine of a kept root", () => {
    expect(machineIdOfPath(`/sandboxes/${GPU}/home/user/x`)).toBe(GPU);
    expect(machineIdOfPath(`/sandboxes/${GPU}`)).toBe(GPU);
    expect(machineIdOfPath("/home/user/x")).toBeNull();
    expect(machineIdOfPath(`/sandboxes/${GPU}x/home`)).toBeNull();
  });

  it("defaults to the machine of the latest workspace, else the first machine", () => {
    expect(
      defaultMachineId(machines, [
        { workspaceRoot: `/sandboxes/${LAPTOP}/a`, createdAt: "2026-12-01T00:00:00Z" },
        { workspaceRoot: `/sandboxes/${GPU}/b`, createdAt: "2026-12-02T00:00:00Z" },
        {
          workspaceRoot: "/sandboxes/agt_01kdvdna00ez2s2shpna0s9f09/c",
          createdAt: "2026-12-03T00:00:00Z",
        },
      ]),
    ).toBe(GPU);
    expect(defaultMachineId(machines, [])).toBe(LAPTOP);
    expect(defaultMachineId([], [])).toBeNull();
  });

  it("names a workspace's machines only when there are several", () => {
    expect(workspaceMachineLabel([`/sandboxes/${GPU}/x`], machines)).toBe("GPU box");
    expect(workspaceMachineLabel([`/sandboxes/${GPU}/x`, `/sandboxes/${LAPTOP}/x`], machines)).toBe(
      "Laptop, GPU box",
    );
    expect(workspaceMachineLabel([`/sandboxes/${GPU}/x`], machines.slice(1))).toBeNull();
    expect(workspaceMachineLabel(["/home/user/x"], machines)).toBeNull();
  });
});
