# Simulator maintenance

The SDK carries the interface to an independently pinned simulator, which runs a project's chain scenarios (`tests/*.chain.json`). A project's Rust tests do not use it: they run on [the tester of the target network](../psinodew/tester/README.md#a-projects-rust-tests). The interpreter, storage, host ABI, proof dispatch and their tests live in the [PsiDE project](https://github.com/gofractally/pside/tree/main/test-chain). A network chooses the actual revision and the service kit.

For Psinet, use its `tools/simulator/refresh.py` recipe with the checked-out `psibase.lock`, authenticated package cache and Rust Tickets deployment. The helper records a native replay, verifies it against a fresh boot, and builds the two Wasm runners from the pinned PsiDE source. Run the contract host export against that same checkout. Use the resulting Files CIDs in the projects that require them.

The SDK installation and JavaScript adapter have no dependency on a particular network's test package or a checked-out application. The network and application sources are required only for the maintainer's Rust source export. Normal builds and tests resolve the project's verified inputs from the dependency store.
