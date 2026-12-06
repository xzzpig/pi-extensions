function endOfJsonString(source: string, offset: number): number {
	for (let i = offset + 1; i < source.length; i++) {
		if (source[i] === '"') return i;
		if (source[i] === "\\") i++;
	}
	return source.length;
}

function endOfJsonComment(source: string, offset: number, block: boolean): number {
	if (block) {
		const end = source.indexOf("*/", offset + 2);
		if (end === -1) throw new SyntaxError("Unterminated JSONC block comment");
		return end + 1;
	}
	let cursor = offset + 2;
	while (cursor < source.length && !/[\r\n]/.test(source.charAt(cursor))) cursor++;
	return cursor - 1;
}

/** Adapter configs allow a BOM, comments, and trailing commas, but not JSON5 values. */
export function stripAdapterJsonc(source: string): string {
	const chunks: string[] = [];
	let start = source.charCodeAt(0) === 0xfeff ? 1 : 0;
	let pendingComma: number | undefined;
	for (let i = start; i < source.length; i++) {
		const char = source.charAt(i);
		if (char === '"') {
			pendingComma = undefined;
			i = endOfJsonString(source, i);
			continue;
		}
		const next = source[i + 1];
		if (char === "/" && (next === "/" || next === "*")) {
			chunks.push(source.slice(start, i), " ");
			i = endOfJsonComment(source, i, next === "*");
			start = i + 1;
			continue;
		}
		if (char === "," && pendingComma === undefined) {
			chunks.push(source.slice(start, i), ",");
			pendingComma = chunks.length - 1;
			start = i + 1;
			continue;
		}
		if (/[ \t\r\n]/.test(char)) continue;
		if (pendingComma !== undefined && (char === "}" || char === "]")) chunks[pendingComma] = " ";
		pendingComma = undefined;
	}
	chunks.push(source.slice(start));
	return chunks.join("");
}
