import { createInMemoryManager as manager, createInMemoryPolicyLoader as loader, type InMemoryScope } from './manager-harness';
import type { ScopeConfig } from '#src/types';
import type { FilePolicyLoader } from '#src/config/policy-loader';

type Fixtures = { global: ScopeConfig; project?: ScopeConfig; agent?: Record<string, ScopeConfig>; projectAgent?: Record<string, ScopeConfig> };
function scopes(input: Fixtures): InMemoryScope[] {
  const list: InMemoryScope[] = [{name:'global', config:input.global, floorsWhenInvalid:false}];
  if (input.project) list.push({name:'project', config:input.project, floorsWhenInvalid:true});
  for (const [name, agents] of [['agent', input.agent], ['project-agent', input.projectAgent]] as const) {
    for (const [agentName, config] of Object.entries(agents ?? {})) list.push({name, agentName, config, floorsWhenInvalid:true});
  }
  return list;
}
export const createInMemoryManager = (input: Fixtures) => manager(scopes(input));
export const createInMemoryPolicyLoader = (input: Fixtures) => loader(scopes(input));
export function scopeConfig(loader: FilePolicyLoader, name: string, agentName?: string): ScopeConfig {
  const scope = loader.loadScopes(agentName).find(scope => scope.name === name);
  if (!scope) throw new Error(`Missing scope: ${name}`);
  return scope.config;
}
