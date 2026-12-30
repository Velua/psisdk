// The Rust scheduler has already run Binaryen on these release products.
// Mark the exact byte array, never a project option, filename or opt level.
// Only the native bridge can import this adapter. Browser builds use the
// original optimizer and never see this marker.
const prepared = new WeakSet();
export function optimizedService(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8)
    throw Error("Missing optimized service from the native build scheduler.");
  prepared.add(bytes);
  return bytes;
}

export async function optimizeService(bytes, level) {
  if (prepared.delete(bytes)) return bytes;
  const optimizer = await import('./units/cargo-opt.mjs');
  return optimizer.optimizeService(bytes, level);
}
