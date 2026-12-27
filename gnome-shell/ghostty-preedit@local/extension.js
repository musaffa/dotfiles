import GLib from 'gi://GLib';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import {getIBusManager} from 'resource:///org/gnome/shell/misc/ibusManager.js';

// Ghostty draws an input method's unfinished word one code point at a time, so
// Bangla letters do not join. With EmbedPreeditText off, IBus sends that word to
// GNOME's popup instead. IBus has one such switch for all apps, and its saved
// setting is not read under GNOME, so this flips it as the focus moves.
export default class GhosttyPreedit extends Extension {
    enable() {
        this._manager = getIBusManager();
        this._focusId = global.display.connect('notify::focus-window', () => this._update());
        this._readyId = this._manager.connect('ready', (_manager, ready) => {
            if (ready)
                this._update();
        });
        this._update();
    }

    disable() {
        global.display.disconnect(this._focusId);
        this._manager.disconnect(this._readyId);
        this._setEmbedded(true);
        this._manager = null;
    }

    _update() {
        const wmClass = global.display.focus_window?.get_wm_class() ?? '';
        this._setEmbedded(!wmClass.toLowerCase().includes('ghostty'));
    }

    _setEmbedded(embedded) {
        const bus = this._manager._ibus;
        if (!bus.is_connected())
            return;
        bus.set_ibus_property_async('EmbedPreeditText', new GLib.Variant('b', embedded), -1, null,
            (source, result) => {
                try {
                    source.set_ibus_property_async_finish(result);
                } catch (e) {
                    console.error(`ghostty-preedit: ${e.message}`);
                }
            });
    }
}
