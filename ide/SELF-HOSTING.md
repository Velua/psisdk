# Rebuild a release from its source snapshot

An application uses one root `app.toml`. Open its source in PsiDE, or run the native CLI from the checkout.

```sh
psidk build . --profile release --clean --out ../app-release
psidk verify ../app-release --report json
```

Verify rebuilds the included source with the installed SDK. It compares every release file. Source code cannot select a host executable or provide its own compiler. Verify the repository and publisher independently.

Use the [dependency workflow](Dependencies.md) to fetch missing contracts, source libraries and fixtures before building. The compiler profile and provider packages are pinned separately. In particular, a self-hosted editor needs its own prepared hosted assets and test fixtures. A complete source snapshot is the input to offline verification.

SDK maintainers can reproduce the editor inputs and packs with [the SDK rebuild procedure](https://github.com/gofractally/psisdk/blob/main/tools/prepared-dependencies.md). Compiler bootstrap inputs still require a matching prepared installation.
