// Preload before importing the built package from dist-pkg. Workspace
// hoisting can otherwise hide a dependency on the host Pi install.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
	resolve(specifier, context, nextResolve) {
		assert.ok(!specifier.startsWith("@earendil-works/pi-"), `Preflight loaded ${specifier} from ${context.parentURL}`);
		return nextResolve(specifier, context);
	},
});
