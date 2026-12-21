# Tokmeter Sky

A local, sandboxed macOS 14+ preview for the menu, Hub and Agents views.
It uses Tokmeter's icon and provider logos. Terminal is the default theme.
Use `--show-sky` to follow the sun with Surya and Soma. Vienna is the
default location. **Use My Location** requests a single reading and uses
the Mac's time zone. The rounded position lasts for the session.

## Build and run

Use the macOS Swift toolchain (Swift 5.9 or later), Git and Python 3.10+.
From the repository root, run

```sh
cd packages/macos-bar/Sky
python3 -B build.py
open ".build/Tokmeter Sky.app" --args --show-sky --agents
```

Quit any other Sky instance before opening the local build. The build signs
the preview ad hoc for local use and leaves it under `.build/`. It does
not install an app or start the daemon. The preview has no network
entitlement, updater or live ledger reader.

`build.py --prepare` assembles an isolated Swift package. It copies the
native views named in `Shared.txt`, applies `Shared.patch` to those copies
and adds the preview sources. If a shared view changes, check the patch
against that view. `sample.py` generates a repeatable fictional day from
the repository's demo data. Only that sample goes in the app.

## Optional private snapshot

Use a trusted private copy of a single day's journal. Keep the copy and
export outside the repository. The output must be a new file in an
existing private directory.

```sh
python3 -B snapshot.py /private/path/day.json /private/path/usage.json
python3 -B Tests/verify_capture.py /private/path/day.json /private/path/usage.json
```

The exporter writes an owner-readable file and refuses to overwrite an
existing snapshot. Add `--metadata` only if you want to read local Claude
and Codex files for session labels and parent links. Without supporting
metadata, some roles or groups may be unknown. Participant rows count
each response once. A team or swarm total groups those same rows.

Sky reads the optional file at launch from
`~/Library/Containers/dev.sriinnu.tokmeter.sky-preview/Data/Library/Application Support/Tokmeter Sky/usage.json`.
Keep that file private. Use **My snapshot** or launch with `--snapshot`
to select it. **Sample data** remains available. The capture is static.

## Checks

From this directory after building, run

```sh
python3 -B -m unittest discover -s Tests -p 'test_*.py'
swiftc Sources/Ephemeris.swift Sources/SolarDay.swift Tests/CheckSky.swift -o .build/check-sky
.build/check-sky
codesign --verify --strict ".build/Tokmeter Sky.app"
```

For a separate visual check, quit Sky and run `python3 -B Tests/audit.py --idle`.
This opens windows and measures idle CPU time. CPU samples alone cannot
establish battery life. Keep any captures containing personal data private.
