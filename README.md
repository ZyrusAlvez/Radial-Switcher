# Radial Switcher

A GNOME Shell extension that replaces Alt+Tab with a ring-shaped app switcher.

![screenshot](docs/screenshot.png)

- **APPS**: running apps in most-recently-used order (Alt+Tab lands on the previous app, like the stock switcher)
- **PINNED**: your dash/dock favorites; apps that aren't running are dimmed and launch when picked
- Blurred backdrop, highlight wedge in your GNOME accent color, app name and window title in the centre

Works on GNOME Shell 48–50 (Wayland and X11).

## Controls

While holding **Alt**:

| Key / action | Does |
|---|---|
| `Tab` / `Shift+Tab` | next / previous app |
| `←` `→`, mouse wheel | next / previous app |
| `` ` `` , `↑` `↓`, click `‹ APPS │ PINNED ›` | switch between APPS and PINNED |
| `1`–`9` | jump to that slot and switch |
| `Q` | quit the selected app |
| move mouse over a wedge | select it |
| click a wedge | switch to it |
| release `Alt`, `Enter`, `Space` | switch to the selected app |
| `Esc`, click outside the ring | cancel |

## Install

```sh
git clone https://github.com/ZyrusAlvez/radial-switcher.git
ln -s "$PWD/radial-switcher" ~/.local/share/gnome-shell/extensions/radial-switcher@zyrusalvez.github.io
```

Log out and back in (Wayland can't reload the shell in place), then:

```sh
gnome-extensions enable radial-switcher@zyrusalvez.github.io
```

Turning it off with `gnome-extensions disable ...` brings back the stock Alt+Tab.

## Development

Try changes in a nested shell without logging out:

```sh
dbus-run-session gnome-shell --devkit --wayland
```

Logs: `journalctl -f -o cat /usr/bin/gnome-shell`
