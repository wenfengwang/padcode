/**
 * The Padcode router runs one T3 server per signed-in user, several of them in one pod, all able
 * to reach the pod's cloud credentials. So a server it starts (PADCODE_ROUTER_SECRET set) must
 * run nothing the user controls on the pod itself. The managed policy the image installs says so,
 * and this checks it is in force before the server accepts the router.
 */
import type { ManagedPolicyDocument } from "@t3tools/contracts";

/** What the policy leaves open that a router-managed server must not allow, or undefined. */
export function routerModePolicyProblem(
  document: ManagedPolicyDocument | undefined,
): string | undefined {
  if (document === undefined) return "a managed policy is required";
  const limits = document.limits;
  if (limits?.clients === undefined || limits.clients.includes("remote")) {
    return "the policy must not allow remote clients (pairing links, T3 Connect)";
  }
  const drivers = limits.providers?.allowedDrivers;
  if (drivers === undefined || drivers.some((driver) => driver !== "paddock")) {
    return "the policy must allow only the paddock provider driver";
  }
  const workflows = document.settings?.workflowsEnabled;
  if (workflows?.value !== false || !workflows.locked) {
    return "the policy must lock workflowsEnabled to false (workflow files run in-process)";
  }
  if (limits.worktreeLayoutCommands !== false) {
    return "the policy must turn worktreeLayoutCommands off";
  }
  return undefined;
}
