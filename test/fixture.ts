// Shared test helper for copying root plugin files into a temporary fixture directory.

import { copyFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_PLUGIN_FILES = /^(package\.json|plugin\.json|.+\.(ts|tsx|css))$/;
const TEST_FILES = /\.(test|spec|page)\.(ts|tsx)$/;

export async function copyPluginFixture(targetDir: string): Promise<void> {
	const source = fileURLToPath(new URL("../", import.meta.url));
	await mkdir(targetDir, { recursive: true });
	for (const entry of await readdir(source, { withFileTypes: true })) {
		if (entry.isFile() && ROOT_PLUGIN_FILES.test(entry.name) && !TEST_FILES.test(entry.name)) {
			await copyFile(join(source, entry.name), join(targetDir, entry.name));
		}
	}
}
