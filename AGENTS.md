# Working on Eufymea

Read README and docs/ARCHITECTURE.md. Work in a fresh checkout, never a
running user's installation. A camera is not a test fixture.

- Use `npm ci`, `npm run typecheck`, `npm test` and `npm run demo`.
  Tests use Node's test runner and temporary storage. Do not invoke individual
  runtime simulations as ordinary scripts or point automated tests at a real server.
- Keep any hardware check explicit, owner-authorized and read-only by default.
  Never issue a live deletion, format, settings change or pairing reset for QA.
  Never ask for credentials, keys, codes or raw user footage in issues or chat.
- Preserve loopback-only desktop access, separate phone authentication,
  exact camera identity, cancellation, pagination, starred protection and
  verified-cleanup checks. Never make deletion opt-out.
- For a new model, record firmware and storage topology. Check upstream
  documentation and precedents. Prove each capability separately using
  non-identifying fixtures; document what remains untested. Keep the 3.7.2
  pin unless a separate compatibility change is explicitly in scope.
- Don't commit node_modules. Persist necessary dependency edits through
  patch-package, then check a clean install in a second directory.
- Publish from reviewed tracked files only. Inspect the actual archive. Never
  ship runtime folders, .env, keys, logs, account state or an old private Git history.
