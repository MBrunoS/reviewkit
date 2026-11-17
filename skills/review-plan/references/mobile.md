### Mobile platforms

Only when `intent.md` contains a `> **Mobile:**` line, which `"<cli>" run start` writes when the project sets `mobileRoot` and the diff changes mobile source. It gives:
- which platform(s) the paths require, and
- which platforms the author ticked.

The path rule can't see intent. If the PR or issue names a platform-specific bug, that platform is required even when the diff is shared JS. Example: "stuck unsynced on Android" means the fix must be shown on Android.

Give every device case a platform:
- `device:either` for shared JS
- `device:ios` / `device:android` for native modules or platform-named bugs
- `device:both` for diffs touching `Platform.OS` branches

Name the device flow that covers the case when the project has one (the project notes say where they live).
