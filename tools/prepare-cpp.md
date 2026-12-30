# Reproducing a C++ service and query ABI

The provider exports the reflected service and query schemas together with the exact headers that generated them. The consumer pins this folder by its Files CID in `dependencies.lock` under `inputs/<account>`. The SDK pins the compiler, linker and platform libraries independently. The final build compiles both C++ implementations from source. An offline build with the complete kit and provider export needs no maintainer tools.

## Prepare the export

Start with reviewed headers under `include/` in a new export directory. Give both roles a C++ type and header path relative to that directory’s `include/`. For example, a provider named `fresh` would start with this `cpp-targets.json`.

```json
{
  "targets": {
    "fresh": { "role": "service", "type": "Example::Store", "header": "example/Store.hpp" },
    "fresh+1": { "role": "query", "type": "Example::Read", "header": "example/Read.hpp" }
  }
}
```

Use a full installed SDK with the same compiler and platform headers the consumer uses. From the SDK source checkout, run the maintainer command with an unused output path outside the export.

```sh
node tools/prepare-cpp.mjs /path/to/sdk/ide /path/to/export /tmp/reflected.json
node --test tests/cpp-units.mjs
```

The command compiles a reflection helper and runs it in Wasm. Its only host import aborts execution. It checks both service identities, then records the SDK pins, helper digest, header hashes and schemas. Review the output. On the initial run replace the seed `cpp-targets.json` with that output, then compute the CID of the complete export folder and pin it. To verify a published export, compare a fresh result with its existing metadata.

```sh
cmp /tmp/reflected.json /path/to/export/cpp-targets.json
```

## Consumer checks

The browser and native build verify the provider CID, check the compiler and header hashes and include the reflected header before each translation unit. The source must dispatch the declared type. Optional local reference schemas and header mirrors must agree. These checks establish ABI consistency. They do not attest to implementation semantics.

The two modules carry their schemas and each emits a neighboring raw `.schema.json` under `server/`. A change to a reflected header, compiler pin, dispatch type or account requires fresh metadata and a reviewed provider CID.
