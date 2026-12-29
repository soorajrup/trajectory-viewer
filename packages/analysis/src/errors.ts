/** Thrown when input is not a readable ATIF trajectory. `line` is 1-based when it is known. */
export class ReadError extends Error {
  line?: number;

  constructor(message: string, line?: number) {
    super(line === undefined ? message : `${message} (line ${line})`);
    this.name = 'ReadError';
    if (line !== undefined) this.line = line;
  }
}
