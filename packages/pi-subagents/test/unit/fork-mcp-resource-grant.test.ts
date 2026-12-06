import assert from "node:assert/strict";
import { test } from "node:test";
import { planMcpDirectToolGrant } from "../../src/runs/shared/mcp-direct-tool-grant.ts";

const metadata = {
	fixture: {
		tools: [{ name: "get_guide" }],
		resources: [
			{ name: "WINDOWS.md", uri: "fixture://windows" },
			{ name: "Private Notes", uri: "fixture://private" },
		],
	},
};

const guide = { name: "fixture_get_guide", selector: "fixture/get_guide" };
const windows = { name: "fixture_read_windows_md", selector: "fixture/read_windows_md" };

test("adapter resource names drive selection and filtering without changing ordinary get_ tools", () => {
	const plan = (selectors: string[]) => planMcpDirectToolGrant({
		selectors,
		servers: { fixture: { includeTools: ["read_*", "get_guide"], excludeTools: ["fixture_read_private_notes"] } },
		metadata,
	});
	assert.deepEqual(plan(["fixture"]), { selections: [guide, windows], unresolvedSelectors: [] });
	assert.deepEqual(plan([windows.selector]), { selections: [windows], unresolvedSelectors: [] });
	for (const selector of ["fixture/get_windows_md", "fixture/read_private_notes"]) {
		assert.deepEqual(plan([selector]), { selections: [], unresolvedSelectors: [selector] });
	}
});

test("resource filters use adapter aliases, not the ordinary tool convenience aliases", () => {
	const legacyServer = "fixture-mcp";
	const legacyGuide = { name: "fixture-mcp_get_guide", selector: "fixture-mcp/get_guide" };
	assert.deepEqual(planMcpDirectToolGrant({
		selectors: [legacyServer],
		servers: { [legacyServer]: { excludeTools: ["fixture_2d_mcp_read_*"] } },
		metadata: { [legacyServer]: metadata.fixture },
	}), { selections: [legacyGuide], unresolvedSelectors: [] });
	assert.deepEqual(planMcpDirectToolGrant({
		selectors: ["fixture"],
		servers: { fixture: { includeTools: ["get_guide", "mcp_read_*"] } },
		metadata,
	}), { selections: [guide], unresolvedSelectors: [] });
});

test("an unselected server's current candidate shadows a legacy resource filter", () => {
	const server = "fixture-mcp";
	const conflict = "fixture_2d_mcp_read_windows_md";
	const select = (other: NonNullable<Parameters<typeof planMcpDirectToolGrant>[0]["metadata"][string]>) => planMcpDirectToolGrant({
		selectors: [`${server}/read_windows_md`],
		servers: { [server]: { excludeTools: ["fixture_2d_mcp_read_*"] }, other: {} },
		metadata: { [server]: metadata.fixture, other },
	});
	const selector = `${server}/read_windows_md`;
	const selected = { selections: [{ name: "fixture-mcp_read_windows_md", selector }], unresolvedSelectors: [] };
	assert.deepEqual(select({ tools: [{ name: conflict }] }), selected);
	assert.deepEqual(select({ executorAppNames: [conflict] }), selected);
	assert.deepEqual(select({ tools: [{ name: conflict, modelVisible: false }] }), { selections: [], unresolvedSelectors: [selector] });
});

test("adapter registration fits long resource names without shortening the selector", () => {
	const baseName = `read_${"a".repeat(65)}`;
	// pi-mcp-adapter 7.0.1 formatToolName output for the full fixture registration name.
	const registered = "fixture_read_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_437004d1";
	const selector = `fixture/${baseName}`;
	const plan = planMcpDirectToolGrant({
		selectors: [selector],
		servers: { fixture: { includeTools: [registered] } },
		metadata: { fixture: { resources: [{ name: "a".repeat(65), uri: "fixture://long" }] } },
	});
	assert.deepEqual(plan, { selections: [{ name: registered, selector }], unresolvedSelectors: [] });
});
