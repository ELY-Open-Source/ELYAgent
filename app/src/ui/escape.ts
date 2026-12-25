import { cleanup, Keyboard, keymap, signal, untracked } from "nsh";

/** A layer Escape closes: `text` when it also closes from a text field, `own` when its own field has the focus, `modal` when it is a dialog over the app. */
type EscapeLayer = { close: () => void; text: boolean; own?: () => boolean; modal?: boolean };

/** The open layers, oldest first: each joins as it opens and never moves, so Escape follows the order they opened in. */
const open: EscapeLayer[] = [];
const modals = signal(0);
const menus = signal(0);

/** Whether a dialog is open over the app; the app's shortcuts rest meanwhile. */
export const modalOpen = () => modals() > 0;

/** Whether a menu is up, which has the arrows: Back and Forward rest meanwhile. */
export const menuOpen = () => menus() > 0;

/** Counts a menu as up until the calling component or effect ends. */
export function menuUp() {
  menus.set(untracked(menus) + 1);
  cleanup(() => menus.set(untracked(menus) - 1));
}

/** The newest layer that closes from a text field, unless a layer that does not opened after it and its own field is not the focus; with none, the field is left as Escape leaves it. */
function closeTop() {
  let covered = false;
  for (let i = open.length - 1; i >= 0; i--) {
    const layer = open[i];
    if (!layer.text) covered = true;
    else if (!covered || layer.own?.()) return layer.close();
  }
  Keyboard.dismiss();
}

/** Opens `layer` until the calling component or effect ends; NSH runs the newest binding that may fire, the newest layer's out of a text field and the newest `always` one in it. */
export function escapeLayer(layer: EscapeLayer) {
  open.push(layer);
  if (layer.modal) modals.set(untracked(modals) + 1);
  keymap.bind({ escape: layer.text ? closeTop : layer.close }, layer.text ? { when: "always" } : undefined);
  cleanup(() => {
    open.splice(open.indexOf(layer), 1);
    if (layer.modal) modals.set(untracked(modals) - 1);
  });
}
