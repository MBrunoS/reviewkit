## 5. Device checks

- Name the platform for each check. Remember who can run what: only a Mac runs the iOS simulator; the Android emulator runs anywhere.
- Shared JS: give the reviewer the command that starts the bundler from `$app`, on its own port, pointed at this server's LAN address. It must never read the reviewer's own mobile `.env`. The bundler is the reviewer's process: the checklist tells them to stop it (Ctrl-C) when they're done, because ending the review deletes the worktree it runs from.
- Native changes (native modules, app config, new native dependencies) need a development build made from `$app` first: say so, with the command from the notes.
- The phone must be on the same network as this machine, and the server must listen on an address it can reach. Say so in the checklist.
- Seed device checks with the same logins and data.
