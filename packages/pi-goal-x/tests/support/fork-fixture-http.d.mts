import type { Server } from "node:http";

export declare const FIXTURE_KEEP_ALIVE_TIMEOUT_MS: number;
export declare const FIXTURE_HEADERS_TIMEOUT_MS: number;
export declare function readUtf8Body(stream: AsyncIterable<Buffer | Uint8Array | string>): Promise<string>;
export declare function configureFixtureHttpServer(server: Server): void;
export declare function observeFixtureConnections(server: Server): () => number;
export declare function sendSplitPost(url: string, body: Buffer, splitAt: number): Promise<string>;
