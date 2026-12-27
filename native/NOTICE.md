# Native PsiSDK CLI notices

The `psidk` launcher is distributed under the PsiSDK repository's MIT license.
Include `LICENSE`, this notice and `THIRD-PARTY.txt` with each native binary.
The executable embeds Wasmtime, Deno Core and a prebuilt V8 library through
[rusty_v8 158.1.0](https://github.com/denoland/rusty_v8/releases/tag/v158.1.0).
Third-party terms and attribution are collected in `THIRD-PARTY.txt`.

The unmodified source archives for the MPL 2.0 components
[cooked-waker 5.0.0](https://static.crates.io/crates/cooked-waker/cooked-waker-5.0.0.crate)
and [option-ext 0.2.0](https://static.crates.io/crates/option-ext/option-ext-0.2.0.crate)
are available under the Mozilla Public License 2.0. See `THIRD-PARTY.txt`
for their SHA-256 digests and license texts.

Downloaded SDK and compiler packs carry separate notices. Keep those files
with the respective packs. See [PsiSDK distribution notices](https://github.com/gofractally/psisdk/blob/main/NOTICE.md).

## Regenerating the notices

From the PsiSDK repository root, use Python 3.11+ and the same Rust toolchain
used for the binary, including its standard library documentation.

```sh
python3 tools/native-notices.py dist/THIRD-PARTY.txt
```

By default the inventory covers both `aarch64-apple-darwin` and
`x86_64-unknown-linux-gnu`. Add `--target x86_64-unknown-linux-gnu` to
produce a Linux-only inventory. Cargo resolves the locked normal and build
dependencies for each target. The generator checks crate archives against
`native/Cargo.lock` and downloads license texts omitted from some crates,
including V8's upstream notices, using pinned revisions and SHA-256 digests.
Add `--offline` to regenerate from the populated Cargo and license caches.
Use `--cache DIR` to change the default license cache beside the output file.

The inventory includes build-time components. It does not determine which
object files the linker retained. Review the upstream pins and any additional
bundled libraries when changing dependencies, V8 archives or build options.
