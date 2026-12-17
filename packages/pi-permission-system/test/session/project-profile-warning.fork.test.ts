import { expect, it, vi } from "vitest";
import { ConfigFileReader } from "#src/config/config-file-reader";
import { getProjectConfigPath, getProjectLocalConfigPath } from "#src/config/config-paths";
import { loadAndMergeConfigs } from "#src/config/config-loader";


it("does not read either project registry to count untrusted profiles", () => {
  const files = new ConfigFileReader();
  const cwd = process.cwd();
  const read = vi.spyOn(files, "read");
  try {
    loadAndMergeConfigs(files, cwd, cwd, { includeProjectScope: false });
    expect(read).toHaveBeenCalled();
    expect(read).not.toHaveBeenCalledWith(getProjectConfigPath(cwd));
    expect(read).not.toHaveBeenCalledWith(getProjectLocalConfigPath(cwd));
  } finally { read.mockRestore(); }
});
