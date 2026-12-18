export interface TestCompileCache {
	dir: string;
	cleanup(): void;
}
export declare function createTestCompileCache(prefix?: string): TestCompileCache;
