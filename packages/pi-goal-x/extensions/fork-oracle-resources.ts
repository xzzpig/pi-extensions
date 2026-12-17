import { DefaultResourceLoader, getAgentDir, SettingsManager, type ResourceLoader } from "@earendil-works/pi-coding-agent";
import { makeAuditorResourceLoader } from "./fork-auditor-resources.ts";

export async function disposeChildSession(session: {
	dispose?: () => void;
	extensionRunner?: { hasHandlers?: (event: string) => boolean; emit?: (event: never) => Promise<unknown> };
}): Promise<void> {
	try {
		const runner = session.extensionRunner;
		if (runner?.hasHandlers?.("session_shutdown")) await runner.emit?.({ type: "session_shutdown", reason: "quit" } as never);
	} catch { /* a failing extension must not stop the session from being disposed */ }
	session.dispose?.();
}

export async function childSessionResources(cwd: string, projectResources: boolean, systemPrompt: string): Promise<{ resourceLoader: ResourceLoader }> {
	if (!projectResources) return { resourceLoader: makeAuditorResourceLoader(systemPrompt) };
	const agentDir = getAgentDir();
	const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.create(cwd, agentDir), systemPrompt });
	await resourceLoader.reload();
	return { resourceLoader };
}
