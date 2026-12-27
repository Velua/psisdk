The packaging tools and the PsiDE integration are distributed under the repository license.
The release is derived from [Psibase](https://github.com/gofractally/psibase/tree/aa4856120b383fa9ed389eef5193d2b5895290dd/packages/user/PsiDE/ide) and [psio](https://github.com/gofractally/psio/tree/c9504032f069cdb49c6d6b7f6cf6a7add4a0413d).
Third-party components retain their own terms. The common pack includes notices for the
compiler family, WASI runtimes, Boost, RapidJSON, OpenSSL and Rust dependencies under
`notices/`. `notices/crates.json` gives source archive URLs and checksums for Cargo
packages identified from the native and SDK binary paths. This inventory is supplemental,
not a replacement for the source lockfiles. The compiler repository also carries notices
for its own build dependencies. See the inline notices and licenses under `ide/sdk`,
`ide/sdk/deps` and `ide/sdk/typecheck` for the bundled JavaScript, TypeScript and Wasm tools.
