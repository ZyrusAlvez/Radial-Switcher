// Radial Switcher — a ring-shaped Alt+Tab replacement for GNOME Shell.

import Cairo from 'cairo';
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
const OUTER_R = 210; // outer edge of the wedges
const INNER_R = 92; // inner edge of the wedges
const HUB_R = 80; // centre disc
const GAP = 5; // even gap between wedges
const POP = 10; // how far the selected wedge moves outward
const MARGIN = 30; // room around the ring for the pop and the shadow
const ICON_SIZE = 32;
const SLOT_MAX_W = 104;

const BLUR_RADIUS = 12; // was 40: just enough to soften the desktop
const BLUR_BRIGHTNESS = 0.88; // 1 = no darkening

const POPUP_DELAY = 120; // ms; quick Alt+Tab taps never show the ring
const FADE_TIME = 120;
const MOUSE_SLOP = 6; // px the pointer must move before hover selection kicks in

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

// GNOME's accent colours (org.gnome.desktop.interface accent-color).
const ACCENTS = {
    blue: '#3584e4', teal: '#2190a4', green: '#3a944a', yellow: '#c88800',
    orange: '#ed5b00', red: '#e62d42', pink: '#d56199', purple: '#9141ac',
    slate: '#6f8396',
};

function systemColors() {
    let hex = ACCENTS.blue;
    let dark = true;
    try {
        const settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        if (settings.settings_schema.has_key('accent-color'))
            hex = ACCENTS[settings.get_string('accent-color')] ?? hex;
        dark = settings.get_string('color-scheme') !== 'prefer-light';
    } catch {}
    const n = parseInt(hex.slice(1), 16);
    return {
        hex,
        dark,
        accent: [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255],
    };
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
        this._colors = systemColors();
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

        // Light full-screen blur behind the ring (no colour tint).
        const backdrop = new St.Widget({
            x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height,
        });
        backdrop.add_effect(new Shell.BlurEffect({
            mode: Shell.BlurMode.BACKGROUND,
            radius: BLUR_RADIUS * s,
            brightness: BLUR_BRIGHTNESS,
        }));
        this.add_child(backdrop);

        this._size = 2 * (OUTER_R + MARGIN) * s;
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
        if (!this._colors.dark)
            this.add_style_class_name('radial-switcher-light');

        // Centre: caption, app name, window title.
        const innerW = HUB_R * 1.55 * s;
        const center = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
        });
        const caption = new St.Label({
            text: 'SWITCH TO',
            style_class: 'radial-switcher-caption',
            style: `color: ${this._colors.hex};`,
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._nameLabel = new St.Label({style_class: 'radial-switcher-name', x_align: Clutter.ActorAlign.CENTER});
        this._titleLabel = new St.Label({style_class: 'radial-switcher-title', x_align: Clutter.ActorAlign.CENTER});
        for (const label of [this._nameLabel, this._titleLabel]) {
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            label.style = `max-width: ${Math.round(innerW / s)}px;`;
        }

        center.add_child(caption);
        center.add_child(this._nameLabel);
        center.add_child(this._titleLabel);

        const centerBin = new St.Bin({
            child: center,
            width: this._size,
            height: this._size,
        });
        this._ring.add_child(centerBin);
    }

    // ---- items & selection -------------------------------------------------

    _loadItems() {
        this._items = runningItems();
    }

    _rebuildSlots() {
        this._slotLayer.destroy_all_children();
        this._slots = [];

        const s = this._scale;
        const n = this._items.length;
        const half = this._size / 2;
        const rMid = (INNER_R + OUTER_R) / 2 + 4;
        const arc = (2 * Math.PI * rMid) / Math.max(n, 1);
        const slotW = Math.min(SLOT_MAX_W, arc * 0.8);
        const iconSize = Math.round(Math.max(16, Math.min(ICON_SIZE, arc * 0.42)));
        const step = (2 * Math.PI) / Math.max(n, 1);

        this._items.forEach((item, i) => {
            const a = this._angleFor(i);

            const box = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'radial-switcher-slot',
                width: slotW * s,
            });
            box.add_child(new St.Icon({
                gicon: item.app.get_icon(),
                icon_size: iconSize,
                x_align: Clutter.ActorAlign.CENTER,
            }));
            if (slotW >= 48) {
                const label = new St.Label({
                    text: item.app.get_name(),
                    style_class: 'radial-switcher-slot-label',
                    x_align: Clutter.ActorAlign.CENTER,
                });
                label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
                box.add_child(label);
            }
            this._slotLayer.add_child(box);
            const [, natH] = box.get_preferred_height(slotW * s);
            box.set_position(
                Math.round(half + rMid * s * Math.cos(a) - (slotW * s) / 2),
                Math.round(half + rMid * s * Math.sin(a) - natH / 2));

            // Small number in the wedge's outer corner (1-9 jump straight to it).
            let badge = null;
            if (i < 9 && n > 1) {
                badge = new St.Label({text: `${i + 1}`, style_class: 'radial-switcher-badge'});
                this._slotLayer.add_child(badge);
                const ba = a + Math.min(step, Math.PI) * 0.3;
                const br = (OUTER_R - 16) * s;
                const [, bw] = badge.get_preferred_width(-1);
                const [, bh] = badge.get_preferred_height(-1);
                badge.set_position(
                    Math.round(half + br * Math.cos(ba) - bw / 2),
                    Math.round(half + br * Math.sin(ba) - bh / 2));
            }

            if (item.windows.length === 0) {
                box.opacity = 120; // running, but no open windows
                if (badge)
                    badge.opacity = 120;
            }
            this._slots.push({box, badge});
        });
    }

    _angleFor(i) {
        const n = Math.max(this._items.length, 1);
        return -Math.PI / 2 + (i * 2 * Math.PI) / n;
    }

    _select(i) {
        const n = this._items.length;
        this._selected = n ? mod(i, n) : 0;

        // The selected wedge's contents move out with it.
        const pop = n > 1 ? POP * this._scale : 0;
        this._slots.forEach(({box, badge}, idx) => {
            const on = idx === this._selected;
            const a = this._angleFor(idx);
            for (const actor of [box, badge]) {
                if (!actor)
                    continue;
                if (on)
                    actor.add_style_pseudo_class('checked');
                else
                    actor.remove_style_pseudo_class('checked');
                actor.ease({
                    translation_x: on ? pop * Math.cos(a) : 0,
                    translation_y: on ? pop * Math.sin(a) : 0,
                    duration: 110,
                    mode: Clutter.AnimationMode.EASE_OUT_QUAD,
                });
            }
        });

        const item = this._items[this._selected];
        if (item) {
            this._nameLabel.text = item.app.get_name();
            this._titleLabel.text = item.windows[0]?.get_title() ?? 'Not running';
        } else {
            this._nameLabel.text = 'No open apps';
            this._titleLabel.text = '';
        }
        this._ringArea.queue_repaint();
    }

    _populate(backward) {
        this._loadItems();
        this._rebuildSlots();

        // Like stock Alt+Tab: start on the previously used app.
        const n = this._items.length;
        if (n <= 1)
            this._select(0);
        else
            this._select(backward ? n - 1 : 1);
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
        const k = w / (2 * (OUTER_R + MARGIN)); // logical -> surface units
        const c = w / 2;
        const outer = OUTER_R * k;
        const inner = INNER_R * k;
        const hub = HUB_R * k;
        const n = this._items.length;
        const step = (2 * Math.PI) / Math.max(n, 1);
        const [ar, ag, ab] = this._colors.accent;
        const dark = this._colors.dark;
        const panel = dark ? [0.11, 0.12, 0.14, 0.93] : [0.97, 0.97, 0.98, 0.94];
        const edge = dark ? [1, 1, 1, 0.08] : [0, 0, 0, 0.10];

        // Soft shadow under the whole wheel
        const shadow = new Cairo.RadialGradient(c, c + 6 * k, outer - 10 * k, c, c + 6 * k, outer + MARGIN * k);
        shadow.addColorStopRGBA(0, 0, 0, 0, dark ? 0.45 : 0.22);
        shadow.addColorStopRGBA(1, 0, 0, 0, 0);
        cr.arc(c, c + 6 * k, outer + MARGIN * k, 0, 2 * Math.PI);
        cr.setSource(shadow);
        cr.fill();

        cr.setLineWidth(1 * k);

        // Wedges (the selected one is drawn last, on top)
        const order = [...Array(n).keys()].filter(i => i !== this._selected);
        if (n > 0)
            order.push(this._selected);
        for (const i of order) {
            const a = this._angleFor(i);
            const on = i === this._selected;
            const pop = on && n > 1 ? POP * k : 0;
            const cx = c + pop * Math.cos(a);
            const cy = c + pop * Math.sin(a);
            this._wedge(cr, cx, cy, inner, outer, a - step / 2, a + step / 2, n > 1 ? GAP * k : 0);
            if (on) {
                cr.setSourceRGBA(ar, ag, ab, 0.88);
                cr.fillPreserve();
                cr.setSourceRGBA(ar, ag, ab, 0.30); // glow
                cr.setLineWidth(6 * k);
                cr.strokePreserve();
                cr.setSourceRGBA(Math.min(1, ar + 0.25), Math.min(1, ag + 0.25), Math.min(1, ab + 0.25), 1);
                cr.setLineWidth(1.5 * k);
                cr.stroke();
                cr.setLineWidth(1 * k);
            } else {
                cr.setSourceRGBA(...panel);
                cr.fillPreserve();
                cr.setSourceRGBA(...edge);
                cr.stroke();
            }
        }

        // Centre hub with a double outline
        cr.newPath();
        cr.arc(c, c, hub, 0, 2 * Math.PI);
        cr.setSourceRGBA(...panel);
        cr.fillPreserve();
        cr.setSourceRGBA(...edge);
        cr.stroke();
        cr.arc(c, c, hub - 7 * k, 0, 2 * Math.PI);
        cr.setSourceRGBA(edge[0], edge[1], edge[2], edge[3] * 0.8);
        cr.stroke();

        cr.$dispose();
    }

    // Annular sector from angle a0 to a1, with its sides pulled in so that
    // neighbouring wedges are separated by an even gap of width `gap`.
    _wedge(cr, cx, cy, r0, r1, a0, a1, gap) {
        cr.newPath();
        if (gap === 0) {
            cr.arc(cx, cy, r1, 0, 2 * Math.PI);
            cr.newSubPath();
            cr.arcNegative(cx, cy, r0, 2 * Math.PI, 0);
            cr.closePath();
            return;
        }
        const d1 = gap / 2 / r1;
        const d0 = gap / 2 / r0;
        cr.arc(cx, cy, r1, a0 + d1, a1 - d1);
        cr.arcNegative(cx, cy, r0, a1 - d0, a0 + d0);
        cr.closePath();
    }

    // ---- show / finish -----------------------------------------------------

    show(backward, bindingName, mask) {
        this._modifierMask = primaryModifier(mask);
        this._populate(backward || bindingName.endsWith('-backward'));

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
        this._ring.scale_x = this._ring.scale_y = 0.96;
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
        case Meta.KeyBindingAction.SWITCH_GROUP:
            this._select(this._selected + 1);
            this._showNow();
            return Clutter.EVENT_STOP;
        case Meta.KeyBindingAction.SWITCH_GROUP_BACKWARD:
            this._select(this._selected - 1);
            this._showNow();
            return Clutter.EVENT_STOP;
        }

        switch (keysym) {
        case Clutter.KEY_Right:
        case Clutter.KEY_Down:
        case Clutter.KEY_Tab:
        case Clutter.KEY_grave:
            this._select(this._selected + 1);
            break;
        case Clutter.KEY_Left:
        case Clutter.KEY_Up:
        case Clutter.KEY_ISO_Left_Tab:
            this._select(this._selected - 1);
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
        if (dist > OUTER_R + POP)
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
        } else if (hit.zone === 'ring' && hit.index >= 0) {
            this._select(hit.index);
            this._finish();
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
