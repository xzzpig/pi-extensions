import type { BashCommand } from './command-enumeration';

// Identity, not text: a later standalone invocation must retain its own ask.
const parents = new WeakMap<BashCommand, BashCommand>();
export function rememberWrapper(child: BashCommand, parent: BashCommand): void {
	parents.set(child, parent);
}

export function nestedAsks(commands: readonly BashCommand[], asking: (index: number) => boolean): Set<number> {
	const covered = new Set<number>();
	const askingParents = new Set<BashCommand>();
	commands.forEach((command, index) => {
		if (!asking(index)) return;
		const parent = parents.get(command);
		if (parent && askingParents.has(parent) && contains(parent.executedCommandUnits, command)) covered.add(index);
		askingParents.add(command);
	});
	return covered;
}

function contains(units: readonly BashCommand[] | undefined, child: BashCommand): boolean {
	return units?.some(unit => (unit.text === child.text && (child.spellings ?? []).every(spelling => unit.spellings?.includes(spelling))) || contains(unit.executedCommandUnits, child)) ?? false;
}
