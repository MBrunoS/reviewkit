## 4b. Mobile platform coverage

Only when `intent.md` has a `> **Mobile:**` line (projects that set `mobileRoot`). Then compare the platforms the plan requires against the ticked boxes and the PR's Mobile section. These can't be verified from code, so it's the author's claim against the requirement.

A required platform nobody ran is a **High** finding, whatever the tests say.

If the line says platform testing is **unknown**, the PR has no Mobile section: it predates the template, or the repository's template has none. Look in the description for screenshots, videos, or a device or simulator named in its testing notes.
- Evidence covers the required platform(s): treat it as tested.
- No evidence: a **Medium** finding, "No device evidence on <platform>". Don't call it "not run". Phrase it so it can be routed: "Not run on Android: needs a reviewer with an Android emulator or device". Only Macs run the iOS simulator, while the Android emulator runs on any OS. So a Mac reviewer can usually cover both; a reviewer without a Mac can't cover iOS.
