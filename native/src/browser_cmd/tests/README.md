The SDK kit predates PsiDE’s browser Tests tab. These four editor modules
come from gofractally/psibase at 9c2c557d9ce39ffffba74f3876f990d53ea888f1,
packages/user/PsiDE/ide. The local test-runner.mjs names a separate compiler
worker so the pinned editor and its worker.mjs stay byte-for-byte intact.
They run inside Chrome, only for the psidk test command, and do not ship
with web exports. When the matching SDK pins include the Tests tab, use
those copies and remove this adapter.
