# Mossband website

Run from the repository root with Node 24, Python 3 and the repository's installed dependencies.

```sh
node site/build.mjs
node site/check.mjs
node site/preview.mjs
```

Preview the same output at http://127.0.0.1:4173/ and http://127.0.0.1:4173/MossBand/. The site build compiles a separate, browser-only copy of the app. Its sample bridge only answers from memory. Site and app builds use separate output directories.

Use `--offline` for a deterministic check with no release or star metadata. The Pages build reads GitHub metadata and checks download URLs. The daily run refreshes metadata from main, and the workflow can also be dispatched manually from main. Set the custom domain in Pages settings and its canonical URL in `config.mjs`.

`platforms.json` defines the platform rows and the file patterns expected on the latest stable GitHub release. The build only enables a file when GitHub marks it uploaded and supplies its size and SHA-256, and the public download URL resolves. To enable Homebrew, add a `cask` object to the Homebrew row with `owner`, `tap`, `branch` and `name`. The build checks `Casks/<name>.rb` in the public `<owner>/homebrew-<tap>` repository before showing the command.

The PR screen job uses the repository's Playwright Chromium tooling. Run `node site/screens.mjs` with the same `MOSSBAND_PLAYWRIGHT` and `MOSSBAND_E2E_SOFTWARE_GPU` variables as the app screen tests. Set `MOSSBAND_SITE_SHOTS` to collect full-page images and timings.
