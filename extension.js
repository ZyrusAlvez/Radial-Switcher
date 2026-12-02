// Radial Switcher — a ring-shaped Alt+Tab replacement for GNOME Shell.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const BINDINGS = [
    'switch-applications', 'switch-applications-backward',
    'switch-windows', 'switch-windows-backward',
];

// Geometry, in logical pixels (multiplied by the UI scale factor at runtime).
const OUTER_R = 200;
const INNER_R = 100;
const BULGE = 18; // how far the selected wedge sticks out past the ring
const ICON_SIZE = 40;
const SLOT_W = 72;

const POPUP_DELAY = 120; // ms; quick Alt+Tab taps never show the ring
const FADE_TIME = 120;
const MOUSE_SLOP = 6; // px the pointer must move before hover selection kicks in

const MODE_APPS = 'apps';
const MODE_PINNED = 'pinned';

const ACCENTS = {
    blue: '#3584e4', teal: '#2190a4', green: '#3a944a', yellow: '#c88800',
    orange: '#ed5b00', red: '#e62d42', pink: '#d56199', purple: '#9141ac',
    slate: '#6f8396',
};

let lastMode = MODE_APPS;

function primaryModifier(mask) {
    if (mask === 0)
        return 0;
    let primary = 1;
    while (mask > 1) {
        mask >>= 1;
        primary <<= 1;
    }
    return primary;
}

function mod(a, b) {
    return ((a % b) + b) % b;
}

