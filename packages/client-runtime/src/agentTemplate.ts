export interface TemplateVersion {
  readonly name: string;
  readonly version: number;
}

export function canUpgradeAgent(
  agent: { readonly template: TemplateVersion | null },
  template: TemplateVersion | null,
): boolean {
  return (
    template !== null &&
    agent.template !== null &&
    agent.template.name === template.name &&
    agent.template.version < template.version
  );
}
