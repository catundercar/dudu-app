# Code Signing Policy

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

This policy covers the installers and binaries published from this repository, [catundercar/dudu-app](https://github.com/catundercar/dudu-app), on its [GitHub Releases](https://github.com/catundercar/dudu-app/releases) page.

## Signing status

| Platform | Signing |
| --- | --- |
| macOS (Apple Silicon) | Signed with an Apple Developer ID certificate and notarized by Apple |
| Windows x64 | Not signed yet. We plan to sign it through the SignPath Foundation open-source program |
| Android | The APK is signed with the project's release key |

Once Windows signing is in place, only files built from this repository's source by the public release workflow below get signed. Nothing built on a developer's machine, and no third-party binary we did not build, is signed with the SignPath Foundation certificate.

## Team roles

The repository maintainers hold all three roles:

- **Committers**: may push to the repository. Changes reach `main` through pull requests.
- **Reviewers**: review every pull request before it is merged.
- **Approvers**: approve each signing request. A release is signed only after a maintainer approves it.

## Build and release process

Releases are built only by the public GitHub Actions workflow [`.github/workflows/release.yml`](.github/workflows/release.yml). Anyone can read its runs and logs.

1. A maintainer pushes a `v<version>` tag. The workflow first checks that the tag matches the version in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`.
2. It runs the frontend checks and the personal-data check, then builds the macOS, Windows and Android files on GitHub-hosted runners.
3. Every app includes `THIRD-PARTY-NOTICES.txt`, with the licence texts of the packages it bundles. A copy is also attached to the release.
4. The workflow writes `SHA256SUMS.txt` for every release file and creates a **draft** GitHub Release with the files and the checksums.
5. A maintainer reviews the draft and publishes it by hand.

To check a download, compare its SHA-256 hash with the line for it in `SHA256SUMS.txt`.

## Privacy

dudu does not collect your data: the apps have no accounts, analytics or tracking. They transfer data only to services you set up yourself, such as your coding agents or a push service. See the [privacy policy](https://getdudu.app/privacy).

## License

dudu-app is released under the [MIT License](LICENSE).
