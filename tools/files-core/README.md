# Files content handles

PsiSDK ships the verified, import-free [Files guest](../../ide/files-handle.wasm). The wrapper compiles the network's `packages/user/Ipfs/core` crate and exposes its file streaming functions. The browser and native host pass bytes into the same guest. This binding covers files, including multi-chunk packs and the serialized input inventories. It does not assign a folder CID to an SDK installation.

To reproduce it, prepare the [pinned Psibase tree](https://github.com/gofractally/psibase/tree/becb3265e6d1c9854b3ae8d80a005c6088356b3d) with workspace files, psio and cached dependencies. From the SDK root, using Rust 1.100.0 with the wasm32-unknown-unknown target, run

```sh
python3 tools/files-core/build_files_core.py /path/to/psibase tools/files-core new.wasm
cmp ide/files-handle.wasm new.wasm
```

These commands are for SDK maintainers only. A developer using psidk gets the precompiled guest.
