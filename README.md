# Radial Switcher

A GNOME Shell extension that replaces Alt+Tab with a wheel-shaped app switcher.

- Running apps in most-recently-used order. A quick Alt+Tab lands on the previous app, just like the stock switcher.
- Each app gets its own wedge with its icon, name and a shortcut number (1–9).
- The selected wedge pops out in your GNOME **accent colour**, and the wheel follows your **light/dark** setting.
- A light blur softens the desktop behind the wheel.

## Requirements

- **GNOME Shell 48, 49 or 50** (Wayland or X11). Check your version with:

  ```sh
  gnome-shell --version
  ```

- `git`, if you install from source (option A below).

## Install

### Option A: from source (easy to update)

```sh
git clone https://github.com/ZyrusAlvez/radial-switcher.git ~/radial-switcher
mkdir -p ~/.local/share/gnome-shell/extensions
ln -s ~/radial-switcher ~/.local/share/gnome-shell/extensions/radial-switcher@zyrusalvez.github.io
```

The link name has to be exactly `radial-switcher@zyrusalvez.github.io`, or GNOME won't find the extension.

To update later, run `git -C ~/radial-switcher pull`, then log out and back in.

### Option B: from a zip file

Build the zip once (from a clone of this repo):

```sh
gnome-extensions pack --force
```

This creates `radial-switcher@zyrusalvez.github.io.shell-extension.zip`. Copy it to any machine and install it with:

```sh
gnome-extensions install --force radial-switcher@zyrusalvez.github.io.shell-extension.zip
```

### Then, for either option

1. **Log out and log back in.** GNOME only discovers new extensions at login, and on Wayland the shell can't be restarted in place.
2. Enable the extension:

   ```sh
   gnome-extensions enable radial-switcher@zyrusalvez.github.io
   ```

   You can also flip it on in the **Extensions** app (or **Extension Manager**).
3. Press **Alt+Tab**.

Check that it's running:

```sh
gnome-extensions info radial-switcher@zyrusalvez.github.io
```

You should see `Enabled: Yes` and `State: ACTIVE`.

## Controls

While holding **Alt**:

| Key / action | Does |
|---|---|
| `Tab` / `Shift+Tab` | next / previous app |
| arrow keys, `` ` ``, mouse wheel | next / previous app |
| `1`–`9` | jump to the wedge with that number and switch |
| `Q` | quit the selected app |
| move the mouse over a wedge | select it |
| click a wedge | switch to it |
| release `Alt`, `Enter`, `Space` | switch to the selected app |
| `Esc`, click outside the wheel | cancel |

The extension takes over both of GNOME's switcher shortcuts ("Switch applications" and "Switch windows"), so it works whichever one your Alt+Tab is bound to. On Ubuntu that's "Switch windows".

## Troubleshooting

**Alt+Tab still shows the normal switcher.**

1. Run `gnome-extensions info radial-switcher@zyrusalvez.github.io`.
   - If you get "doesn't exist", GNOME hasn't found it. Check the folder name from the install step, then log out and back in.
   - If it says `Enabled: No`, run the `gnome-extensions enable ...` command above.
2. Check whether all extensions are switched off:

   ```sh
   gsettings get org.gnome.shell disable-user-extensions
   ```

   If this prints `true`, turn extensions back on:

   ```sh
   gsettings set org.gnome.shell disable-user-extensions false
   ```

   GNOME flips this switch by itself whenever the shell crashes or gets force-killed. A logout that hangs, for example because an app like AnyDesk won't quit, counts too. If it keeps happening, quit such apps before logging out.

**Something looks broken.** Errors from the extension show up in the shell's log:

```sh
journalctl -f -o cat /usr/bin/gnome-shell
```

## Customising

Sizes and the blur are constants near the top of `extension.js`:

| Constant | Default | What it changes |
|---|---|---|
| `OUTER_R` / `INNER_R` | 210 / 92 | outer and inner radius of the wedges |
| `HUB_R` | 80 | size of the centre disc |
| `GAP` | 5 | gap between wedges |
| `POP` | 10 | how far the selected wedge moves out |
| `ICON_SIZE` | 32 | largest icon size (icons shrink when many apps are open) |
| `BLUR_RADIUS` | 12 | background blur; `0` turns it off |
| `BLUR_BRIGHTNESS` | 0.88 | background darkening; `1` means none |

Colours come from **Settings → Appearance** (accent colour and light/dark style). Text styles live in `stylesheet.css`. Log out and back in after any change.

## Uninstall

Disable it first. This brings back the stock Alt+Tab immediately:

```sh
gnome-extensions disable radial-switcher@zyrusalvez.github.io
```

Then remove it:

- **Option A (from source):** delete the link, then the clone if you no longer want it:

  ```sh
  rm ~/.local/share/gnome-shell/extensions/radial-switcher@zyrusalvez.github.io
  rm -rf ~/radial-switcher
  ```

- **Option B (zip):**

  ```sh
  gnome-extensions uninstall radial-switcher@zyrusalvez.github.io
  ```

## Development

Try changes in a nested shell, without logging out:

```sh
dbus-run-session gnome-shell --devkit --wayland
```

## License

MIT, see [LICENSE](LICENSE).
