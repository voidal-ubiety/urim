// Only transports created here can replay retired selectors. No credentials, URL or network fallback.
const recordings = new WeakSet<typeof fetch>();

export function recordedTransport(response: Response | undefined, onRead: () => void): typeof fetch {
  const read: typeof fetch = async () => {
    if (!response) throw new Error("missing recording reached transport");
    onRead();
    return response.clone();
  };
  recordings.add(read);
  return read;
}

export function isRecordedTransport(transport: typeof fetch): boolean {
  return recordings.has(transport);
}
