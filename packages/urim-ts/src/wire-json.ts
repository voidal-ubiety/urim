/** Bound the bytes the ordered client buffers before parsing a provider reply. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const maxDepth = 64;
const jsonMedia = (value: string | null): boolean =>
  value !== null &&
  /^application\/(?:json|[!#$%&'*+.^_\x60|~0-9a-z-]+\+json)$/i.test(value.split(";", 1)[0]!.trim());

/** Check decoded member identity before JSON.parse can discard duplicate members. */
function uniqueMembers(text: string): void {
  let i = 0;
  const invalid = (): never => {
    throw new SyntaxError("invalid JSON");
  };
  const space = () => {
    while (i < text.length && /[ \r\n\t]/.test(text[i]!)) i++;
  };

  const string = (): string => {
    const start = i;
    if (text[i++] !== '"') return invalid();
    while (i < text.length) {
      const char = text[i++];
      if (char === '"') return JSON.parse(text.slice(start, i)) as string;
      if (char === "\\") i++;
    }
    return invalid();
  };

  const value = (depth: number): void => {
    space();
    if (text[i] === '"') {
      string();
      return;
    }

    const open = text[i];
    if (open !== "{" && open !== "[") {
      const start = i;
      while (i < text.length && !/[,}\] \r\n\t]/.test(text[i]!)) i++;
      if (i === start) invalid();
      return;
    }

    if (depth >= maxDepth) invalid();
    i++;
    space();
    const close = open === "{" ? "}" : "]";
    const keys = new Set<string>();
    if (text[i] === close) {
      i++;
      return;
    }

    for (;;) {
      if (open === "{") {
        space();
        const key = string();
        if (keys.has(key)) invalid();
        keys.add(key);
        space();
        if (text[i++] !== ":") invalid();
      }

      value(depth + 1);
      space();
      const next = text[i++];
      if (next === close) return;
      if (next !== ",") invalid();
    }
  };

  value(0);
  space();
  if (i !== text.length) invalid();
}

export function parseJsonBody(bytes: Uint8Array, media: string | null): unknown {
  if (bytes.byteLength > MAX_RESPONSE_BYTES || !jsonMedia(media)) return null;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    uniqueMembers(text);
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Accumulate at most the policy cap; upstream chunk allocations remain runtime-owned. */
export async function readJsonResponse(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const cancel = async () => {
    try {
      await reader.cancel();
    } catch {
      /* Still invalid if cleanup fails. */
    }
  };
  try {
    if (!jsonMedia(response.headers.get("content-type"))) {
      await cancel();
      return null;
    }
    let bytes: Uint8Array = new Uint8Array(0);
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > MAX_RESPONSE_BYTES - length) {
        await cancel();
        return null;
      }
      const required = length + value.byteLength;
      if (required > bytes.byteLength) {
        const grown = new Uint8Array(
          Math.min(MAX_RESPONSE_BYTES, Math.max(required, bytes.byteLength * 2, 8192)),
        );
        grown.set(bytes.subarray(0, length));
        bytes = grown;
      }
      bytes.set(value, length);
      length = required;
    }
    return parseJsonBody(bytes.subarray(0, length), response.headers.get("content-type"));
  } finally {
    reader.releaseLock();
  }
}