function accentRGB() {
    let hex = ACCENTS.blue;
    try {
        const settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        if (settings.settings_schema.has_key('accent-color'))
            hex = ACCENTS[settings.get_string('accent-color')] ?? hex;
    } catch {}
    const n = parseInt(hex.slice(1), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

function runningItems() {
    const tracker = Shell.WindowTracker.get_default();
    const byApp = new Map();
    const items = [];

    // Most-recently-used order, across all workspaces.
    for (const win of global.display.get_tab_list(Meta.TabList.NORMAL, null)) {
        const app = tracker.get_window_app(win);
        if (!app)
            continue;
        let item = byApp.get(app);
        if (!item) {
            item = {app, windows: []};
            byApp.set(app, item);
            items.push(item);
        }
        item.windows.push(win);
    }

    for (const app of Shell.AppSystem.get_default().get_running()) {
        if (!byApp.has(app))
            items.push({app, windows: app.get_windows()});
    }
    return items;
}

function pinnedItems() {
    const appSystem = Shell.AppSystem.get_default();
    return global.settings.get_strv('favorite-apps')
        .map(id => appSystem.lookup_app(id))
        .filter(app => app)
        .map(app => ({app, windows: app.get_windows()}));
}

const RadialPopup = GObject.registerClass(
class RadialPopup extends St.Widget {
    _init() {
        super._init({reactive: true, visible: false, opacity: 0});

        this.add_constraint(new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.ALL,
        }));
        Main.uiGroup.add_child(this);

        this._scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this._accent = accentRGB();
        this._mode = lastMode;
        this._items = [];
        this._selected = 0;
        this._slots = [];
        this._grab = null;
        this._modifierMask = 0;
        this._delayId = 0;
        this._refreshId = 0;
        this._mouseActive = false;
        [this._pointerX, this._pointerY] = global.get_pointer();

        this._buildUI();

        Main.layoutManager.connectObject('system-modal-opened', () => this.destroy(), this);
        Shell.AppSystem.get_default().connectObject('app-state-changed', () => this._queueRefresh(), this);
        this.connect('destroy', this._onDestroy.bind(this));
    }

    _buildUI() {
        const s = this._scale;
        const monitor = Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;

        // Full-screen dim + blur of everything behind the ring.
        this._backdrop = new St.Widget({
            style_class: 'radial-switcher-backdrop',
            x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height,
        });
        this._backdrop.add_effect(new Shell.BlurEffect({
            mode: Shell.BlurMode.BACKGROUND,
            radius: 40 * s,
            brightness: 0.75,
        }));
        this.add_child(this._backdrop);

        this._size = 2 * (OUTER_R + BULGE) * s;
        this._cx = monitor.x + monitor.width / 2;
        this._cy = monitor.y + monitor.height / 2;

        this._ring = new St.Widget({
            x: Math.round(this._cx - this._size / 2),
            y: Math.round(this._cy - this._size / 2),
            width: this._size,
            height: this._size,
        });
        this.add_child(this._ring);

        this._ringArea = new St.DrawingArea({width: this._size, height: this._size});
        this._ringArea.connect('repaint', this._repaint.bind(this));
        this._ring.add_child(this._ringArea);

        this._slotLayer = new St.Widget({width: this._size, height: this._size});
        this._ring.add_child(this._slotLayer);

        // Centre: app name, window title, APPS | PINNED toggle.
        const innerW = INNER_R * 1.6 * s;
        const center = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        this._nameLabel = new St.Label({style_class: 'radial-switcher-name', x_align: Clutter.ActorAlign.CENTER});
        this._titleLabel = new St.Label({style_class: 'radial-switcher-title', x_align: Clutter.ActorAlign.CENTER});
        for (const label of [this._nameLabel, this._titleLabel]) {
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            label.style = `max-width: ${Math.round(innerW / s)}px;`;
        }

        const toggle = new St.BoxLayout({style_class: 'radial-switcher-toggle', x_align: Clutter.ActorAlign.CENTER});
        this._prevArrow = new St.Label({text: '‹', style_class: 'radial-switcher-arrow', reactive: true, track_hover: true});
        this._appsTab = new St.Label({text: 'APPS', style_class: 'radial-switcher-tab', reactive: true, track_hover: true});
        const sep = new St.Label({text: '|', style_class: 'radial-switcher-sep'});
        this._pinnedTab = new St.Label({text: 'PINNED', style_class: 'radial-switcher-tab', reactive: true, track_hover: true});
        this._nextArrow = new St.Label({text: '›', style_class: 'radial-switcher-arrow', reactive: true, track_hover: true});
        for (const a of [this._prevArrow, this._appsTab, sep, this._pinnedTab, this._nextArrow])
            toggle.add_child(a);

        center.add_child(this._nameLabel);
        center.add_child(this._titleLabel);
        center.add_child(toggle);

        const centerBin = new St.Bin({
            child: center,
            width: this._size,
            height: this._size,
        });
        this._ring.add_child(centerBin);
    }

    // ---- items & selection -------------------------------------------------

    _loadItems() {
        this._items = this._mode === MODE_APPS ? runningItems() : pinnedItems();
    }

    _rebuildSlots() {
        this._slotLayer.destroy_all_children();
        this._slots = [];

        const s = this._scale;
        const n = this._items.length;
        const r = ((OUTER_R + INNER_R) / 2 + 6) * s;
        const half = this._size / 2;
        const slotW = SLOT_W * s;

        this._items.forEach((item, i) => {
            const slot = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'radial-switcher-slot',
                width: slotW,
            });
            const icon = new St.Icon({
                gicon: item.app.get_icon(),
                icon_size: ICON_SIZE,
                x_align: Clutter.ActorAlign.CENTER,
            });
            const label = new St.Label({style_class: 'radial-switcher-index', x_align: Clutter.ActorAlign.CENTER});
            label.clutter_text.set_markup(`${i + 1}<span alpha="45%">/${n}</span>`);
            slot.add_child(icon);
            slot.add_child(label);

            if (item.windows.length === 0)
                slot.opacity = 110; // pinned but not running

            this._slotLayer.add_child(slot);
            const [, natH] = slot.get_preferred_height(slotW);
            const a = this._angleFor(i);
            slot.set_position(
                Math.round(half + r * Math.cos(a) - slotW / 2),
                Math.round(half + r * Math.sin(a) - natH / 2));
            slot.set_pivot_point(0.5, 0.5);
            this._slots.push(slot);
        });
    }

    _angleFor(i) {
        const n = Math.max(this._items.length, 1);
        return -Math.PI / 2 + (i * 2 * Math.PI) / n;
    }

    _select(i) {
        const n = this._items.length;
        this._selected = n ? mod(i, n) : 0;

        this._slots.forEach((slot, idx) => {
            const on = idx === this._selected;
            slot.ease({
                scale_x: on ? 1.15 : 1,
                scale_y: on ? 1.15 : 1,
                duration: 100,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        });

        const item = this._items[this._selected];
        if (item) {
            this._nameLabel.text = item.app.get_name();
            this._titleLabel.text = item.windows[0]?.get_title() ?? 'Not running';
        } else {
            this._nameLabel.text = this._mode === MODE_APPS ? 'No open apps' : 'No pinned apps';
            this._titleLabel.text = '';
        }
        this._ringArea.queue_repaint();
    }

    _setMode(mode, initial = false, backward = false) {
        this._mode = mode;
        lastMode = mode;
        this._loadItems();
        this._rebuildSlots();

        this._appsTab.remove_style_pseudo_class('checked');
        this._pinnedTab.remove_style_pseudo_class('checked');
        (mode === MODE_APPS ? this._appsTab : this._pinnedTab).add_style_pseudo_class('checked');

        const n = this._items.length;
        if (mode === MODE_APPS) {
            // Like stock Alt+Tab: start on the previously used app.
            if (n <= 1)
                this._select(0);
            else if (initial && backward)
                this._select(n - 1);
            else
                this._select(initial ? 1 : 0);
        } else {
            const focused = Shell.WindowTracker.get_default().focus_app;
            const idx = this._items.findIndex(it => it.app === focused);
            this._select(idx >= 0 ? idx : 0);
        }
    }

    _toggleMode() {
        this._setMode(this._mode === MODE_APPS ? MODE_PINNED : MODE_APPS);
    }

    _queueRefresh() {
        if (this._refreshId)
            return;
        this._refreshId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            this._refreshId = 0;
            const current = this._items[this._selected]?.app;
            this._loadItems();
            this._rebuildSlots();
            const idx = this._items.findIndex(it => it.app === current);
            this._select(idx >= 0 ? idx : Math.min(this._selected, this._items.length - 1));
            return GLib.SOURCE_REMOVE;
        });
    }

    // ---- drawing -----------------------------------------------------------

    _repaint(area) {
        const cr = area.get_context();
        const [w] = area.get_surface_size();
        const k = w / (2 * (OUTER_R + BULGE)); // logical -> surface units
        const c = w / 2;
        const outer = OUTER_R * k;
        const inner = INNER_R * k;
        const n = this._items.length;
        const step = (2 * Math.PI) / Math.max(n, 1);
        const [ar, ag, ab] = this._accent;

        // Ring body
        cr.arc(c, c, outer, 0, 2 * Math.PI);
        cr.setSourceRGBA(0.10, 0.10, 0.11, 0.92);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 0.08);
        cr.setLineWidth(1.5 * k);
        cr.stroke();

        // Segment dividers
        if (n > 1) {
            cr.setSourceRGBA(1, 1, 1, 0.06);
            cr.setLineWidth(1 * k);
            for (let i = 0; i < n; i++) {
                const a = this._angleFor(i) + step / 2;
                cr.moveTo(c + inner * Math.cos(a), c + inner * Math.sin(a));
                cr.lineTo(c + outer * Math.cos(a), c + outer * Math.sin(a));
                cr.stroke();
            }
        }

        // Selected wedge, bulging past the ring
        if (n > 0) {
            const a = this._angleFor(this._selected);
            const span = Math.min(step, Math.PI / 3); // keep the wedge slim with few apps
            const a0 = a - span / 2;
            const a1 = a + span / 2;
            cr.newPath();
            cr.arc(c, c, outer + BULGE * k, a0, a1);
            cr.arcNegative(c, c, inner, a1, a0);
            cr.closePath();
            cr.setSourceRGBA(ar, ag, ab, 0.55);
            cr.fillPreserve();
            cr.setSourceRGBA(ar, ag, ab, 0.9);
            cr.setLineWidth(1.5 * k);
            cr.stroke();
        }

        // Inner hub
        cr.newPath();
        cr.arc(c, c, inner, 0, 2 * Math.PI);
        cr.setSourceRGBA(0.07, 0.07, 0.08, 0.97);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 0.08);
        cr.setLineWidth(1.5 * k);
        cr.stroke();

        cr.$dispose();
    }

    // ---- show / finish -----------------------------------------------------

    show(backward, bindingName, mask) {
        this._modifierMask = primaryModifier(mask);
        this._setMode(this._mode, true, backward || bindingName.endsWith('-backward'));

        this._grab = Main.pushModal(this);
        this.visible = true;

        // If Alt was released before we got the grab, switch right away.
        if (this._modifierMask) {
            const [, , mods] = global.get_pointer();
            if (!(mods & this._modifierMask)) {
                this._finish();
                return true;
            }
        }

        this._delayId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POPUP_DELAY, () => {
            this._delayId = 0;
            this._showNow();
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    _showNow() {
        if (this._delayId) {
            GLib.source_remove(this._delayId);
            this._delayId = 0;
        }
        if (this.opacity === 255 || this._closing)
            return;
        Main.osdWindowManager.hideAll();
        this._ring.set_pivot_point(0.5, 0.5);
        this._ring.scale_x = this._ring.scale_y = 0.92;
        this.opacity = 255;
        this._ring.ease({
            scale_x: 1, scale_y: 1,
            duration: 140,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _finish() {
        const item = this._items[this._selected];
        if (item) {
            const time = global.get_current_time();
            if (item.windows.length > 0)
                Main.activateWindow(item.windows[0], time);
            else
                item.app.activate();
        }
        this._close();
    }

    _close() {
        if (this._closing)
            return;
        this._closing = true;
        this._popModal();
        if (this.opacity > 0) {
            this.ease({
                opacity: 0,
                duration: FADE_TIME,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                onComplete: () => this.destroy(),
            });
        } else {
            this.destroy();
        }
    }

    _popModal() {
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
    }

    _onDestroy() {
        this._popModal();
        if (this._delayId)
            GLib.source_remove(this._delayId);
        if (this._refreshId)
            GLib.source_remove(this._refreshId);
        this._delayId = this._refreshId = 0;
    }

    // ---- input -------------------------------------------------------------

    vfunc_key_press_event(event) {
        const keysym = event.get_key_symbol();
        const action = global.display.get_keybinding_action(event.get_key_code(), event.get_state());

        switch (action) {
        case Meta.KeyBindingAction.SWITCH_APPLICATIONS:
        case Meta.KeyBindingAction.SWITCH_WINDOWS:
            this._select(this._selected + 1);
            this._showNow();
            return Clutter.EVENT_STOP;
        case Meta.KeyBindingAction.SWITCH_APPLICATIONS_BACKWARD:
        case Meta.KeyBindingAction.SWITCH_WINDOWS_BACKWARD:
            this._select(this._selected - 1);
            this._showNow();
            return Clutter.EVENT_STOP;
        case Meta.KeyBindingAction.SWITCH_GROUP: // Alt+` toggles APPS / PINNED
        case Meta.KeyBindingAction.SWITCH_GROUP_BACKWARD:
            this._toggleMode();
            this._showNow();
            return Clutter.EVENT_STOP;
        }

        switch (keysym) {
        case Clutter.KEY_Right:
        case Clutter.KEY_Tab:
            this._select(this._selected + 1);
            break;
        case Clutter.KEY_Left:
        case Clutter.KEY_ISO_Left_Tab:
            this._select(this._selected - 1);
            break;
        case Clutter.KEY_Up:
        case Clutter.KEY_Down:
        case Clutter.KEY_grave:
            this._toggleMode();
            break;
        case Clutter.KEY_q:
        case Clutter.KEY_Q: {
            const item = this._items[this._selected];
            if (item && item.windows.length > 0)
                item.app.request_quit();
            break;
        }
        case Clutter.KEY_Escape:
            this._close();
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
        case Clutter.KEY_ISO_Enter:
        case Clutter.KEY_space:
            this._finish();
            return Clutter.EVENT_STOP;
        default: {
            // 1–9 jump straight to that slot
            const digit = keysym - Clutter.KEY_1;
            const kpDigit = keysym - Clutter.KEY_KP_1;
            const idx = digit >= 0 && digit < 9 ? digit : kpDigit >= 0 && kpDigit < 9 ? kpDigit : -1;
            if (idx >= 0 && idx < this._items.length) {
                this._select(idx);
                this._finish();
                return Clutter.EVENT_STOP;
            }
        }
        }
        this._showNow();
        return Clutter.EVENT_STOP;
    }

    vfunc_key_release_event(_event) {
        if (this._modifierMask) {
            const [, , mods] = global.get_pointer();
            if (!(mods & this._modifierMask))
                this._finish();
        }
        return Clutter.EVENT_STOP;
    }

    _slotAt(x, y) {
        const dx = x - this._cx;
        const dy = y - this._cy;
        const dist = Math.hypot(dx, dy) / this._scale;
        if (dist < INNER_R)
            return {zone: 'center'};
        if (dist > OUTER_R + BULGE)
            return {zone: 'outside'};
        const n = this._items.length;
        if (n === 0)
            return {zone: 'ring', index: -1};
        const step = (2 * Math.PI) / n;
        const a = Math.atan2(dy, dx) + Math.PI / 2;
        return {zone: 'ring', index: mod(Math.round(a / step), n)};
    }

    vfunc_motion_event(event) {
        const [x, y] = event.get_coords();
        if (!this._mouseActive) {
            if (Math.hypot(x - this._pointerX, y - this._pointerY) < MOUSE_SLOP * this._scale)
                return Clutter.EVENT_STOP;
            this._mouseActive = true;
        }
        const hit = this._slotAt(x, y);
        if (hit.zone === 'ring' && hit.index >= 0 && hit.index !== this._selected)
            this._select(hit.index);
        return Clutter.EVENT_STOP;
    }

    vfunc_button_press_event(event) {
        const [x, y] = event.get_coords();
        const hit = this._slotAt(x, y);

        if (hit.zone === 'outside') {
            this._close();
        } else if (hit.zone === 'ring') {
            if (hit.index >= 0) {
                this._select(hit.index);
                this._finish();
            }
        } else {
            const actor = global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
            if (actor === this._appsTab)
                this._setMode(MODE_APPS);
            else if (actor === this._pinnedTab)
                this._setMode(MODE_PINNED);
            else if (actor === this._prevArrow || actor === this._nextArrow)
                this._toggleMode();
        }
        return Clutter.EVENT_STOP;
    }

    vfunc_scroll_event(event) {
        const dir = event.get_scroll_direction();
        if (dir === Clutter.ScrollDirection.UP || dir === Clutter.ScrollDirection.LEFT)
            this._select(this._selected - 1);
        else if (dir === Clutter.ScrollDirection.DOWN || dir === Clutter.ScrollDirection.RIGHT)
            this._select(this._selected + 1);
        return Clutter.EVENT_STOP;
    }
});

export default class RadialSwitcherExtension extends Extension {
    enable() {
        this._popup = null;
        for (const name of BINDINGS) {
            Main.wm.setCustomKeybindingHandler(name, Shell.ActionMode.NORMAL,
                this._startSwitcher.bind(this));
        }
    }

    disable() {
        this._popup?.destroy();
        this._popup = null;
        for (const name of BINDINGS) {
            Main.wm.setCustomKeybindingHandler(name, Shell.ActionMode.NORMAL,
                Main.wm._startSwitcher.bind(Main.wm));
        }
    }

    _startSwitcher(_display, _window, _event, binding) {
        if (this._popup)
            return;
        const popup = new RadialPopup();
        this._popup = popup;
        popup.connect('destroy', () => {
            if (this._popup === popup)
                this._popup = null;
        });
        if (!popup.show(binding.is_reversed(), binding.get_name(), binding.get_mask()))
            popup.destroy();
    }
}
