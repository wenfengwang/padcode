import type { Agent, TemplateRef } from "@paddockai/client";

export function canUpgradeAgent(
  agent: Pick<Agent, "template">,
  template: TemplateRef | null,
): boolean {
  return (
    template !== null &&
    agent.template !== null &&
    agent.template.name === template.name &&
    agent.template.version < template.version
  );
}
