# Fresh-chain release check

This is a maintainer test for three **built, expanded release directories**. It runs the Linux or macOS host's own Psibase programs in a new temporary directory. The cache, SDK and app directories are only read. No existing chain, browser session, sign-in or system keychain is used.

```sh
PSINET=/path/to/psinet KIT=/path/to/installed-sdk \
  bash run.sh /path/to/devstore /path/to/tickets-rust /path/to/tickets-cpp \
  >acceptance.json
```

Set `PSIDK_BIN=/path/to/psidk` as an additional environment variable to exercise the native SDK's `deploy --apply` command. That route cleanly rebuilds every release and checks the app dependencies before sending the deployment. The binary runs with an empty tool search path and receives an explicit path to the pinned Psibase signer. Omit this variable to test directly via the pinned Psibase Files command. Both routes run all signed lifecycle checks.

Prepare the following on the test host.

* Use a psinet checkout with its psibase source and package cache built at revision `becb3265e6d1c9854b3ae8d80a005c6088356b3d`. The harness checks the checkout and runs psinet's own output verification before booting.
* Keep that build's Rust dependencies and matching compiler available for the P-256 admission helper. If the build directory moved, set `PSI_DEPS` to its `release/build` or `release/deps` directory.
* Point `KIT` at the SDK containing `ide/sdk/pql/pql-runtime.js` and `ide/sdk/pql/pql-prepare.js`.
* This test harness uses Bash, Git, curl, OpenSSL, rustc, Python 3.10 or newer and Node 22 or newer. Python and Node are used here to test signed scenarios and decode the apps' prepared PQL responses. They are independent of the native SDK build and verify commands.

The harness starts a disposable node with the pinned development flag `--insecure-test-mode` and only a local Unix socket listener. It generates fresh test keys, uses signed blocks and signed transactions, and creates the application and test accounts. The producer boots Minimal, AuthSig, Tokens, Nft and their dependencies. The tests deploy each release through Files and register the generated schema with packages.setSchema for the CLI's typed push calls. A schema registration is separate from the deployment itself.

* Dev Store checks the deployed page and client plugin, publishes a fixture, rejects a different publisher's withdrawal, then withdraws as the original publisher. The app's prepared query must return zero, one, one and zero entries respectively.
* Tickets runs first in Rust and then upgrades the same account to C++. Each run checks primary and secondary payments, NFT ownership, return transfer, holder binding, restricted query access and admission. The holder signs the actual ticket context. The usher signs a separate transaction carrying that proof. The test rejects stale, expired, altered and replayed presentations and checks that the consumed NFT cannot transfer. After the upgrade it verifies the C++ query service can still read the original Rust admission receipt.

This checks the on-chain services and HTTP/PQL interfaces. It does not drive the browser UI or a camera. The default run removes the temporary directory and keys. To diagnose a test failure locally, use `TEST_DIR=/short/new/path KEEP_LOGS=1`. Keep those diagnostic logs private. The JSON report is the shareable output.
