import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";

const reads = vi.hoisted(() => [] as Array<{ environmentId: string; enabled: boolean }>);

vi.mock(import("~/state/agents"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    isAgentAtom: ((environmentId: string | null) =>
      Atom.make(environmentId === "agt_scripts")) as never,
  };
});
vi.mock(import("~/components/files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: ((environmentId: string, _cwd: string, _path: string, enabled = true) => {
    reads.push({ environmentId, enabled });
    return {
      data: enabled
        ? { exists: true, truncated: false, contents: '{"scripts":[]}', relativePath: "t3.json" }
        : null,
      isPending: false,
      refresh: () => {},
    };
  }) as never,
}));

import { useT3ProjectFileState } from "./useT3ProjectFileScripts";

function Probe(props: { readonly environmentId: EnvironmentId }) {
  const state = useT3ProjectFileState(props.environmentId, "/home/user/workspace");
  return <p data-testid="status">{state.status}</p>;
}

it("never asks an agent for t3.json, while a T3 environment still reads it", async () => {
  reads.length = 0;
  await using agent = await render(<Probe environmentId={EnvironmentId.make("agt_scripts")} />, {
    router: false,
  });
  await expect.element(agent.getByTestId("status")).toHaveTextContent("missing");
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.every((read) => read.environmentId === "agt_scripts" && !read.enabled)).toBe(true);

  reads.length = 0;
  await using laptop = await render(<Probe environmentId={EnvironmentId.make("env_laptop")} />, {
    router: false,
  });
  await expect.element(laptop.getByTestId("status")).toHaveTextContent("valid");
  expect(reads.some((read) => read.environmentId === "env_laptop" && read.enabled)).toBe(true);
});
