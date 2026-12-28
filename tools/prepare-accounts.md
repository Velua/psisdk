# Reproducing the Accounts C++ target

The units profile builds the two C++ implementations from project source with the SDK’s Clang and wasm-ld. The Rust client plugin and terminal view use the same units graph as other apps. Install the complete kit with `psidk install --sdk all --dest sdk` before building offline.

The official Accounts ABI is defined in the system headers in `service.pack`. To reproduce the target as an SDK maintainer, use an installed full SDK built from the compiler and library pins in [prepare-cpp-service.py](../ide/prepare-cpp-service.py). From the PsiSDK checkout run

```sh
node tools/prepare-accounts.mjs /path/to/sdk/ide /tmp/accounts-targets.json
cmp /tmp/accounts-targets.json units/sdk/cargo/cpp-targets.json
node --test tests/cpp-units.mjs
```

The preparation command compiles a temporary reflection helper from the SDK’s headers. The helper receives no project source. The only host import aborts the operation. The generated JSON records the compiler, linker, pack and header digests, helper digest, role names and reflected schemas. Only that data enters the kit. No prebuilt Accounts module ships with this target.

The SDK forces the reflected header into each translation unit. Native header mirrors and reference schemas are optional and checked for drift when present. The primary dispatcher must name `SystemService::Accounts`. The query dispatcher must name `SystemService::RAccounts`. The service pair is scoped to `accounts` and `accounts+1`. A new ABI, service identity or target needs a reviewed preparation step and a new units lock. This check cannot attest to the semantics of application logic.

Both browsers and the native driver embed the SDK-reflected ABI after linking and emit the raw `.schema.json` files beside `server/accounts.wasm` and `server/accounts-query.wasm`. The Psibase service modules use wide arithmetic. In browsers without native support the pinned Binaryen engine checks module validity.
