import { expect, it } from 'vitest';
import { createInMemoryManager } from '#test/helpers/manager-harness';

it('applies later broad matches and reports the winning profile file', () => {
	const manager = createInMemoryManager([
		{ name: 'global', floorsWhenInvalid: false, config: { profiles: { dev: { permission: { bash: { 'git push *': 'deny' } } } } } },
		{ name: 'global-local', floorsWhenInvalid: true, config: { profiles: { dev: { permission: { write: 'deny' } } } } },
		{ name: 'project', floorsWhenInvalid: true, config: { profiles: { dev: { permission: { bash: 'ask' } } } } },
		{ name: 'project-local', floorsWhenInvalid: true, config: { profiles: { dev: { permission: { bash: 'allow' } } } } },
		{ name: 'agent', agentName: 'worker', floorsWhenInvalid: true, config: { profileName: 'dev' } },
	]);
	const check = (surface: string) => manager.check({ kind: 'tool', surface, input: { command: 'git push origin main' }, agentName: 'worker' });
	expect(check('bash')).toMatchObject({ state: 'allow', origin: { scope: 'profile-project-local' } });
	expect(check('write')).toMatchObject({ state: 'deny', origin: { scope: 'profile-global-local' } });
	manager.configureForCwd(undefined);
	expect(check('bash')).toMatchObject({ state: 'deny', origin: { scope: 'profile-global' } });
});
