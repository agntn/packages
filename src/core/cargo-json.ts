import { PackageError } from "./manager.ts";

export function unreadable(source: string): PackageError {
  return new PackageError(`cargo: unrecognized ${source}`);
}

/**
 * The parser's own message quotes the input, which can hold source URLs, so it is dropped.
 * @param text - Native output.
 * @param source - What produced it, for the error.
 * @returns {unknown} The parsed value.
 */
export function parseJson(text: string, source: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw unreadable(source);
  }
}

export function record(value: unknown, source: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw unreadable(source);
  return value as Readonly<Record<string, unknown>>;
}

export function array(value: unknown, source: string): readonly unknown[] {
  if (!Array.isArray(value)) throw unreadable(source);
  return value;
}

export function string(value: unknown, source: string): string {
  if (typeof value !== "string") throw unreadable(source);
  return value;
}
