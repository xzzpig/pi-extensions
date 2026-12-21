/**
 * Shared streaming JSONL line splitting.
 *
 * Decoding policy stays with the caller. The splitter searches only each newly
 * decoded chunk, retains unfinished-line fragments instead of repeatedly
 * extending one string, and joins fragments once when a line completes. It
 * preserves CR, empty lines, the decoder flush tail, and whether the final line
 * was terminated by a newline.
 */
export interface JsonlDecoder {
  write(chunk: Uint8Array): string;
  end(): string;
}

export function createTextDecoder(
  options: TextDecoderOptions = {},
): JsonlDecoder {
  const decoder = new TextDecoder("utf-8", options);
  return {
    write(chunk) {
      return decoder.decode(chunk, { stream: true });
    },
    end() {
      return decoder.decode();
    },
  };
}

export interface JsonlLineSplitterOptions {
  decoder: JsonlDecoder;
  /** Returning true stops splitting without processing later lines. */
  onLine(line: string, tail: boolean): boolean | void;
  /** Called once per decoded chunk with new decoded/checked character counts. */
  onChunk?(decodedChars: number, checkedChars: number): void;
}

export class JsonlLineSplitter {
  private readonly decoder: JsonlDecoder;
  private readonly onLine: JsonlLineSplitterOptions["onLine"];
  private readonly onChunk: JsonlLineSplitterOptions["onChunk"];
  private readonly fragments: string[] = [];
  private stoppedValue = false;
  private finished = false;

  constructor(options: JsonlLineSplitterOptions) {
    this.decoder = options.decoder;
    this.onLine = options.onLine;
    this.onChunk = options.onChunk;
  }

  get stopped(): boolean {
    return this.stoppedValue;
  }

  /** Decode and split one chunk. */
  push(chunk: Uint8Array): void {
    if (this.stoppedValue || this.finished) return;
    const decoded = this.decoder.write(chunk);
    this.process(decoded, false);
  }

  /** Flush the decoder, then emit the final unterminated line if present. */
  finish(): void {
    if (this.stoppedValue || this.finished) return;
    this.finished = true;
    const decoded = this.decoder.end();
    this.process(decoded, true);
  }

  private assemble(segment: string): string {
    if (this.fragments.length === 0) return segment;
    if (segment) this.fragments.push(segment);
    const line = this.fragments.join("");
    this.fragments.length = 0;
    return line;
  }

  private process(decoded: string, final: boolean): void {
    let checked = 0;
    try {
      let position = 0;
      let newline = decoded.indexOf("\n", position);
      while (newline !== -1) {
        const segment = decoded.slice(position, newline);
        checked = newline + 1;
        const line = this.assemble(segment);
        if (this.onLine(line, false) === true) {
          this.stoppedValue = true;
          this.fragments.length = 0;
          return;
        }
        position = newline + 1;
        newline = decoded.indexOf("\n", position);
      }
      checked = decoded.length;
      if (!final) {
        if (position < decoded.length)
          this.fragments.push(decoded.slice(position));
      } else {
        const remainder = decoded.slice(position);
        if (this.fragments.length > 0 || remainder.length > 0)
          this.onLine(this.assemble(remainder), true);
        else this.fragments.length = 0;
      }
    } finally {
      if (!final || decoded.length > 0)
        this.onChunk?.(decoded.length, checked);
    }
  }
}
