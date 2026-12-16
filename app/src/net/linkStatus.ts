import { cleanup, effect, signal } from "nsh";
import type { Link } from "../protocol/Link";
import type { connectMachines } from "./machines";

/** Desktop polls local Core for Tailscale expiry every 30 s; mobile manages its remote hub link directly. */
export function createLinkStatus(desktopConn: ReturnType<typeof connectMachines> | null, refreshMachines: () => void) {
  const localOnline = () => Boolean(desktopConn && desktopConn.local.state() === "open" && desktopConn.local.listed());
  const tailscaleExpired = signal(false);
  let linkSeq = 0;
  let linkTimer: ReturnType<typeof setInterval> | null = null;
  const clearLinkTimer = () => {
    if (linkTimer !== null) {
      clearInterval(linkTimer);
      linkTimer = null;
    }
  };
  const applyLinkStatus = (st: Link) => {
    const expired = st.via?.via === "tailscale" && st.expired;
    if (tailscaleExpired() !== expired) {
      tailscaleExpired.set(expired);
      refreshMachines();
    }
  };
  const syncLinkStatus = (st: Link) => {
    ++linkSeq;
    if (localOnline()) applyLinkStatus(st);
  };
  if (desktopConn) {
    const checkLink = () => {
      if (!localOnline()) return;
      const seq = ++linkSeq;
      void desktopConn.local
        .call("link.get")
        .then((st) => {
          if (seq === linkSeq && localOnline()) applyLinkStatus(st);
        })
        .catch((e) => console.warn(`app: link.get failed: ${e}`));
    };
    effect(() => {
      clearLinkTimer();
      if (!localOnline()) {
        ++linkSeq;
        tailscaleExpired.set(false);
        return;
      }
      checkLink();
      linkTimer = setInterval(checkLink, 30_000);
    });
    cleanup(clearLinkTimer);
  }
  return { localOnline, tailscaleExpired, syncLinkStatus };
}
