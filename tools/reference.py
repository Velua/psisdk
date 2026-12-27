"""Re-pin a relocated Tickets test fixture, independently checked with native Binaryen."""
from hashlib import sha256

# Digest of the relocated input and the output of native Binaryen 133 using
# BINARYEN_CORES=1 and the options in ide/cargo-opt.mjs.
INPUT = "e0f618cae055bab17fda65a836462fb44239824c28e85681ab14cce8a9bb80a2"
ORIGINAL = "50935106b6b37cb987cad8e66a8be01d6e3b35790bb5e2ec6f6a7c3ce554ada7"
OPTIMIZED = "fdde2028ec70ea9535bd18952ada2d7291688772b5554d313dab5cffda550bef"


def reference(editor):
    inputs = editor / "test/native-ticket-reference/release/cli/cli.wasm"
    if sha256(inputs.read_bytes()).hexdigest() != INPUT:
        raise ValueError("Unexpected Tickets reference input. Recheck with native wasm-opt.")
    path = editor / "test/cargo-opt.test.mjs"
    text = path.read_text()
    if text.count(ORIGINAL) != 1:
        raise ValueError("Expected the original native optimizer vector")
    return path, text.replace(ORIGINAL, OPTIMIZED).encode()
