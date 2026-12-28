# Working on Fresh Gate

Read `pside.json`, the selected SDK lock and `release/psibase.json`. Use strict TypeScript for the UI. Design for Home's iframe and begin with the user's task. Home already shows the app, account and network. Preserve keyboard accessibility and test the primary interaction at phone and desktop widths.

This project publishes a website. Browser Wasm stays under `site/`. It does not install a chain service. Check that the staged `psibase.json` identifies the intended account, that the policy matches the website and that the release contains no service mappings.

Use PsiDE to build and verify, or run `psidk build . --out ../release-build` and `psidk verify ../release-build`. Keep the SDK lock with the project and review every file in the public source snapshot. Confirm the target and permissions before deployment.
