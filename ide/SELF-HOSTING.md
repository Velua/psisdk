# Rebuild a release from its source snapshot

An application uses one root `app.toml`. Open its source in PsiDE, or run the native CLI from the checkout.

```sh
psidk build . --profile release --clean --out ../app-release
psidk verify ../app-release --report json
```

Verify rebuilds the included source with the installed SDK. It compares every release file. Source code cannot select a host executable or provide its own compiler. Verify the repository and publisher independently.

This preview ships the standard web, Rust, C++, mixed Cargo and units profiles. It lacks the supplemental platform libraries needed for the Git, GitHub, PsiDE and App Store self-builds. The previous platform exporter wrote obsolete project descriptions and has been retired. Use the independently maintained project repositories when their matching SDK is available.

SDK maintainers can reproduce the editor inputs and packs with [the SDK rebuild procedure](../README.md). The SDK itself includes generated inputs that require a prepared installation.
