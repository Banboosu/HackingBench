declare module "bun:ffi" {
  export const FFIType: {
    readonly ptr: number;
    readonly u64: number;
    readonly u32: number;
    readonly i32: number;
    readonly bool: number;
  };
  export function dlopen<T extends Record<string, unknown>>(
    path: string,
    symbols: T,
  ): { symbols: Record<string, (...args: never[]) => unknown>; close(): void };
}
