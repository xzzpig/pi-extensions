// Fork-only helpers for sparse, schema-validated settings layers.
import type { GoalSettingsLayer } from "./goal-settings.ts";
type SettingsValue = string | number | boolean | null | undefined | SettingsValue[] | { [key: string]: SettingsValue };

function mergeValue(lower: SettingsValue, upper: SettingsValue): SettingsValue {
	if (upper === undefined) return lower;
	if (upper && typeof upper === "object" && !Array.isArray(upper)) {
		const result: { [key: string]: SettingsValue } = { ...(lower && typeof lower === "object" && !Array.isArray(lower) ? lower : {}) };
		for (const [key, value] of Object.entries(upper)) result[key] = mergeValue(result[key], value);
		return result;
	}
	return Array.isArray(upper) ? structuredClone(upper) : upper;
}

export function mergeSettingsLayers<T>(lower: T, upper: T): T {
	return mergeValue(lower as SettingsValue, upper as SettingsValue) as T;
}

export function hasSettingsPath(value: unknown, path: string): boolean {
	let current: SettingsValue = value as SettingsValue;
	for (const key of path.split(".")) {
		if (!current || typeof current !== "object" || Array.isArray(current)) return false;
		current = current[key];
	}
	return current !== undefined;
}

// Inputs have already passed their individual layer limits. Never validate
// the combined result as if it were another input file.
export function collectUnique(lists: readonly (readonly string[] | undefined)[]) {
	const seen = new Set<string>();
	const contributors: number[] = [];
	for (const [index, list] of lists.entries()) {
		const before = seen.size;
		for (const item of list ?? []) seen.add(item);
		if (seen.size > before) contributors.push(index);
	}
	return { items: [...seen], contributors };
}

const additivePaths = new Map<string, (layer: GoalSettingsLayer) => string[] | undefined>([
	["auditor.checklistExtra", layer => layer.auditor?.checklistExtra],
	["auditor.evidenceRequests", layer => layer.auditor?.evidenceRequests],
	["auditor.defaultReads", layer => layer.auditor?.defaultReads],
	["auditor.excludeTools", layer => layer.auditor?.excludeTools],
	["networkRecovery.recoverableErrors", layer => layer.networkRecovery?.recoverableErrors],
]);

export function additiveSetting(path: string, layers: readonly GoalSettingsLayer[]) {
	const read = additivePaths.get(path);
	if (!read) return undefined;
	const lists = layers.map(read);
	return lists.some(list => list !== undefined) ? collectUnique(lists) : undefined;
}
