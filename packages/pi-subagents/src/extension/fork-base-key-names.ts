// Lowercase string values of pi-tui Key. Keep config validation usable by
// native ESM preflight consumers; the parity test checks the pinned SDK.
export const BASE_KEY_NAMES = [
	"escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert", "clear",
	"home", "end", "pageup", "pagedown", "up", "down", "left", "right",
	"f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
	..."`-=[]\\;',./!@#$%^&*()_+|~{}:<>?",
];
